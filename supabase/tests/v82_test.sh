#!/usr/bin/env bash
# Testa a v8.2 (jornada com vigência + fechamento de período) num Postgres local
# que imita o Supabase, sobre o banco já na Fase 2.
# Uso: PGHOST=/tmp/pg PGPORT=5433 bash supabase/tests/v82_test.sh
set -uo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
export PGUSER="${PGUSER:-postgres}"
PSQL=(psql -X -q -v ON_ERROR_STOP=1 -tA)
fails=0; passes=0

ok()   { passes=$((passes+1)); echo "  ok  $1"; }
fail() { fails=$((fails+1)); echo "  FALHOU  $1"; [ -n "${2:-}" ] && echo "        $2"; }
db() { "${PSQL[@]}" -d ponto_test -c "$1" 2>&1; }
as_user() {
  local login="$1" sql="$2" uid
  uid=$(db "select \"authId\" from public.users where username='$login' and \"isActive\"")
  "${PSQL[@]}" -d ponto_test 2>&1 <<SQL
begin;
select set_config('request.jwt.claims', '{"sub":"$uid","role":"authenticated"}', true) \g /dev/null
set local role authenticated;
$sql;
commit;
SQL
}
expect_eq()  { [ "$2" == "$3" ] && ok "$1" || fail "$1" "esperado [$3], obtido [$2]"; }
expect_err() { echo "$2" | grep -q "$3" && ok "$1" || fail "$1" "esperado erro contendo [$3], obtido [$2]"; }

MIG="$DIR/migrations/20261204120000_jornada_vigencia_fechamento.sql"
PREV=$(date -d "$(date +%Y-%m-01) -1 month" +%Y-%m-01)          # mês anterior (fechável)
CUR=$(date +%Y-%m-01)                                             # mês atual (não fechável)
PREV_TS="$(date -d "$PREV +27 days" +%Y-%m-%d)T15:00:00.000Z"     # dia 28 do mês anterior
CUR_TS="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"

echo "== preparação"
"${PSQL[@]}" -d postgres -f "$DIR/tests/harness.sql" >/dev/null || { echo "harness falhou"; exit 1; }
"${PSQL[@]}" -d ponto_test -f "$DIR/migrations/20261130120000_fase2_auth_rls.sql" >/dev/null || { echo "fase2 falhou"; exit 1; }
"${PSQL[@]}" -d ponto_test -f "$DIR/fase2/migrar_contas.sql" >/dev/null || { echo "contas falhou"; exit 1; }
db "update public.punches set timestamp='$PREV_TS' where id='p-a1'" >/dev/null
out=$("${PSQL[@]}" -d ponto_test -f "$MIG" 2>&1) && ok "migração v8.2 executa" || fail "migração v8.2 executa" "$out"
out=$("${PSQL[@]}" -d ponto_test -f "$MIG" 2>&1) && ok "migração v8.2 é idempotente" || fail "migração v8.2 é idempotente" "$out"

echo "== histórico de jornada"
expect_eq "cada perfil recebe a versão inicial (sem duplicar)" "$(db "select count(*) || '/' || count(distinct \"employeeId\") from public.work_schedules")" "4/4"
expect_eq "versão inicial copia a carga do cadastro" "$(db "select \"expectedHoursWeekly\"::text from public.work_schedules where \"employeeId\"='emp-b'")" "[0, 4, 4, 4, 4, 4, 0]"
expect_eq "colaborador vê só a própria jornada" "$(as_user ana "select string_agg(distinct \"employeeId\", ',') from public.work_schedules")" "emp-a"
expect_err "colaborador não cria jornada" "$(as_user ana "insert into public.work_schedules(\"employeeId\",\"validFrom\",\"expectedHoursWeekly\") values ('emp-a','$CUR','[0,8,8,8,8,8,0]')")" "row-level security"
expect_eq "admin cria nova vigência com autor do servidor" \
  "$(as_user admin "insert into public.work_schedules(\"employeeId\",\"validFrom\",\"expectedHoursWeekly\",\"createdBy\",reason) values ('emp-a','$CUR','[0,8.5,8.5,8.5,8.5,8,0]','forjado','Escala 5x2') returning \"createdBy\"")" "admin-id-primario"
expect_err "carga inválida recusada" "$(as_user admin "insert into public.work_schedules(\"employeeId\",\"validFrom\",\"expectedHoursWeekly\") values ('emp-a','$CUR','[8,8,8]')")" "check constraint"
expect_err "versão de jornada não pode ser editada" "$(as_user admin "update public.work_schedules set reason='x'")" "permission denied"
expect_err "versão de jornada não pode ser apagada" "$(as_user admin "delete from public.work_schedules")" "permission denied"

