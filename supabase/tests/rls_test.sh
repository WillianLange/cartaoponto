#!/usr/bin/env bash
# Testa a Fase 2 (migração + contas + RLS + rollback) num Postgres local que
# imita o Supabase. Uso: PGHOST=/tmp/pg PGPORT=5433 bash supabase/tests/rls_test.sh
set -uo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
export PGUSER="${PGUSER:-postgres}"
PSQL=(psql -X -q -v ON_ERROR_STOP=1 -tA)
fails=0; passes=0

ok()   { passes=$((passes+1)); echo "  ok  $1"; }
fail() { fails=$((fails+1)); echo "  FALHOU  $1"; [ -n "${2:-}" ] && echo "        $2"; }

db() { "${PSQL[@]}" -d ponto_test -c "$1" 2>&1; }

# Executa SQL como o usuário autenticado dono do login informado ("" = anon).
as_user() {
  local login="$1" sql="$2" uid=""
  if [ -n "$login" ]; then
    uid=$(db "select \"authId\" from public.users where username='$login' and \"isActive\"")
    "${PSQL[@]}" -d ponto_test 2>&1 <<SQL
begin;
select set_config('request.jwt.claims', '{"sub":"$uid","role":"authenticated"}', true) \g /dev/null
set local role authenticated;
$sql;
commit;
SQL
  else
    "${PSQL[@]}" -d ponto_test 2>&1 <<SQL
begin; set local role anon; $sql; commit;
SQL
  fi
}

expect_eq()   { [ "$2" == "$3" ] && ok "$1" || fail "$1" "esperado [$3], obtido [$2]"; }
expect_err()  { echo "$2" | grep -q "$3" && ok "$1" || fail "$1" "esperado erro contendo [$3], obtido [$2]"; }

echo "== preparação"
"${PSQL[@]}" -d postgres -f "$DIR/tests/harness.sql" >/dev/null || { echo "harness falhou"; exit 1; }
"${PSQL[@]}" -d ponto_test -f "$DIR/migrations/20261130120000_fase2_auth_rls.sql" >/dev/null || { echo "migração falhou"; exit 1; }
out=$("${PSQL[@]}" -d ponto_test -f "$DIR/migrations/20261130120000_fase2_auth_rls.sql" 2>&1) && ok "migração é idempotente" || fail "migração é idempotente" "$out"
out=$("${PSQL[@]}" -d ponto_test -f "$DIR/fase2/migrar_contas.sql" 2>&1) && ok "migração de contas executa" || fail "migração de contas executa" "$out"
out=$("${PSQL[@]}" -d ponto_test -f "$DIR/fase2/migrar_contas.sql" 2>&1); expect_err "migração de contas recusa segunda execução" "$out" "já executada"

echo "== contas"
expect_eq "3 contas ativas vinculadas (admin duplicado desativado)" "$(db "select count(*) from public.users where \"isActive\" and \"authId\" is not null")" "3"
expect_eq "admin duplicado inativo e sem conta" "$(db "select \"isActive\"::text || coalesce(\"authId\"::text,'-') from public.users where id='6aa0678f-55d1-4ca5-aefc-cc55b3b18c90'")" "false-"
expect_eq "coluna password removida" "$(db "select count(*) from information_schema.columns where table_name='users' and column_name='password'")" "0"
expect_eq "senha do admin mantido = senha que funcionava no login" \
  "$(db "select encrypted_password = extensions.crypt('123456', encrypted_password) from auth.users a join public.users u on u.\"authId\"=a.id where u.id='admin-id-primario'")" "t"
expect_eq "senha do colaborador preservada (bcrypt)" \
  "$(db "select encrypted_password = extensions.crypt('senhaAna1', encrypted_password) and encrypted_password like '\$2a\$10\$%' from auth.users where email='ana@ponto.inovasolucoes.app'")" "t"
expect_eq "troca de senha obrigatória marcada" "$(db "select count(*) from auth.users where (raw_app_meta_data->>'must_change_password')::boolean")" "3"
expect_eq "identidade email criada para cada conta" "$(db "select count(*) from auth.identities i join auth.users a on a.id=i.user_id where i.provider='email' and i.email=a.email")" "3"

echo "== anônimo (chave pública sem login)"
expect_err "anon não lê usuários"  "$(as_user "" "select count(*) from public.users")" "permission denied"
expect_err "anon não lê batidas"   "$(as_user "" "select count(*) from public.punches")" "permission denied"
expect_err "anon não insere batida" "$(as_user "" "insert into public.punches(id,\"employeeId\") values ('x','emp-a')")" "permission denied"

echo "== colaborador"
expect_eq "colaborador vê só o próprio perfil" "$(as_user ana "select string_agg(id, ',') from public.users")" "emp-a"
expect_eq "colaborador vê só as próprias batidas" "$(as_user ana "select string_agg(id, ',' order by id) from public.punches")" "p-a1,p-a2"
expect_err "colaborador não altera o próprio perfil" "$(as_user ana "update public.users set role='admin' where id='emp-a'")" "permission denied"
now=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
expect_eq "colaborador registra a própria batida" \
  "$(as_user ana "insert into public.punches(id,\"employeeId\",\"punchType\",timestamp,source,company) values ('p-a3','emp-a','clock_in','$now','self','Empresa A') returning \"receivedAt\" is not null")" "t"
