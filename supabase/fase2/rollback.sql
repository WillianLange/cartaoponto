-- =====================================================================
-- FASE 2: ROLLBACK. Devolve o banco ao estado compatível com o frontend v7
-- (acesso anônimo, senha em public.users). Usar só se a virada falhar e
-- ANTES de apagar private.users_password_backup.
-- Depois de rodar: republicar o frontend v7 (commit dd0274f).
-- =====================================================================
begin;

drop policy if exists users_select on public.users;
drop policy if exists punches_select on public.punches;
drop policy if exists punches_insert on public.punches;
drop policy if exists punches_update_admin on public.punches;
alter table public.users disable row level security;
alter table public.punches disable row level security;
drop trigger if exists punches_before_insert on public.punches;
drop trigger if exists punches_before_update on public.punches;
grant all on public.users, public.punches to anon, authenticated;

drop index if exists public.users_username_ativo_key;
alter table public.users add column if not exists password text;
update public.users u set password = b.password, "isActive" = b."isActive"
from private.users_password_backup b where b.id = u.id;

delete from auth.users a using public.users u where u."authId" = a.id;
update public.users set "authId" = null;

-- Conferência: todos os usuários voltaram a ter senha.
do $$ begin
  if exists (select 1 from public.users where password is null) then
    raise exception 'Rollback incompleto: usuário sem senha restaurada.';
  end if;
end $$;
commit;

-- Limpeza definitiva, somente após 7 dias de operação estável na v8:
--   drop table private.users_password_backup;