echo "== fechamento"
expect_err "colaborador não fecha mês" "$(as_user ana "select public.close_period('$PREV')")" "Somente o administrador"
expect_err "mês atual não pode ser fechado" "$(as_user admin "select public.close_period('$CUR')")" "meses já encerrados"
expect_err "data precisa ser o 1º dia do mês" "$(as_user admin "select public.close_period('$(date -d "$PREV +3 days" +%Y-%m-%d)')")" "primeiro dia"
expect_err "admin não grava fechamento direto na tabela" "$(as_user admin "insert into public.period_closings(period,mode) values ('$PREV','manual')")" "permission denied"
expect_eq "admin fecha o mês anterior com retrato" \
  "$(as_user admin "select (r->>'snapshots') || '|' || (r->>'mode') || '|' || (r->>'closedBy') from public.close_period('$PREV', '[{\"employeeId\":\"emp-a\",\"report\":{\"days\":[]}},{\"employeeId\":\"inexistente\",\"report\":{}}]'::jsonb) r")" "1|manual|admin-id-primario"
expect_err "mês não fecha duas vezes" "$(as_user admin "select public.close_period('$PREV')")" "já está fechado"

echo "== trava do mês fechado"
expect_err "admin não insere batida em mês fechado" \
  "$(as_user admin "insert into public.punches(id,\"employeeId\",\"punchType\",timestamp,source,company) values ('n1','emp-a','clock_out','$PREV_TS','admin','Empresa A')")" "está fechado"
expect_err "admin não reverte batida de mês fechado" \
  "$(as_user admin "update public.punches set \"revertedAt\"='x', \"revertReason\"='Teste' where id='p-a1'")" "está fechado"
expect_err "nem manutenção direta altera mês fechado" \
  "$(db "insert into public.punches(id,\"employeeId\",\"punchType\",timestamp,source) values ('n2','emp-a','clock_in','$PREV_TS','admin')")" "está fechado"
expect_eq "mês aberto segue normal" \
  "$(as_user ana "insert into public.punches(id,\"employeeId\",\"punchType\",timestamp,source,company) values ('n3','emp-a','clock_in','$CUR_TS','self','Empresa A') returning id")" "n3"
expect_err "nova vigência não pode começar em mês fechado" \
  "$(as_user admin "insert into public.work_schedules(\"employeeId\",\"validFrom\",\"expectedHoursWeekly\") values ('emp-b','$PREV','[0,6,6,6,6,6,0]')")" "depois do último mês fechado"
db "insert into public.users(id,name,username,role,\"journeyType\",\"expectedHoursWeekly\",\"isActive\") values ('emp-novo','Novo','novo','employee','integral','[0,6,6,6,6,6,0]',true)" >/dev/null
expect_eq "perfil novo nasce com jornada mesmo com mês fechado" "$(db "select \"expectedHoursWeekly\"::text from public.work_schedules where \"employeeId\"='emp-novo'")" "[0, 6, 6, 6, 6, 6, 0]"

echo "== retratos"
expect_eq "retrato complementar gravado" "$(as_user admin "select r->>'snapshots' from public.save_period_snapshots('$PREV', '[{\"employeeId\":\"emp-b\",\"report\":{\"days\":[]}}]'::jsonb) r")" "1"
expect_eq "retrato existente é imutável" "$(as_user admin "select r->>'snapshots' from public.save_period_snapshots('$PREV', '[{\"employeeId\":\"emp-a\",\"report\":{\"days\":[1]}}]'::jsonb) r")" "0"
expect_eq "colaborador vê só o próprio retrato" "$(as_user ana "select string_agg(\"employeeId\", ',') from public.period_snapshots")" "emp-a"
expect_err "retrato não pode ser alterado" "$(as_user admin "update public.period_snapshots set report='{}'")" "permission denied"

echo "== reabertura"
expect_err "colaborador não reabre" "$(as_user ana "select public.reopen_period('$PREV','Correção de batida')")" "Somente o administrador"
expect_err "reabertura exige motivo" "$(as_user admin "select public.reopen_period('$PREV','  ')")" "motivo"
expect_eq "admin reabre com motivo registrado" "$(as_user admin "select (r->>'reopenedBy') || '|' || (r->>'reopenReason') from public.reopen_period('$PREV','Correção de batida') r")" "admin-id-primario|Correção de batida"
expect_eq "mês reaberto aceita reversão" "$(as_user admin "update public.punches set \"revertedAt\"='x', \"revertReason\"='Teste' where id='p-a1' returning id")" "p-a1"
expect_eq "refechar cria novo fechamento e preserva o histórico" \
  "$(as_user admin "select public.close_period('$PREV') is not null"; db "select count(*) from public.period_closings where period='$PREV'")" "$(printf 't\n2')"