out=$(as_user ana "insert into public.punches(id,\"employeeId\",\"punchType\",timestamp,source,company) values ('p-a3','emp-a','clock_in','$now','self','Empresa A') on conflict (id) do nothing")
echo "$out" | grep -q ERROR && fail "reenvio idempotente (on conflict do nothing) não falha" "$out" || ok "reenvio idempotente (on conflict do nothing) não falha"
expect_err "colaborador não registra ponto de outro" \
  "$(as_user ana "insert into public.punches(id,\"employeeId\",\"punchType\",timestamp,source) values ('p-x','emp-b','clock_in','$now','self')")" "próprio ponto"
expect_err "colaborador não lança hora extra" \
  "$(as_user ana "insert into public.punches(id,\"employeeId\",\"punchType\",timestamp,source,\"pairId\") values ('p-x','emp-a','extra_in','$now','self','k')")" "somente ao administrador"
expect_err "colaborador não se passa por ajuste manual" \
  "$(as_user ana "insert into public.punches(id,\"employeeId\",\"punchType\",timestamp,source) values ('p-x','emp-a','clock_out','$now','admin')")" "somente ao administrador"
expect_err "batida no futuro recusada" \
  "$(as_user ana "insert into public.punches(id,\"employeeId\",\"punchType\",timestamp,source) values ('p-x','emp-a','clock_out','2099-01-01T00:00:00Z','self')")" "futuro"
expect_err "batida retroativa > 7 dias recusada ao colaborador" \
  "$(as_user ana "insert into public.punches(id,\"employeeId\",\"punchType\",timestamp,source) values ('p-x','emp-a','clock_out','2020-01-01T00:00:00Z','self')")" "7 dias"
expect_eq "colaborador não reverte batida (0 linhas)" \
  "$(as_user ana "with u as (update public.punches set \"revertedAt\"='x',\"revertReason\"='y' where id='p-a1' returning 1) select count(*) from u")" "0"
expect_err "colaborador não apaga batida" "$(as_user ana "delete from public.punches where id='p-a1'")" "permission denied"
expect_err "colaborador não chama função interna" "$(as_user ana "select public.is_admin()")" "does not exist"

echo "== administrador"
expect_eq "admin vê todos os perfis" "$(as_user admin "select count(*) from public.users")" "4"
expect_eq "admin vê todas as batidas" "$(as_user admin "select count(*) from public.punches")" "5"
expect_eq "admin lança hora extra para colaborador" \
  "$(as_user admin "insert into public.punches(id,\"employeeId\",\"punchType\",timestamp,source,company,\"pairId\",notes) values ('x-in','emp-a','extra_in','2026-11-27T21:00:00Z','admin','Empresa B','par1','Pedido'),('x-out','emp-a','extra_out','2026-11-27T23:00:00Z','admin','Empresa B','par1','Pedido') returning 1" | wc -l | tr -d ' ')" "2"
expect_eq "admin reverte com autor e horário do servidor" \
  "$(as_user admin "update public.punches set \"revertedAt\"='2000-01-01T00:00:00Z', \"revertedBy\"='forjado', \"revertReason\"='Duplicada' where id='p-b1' returning \"revertedBy\" || '|' || (\"revertedAt\" > '2026')::text")" "admin-id-primario|true"
expect_err "reversão é única" "$(as_user admin "update public.punches set \"revertedAt\"='x', \"revertReason\"='de novo' where id='p-b1'")" "já revertido"
expect_err "reversão exige motivo" "$(as_user admin "update public.punches set \"revertedAt\"='x', \"revertReason\"=' ' where id='p-a1'")" "exige motivo"
expect_err "admin não altera horário da batida" "$(as_user admin "update public.punches set timestamp='2026-11-27T10:00:00Z' where id='p-a1'")" "permission denied"
expect_err "admin não apaga batida" "$(as_user admin "delete from public.punches where id='p-a1'")" "permission denied"
expect_err "admin não escreve usuários direto (só Edge Function)" "$(as_user admin "update public.users set name='X' where id='emp-a'")" "permission denied"

echo "== conta desativada"
db "update public.users set \"isActive\"=false where id='emp-b'" >/dev/null
uid_b=$(db "select \"authId\" from public.users where id='emp-b'")
out=$("${PSQL[@]}" -d ponto_test 2>&1 <<SQL
begin; select set_config('request.jwt.claims', '{"sub":"$uid_b"}', true) \g /dev/null
set local role authenticated; select count(*) from public.punches; commit;
SQL
)
expect_eq "colaborador desativado com token válido não vê nada" "$out" "0"

echo "== rollback"
out=$("${PSQL[@]}" -d ponto_test -f "$DIR/fase2/rollback.sql" 2>&1) && ok "rollback executa" || fail "rollback executa" "$out"
expect_eq "senhas e status restaurados" "$(db "select string_agg(username||':'||password||':'||\"isActive\", ',' order by id) from public.users")" \
  "admin:123456:true,admin:senhaAdm1:true,ana:senhaAna1:true,bruno:senhaBru1:true"
expect_eq "anon volta a ler (compatível v7)" "$(as_user "" "select count(*) from public.users")" "4"
expect_eq "contas Auth removidas" "$(db "select count(*) from auth.users")" "0"
out=$("${PSQL[@]}" -d ponto_test -f "$DIR/fase2/migrar_contas.sql" 2>&1) && ok "virada pode ser refeita após rollback" || fail "virada pode ser refeita após rollback" "$out"

echo
echo "Resultado: $passes ok, $fails falha(s)."
[ "$fails" -eq 0 ]