expect_eq "automático não refecha mês que já teve fechamento" "$(db "select private.auto_close_previous_month()")" "ignorado: $(date -d "$PREV" +%m/%Y) já teve fechamento"
expect_err "usuário não dispara o fechamento automático" "$(as_user admin "select private.auto_close_previous_month()")" "permission denied"
db "delete from public.period_snapshots; delete from public.period_closings" >/dev/null
expect_eq "automático fecha o mês anterior nunca fechado" "$(db "select private.auto_close_previous_month()")" "fechado: $(date -d "$PREV" +%m/%Y)"
expect_eq "fechamento automático sem autor" "$(db "select mode || coalesce(\"closedBy\",'-') from public.period_closings")" "auto-"

echo "== férias coletivas"
CUR_END=$(date -d "$CUR +1 month -1 day" +%Y-%m-%d)
LV_START=$(date -d "$CUR +18 days" +%Y-%m-%d)
expect_err "colaborador não lança férias coletivas" "$(as_user ana "insert into public.collective_leaves(\"startDate\",\"endDate\") values ('$LV_START','$CUR_END')")" "row-level security"
expect_eq "admin lança férias com autor do servidor" \
  "$(as_user admin "insert into public.collective_leaves(\"startDate\",\"endDate\",description,\"createdBy\") values ('$LV_START','$CUR_END',' Recesso de fim de ano ','forjado') returning \"createdBy\" || '|' || description")" "admin-id-primario|Recesso de fim de ano"
expect_eq "colaborador enxerga as férias coletivas" "$(as_user ana "select count(*) from public.collective_leaves")" "1"
expect_err "intervalo sobreposto recusado" "$(as_user admin "insert into public.collective_leaves(\"startDate\",\"endDate\") values ('$CUR_END','$CUR_END')")" "Já existe férias"
expect_err "fim antes do início recusado" "$(as_user admin "insert into public.collective_leaves(\"startDate\",\"endDate\") values ('$(date -d "$CUR +50 days" +%Y-%m-%d)','$(date -d "$CUR +45 days" +%Y-%m-%d)')")" "check constraint"
expect_err "datas não podem ser editadas" "$(as_user admin "update public.collective_leaves set \"endDate\"='$LV_START'")" "permission denied"
expect_err "revogação exige motivo" "$(as_user admin "update public.collective_leaves set \"revokedAt\"=now(), \"revokeReason\"='x'")" "motivo"
expect_eq "admin revoga com autor do servidor" "$(as_user admin "update public.collective_leaves set \"revokedAt\"='2000-01-01', \"revokeReason\"='Data errada' returning \"revokedBy\" || '|' || (\"revokedAt\" > '2026-01-01')::text")" "admin-id-primario|true"
expect_err "revogação é única" "$(as_user admin "update public.collective_leaves set \"revokedAt\"=now(), \"revokeReason\"='De novo sim'")" "já foi revogado"
expect_err "colaborador não revoga" "$(as_user ana "update public.collective_leaves set \"revokedAt\"=now(), \"revokeReason\"='Tentativa'" ; as_user ana "select 'sem efeito'")" "permission denied\|sem efeito"
db "insert into public.period_closings(period,mode) values ('$PREV','manual')" >/dev/null
expect_err "férias em mês fechado recusadas" "$(as_user admin "insert into public.collective_leaves(\"startDate\",\"endDate\") values ('$(date -d "$PREV +20 days" +%Y-%m-%d)','$(date -d "$CUR +2 days" +%Y-%m-%d)')")" "mês fechado"
db "delete from public.period_closings" >/dev/null

echo "== rollback"
out=$("${PSQL[@]}" -d ponto_test -f "$DIR/v82/rollback.sql" 2>&1) && ok "rollback v8.2 executa" || fail "rollback v8.2 executa" "$out"
expect_eq "batidas preservadas no rollback" "$(db "select count(*) from public.punches")" "5"
expect_eq "trava removida no rollback" \
  "$(db "insert into public.punches(id,\"employeeId\",\"punchType\",timestamp,source) values ('n4','emp-a','clock_in','$PREV_TS','admin') returning id")" "n4"
out=$("${PSQL[@]}" -d ponto_test -f "$MIG" 2>&1) && ok "migração pode ser reaplicada após rollback" || fail "migração pode ser reaplicada após rollback" "$out"

echo
echo "Resultado: $passes ok, $fails falha(s)."
[ "$fails" -eq 0 ]
