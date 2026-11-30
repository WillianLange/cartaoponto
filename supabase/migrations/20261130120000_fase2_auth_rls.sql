-- =====================================================================
-- FASE 2: autenticação Supabase Auth + Row Level Security
-- Idempotente. Ordem na janela de virada:
--   1) publicar frontend v8; 2) esta migração; 3) fase2/migrar_contas.sql.
-- O frontend v7 deixa de funcionar quando o acesso anônimo é revogado.
-- =====================================================================

-- 1. Vínculo perfil -> conta de autenticação e carimbo de recebimento.
alter table public.users add column if not exists "authId" uuid;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'users_authId_fkey') then
    alter table public.users add constraint "users_authId_fkey"
      foreign key ("authId") references auth.users(id) on delete set null;
  end if;
end $$;
create unique index if not exists users_authid_key on public.users ("authId");

-- Hora do servidor em que a batida chegou (Portaria 671/2021: rastreabilidade).
-- Permite auditar batidas feitas offline e sincronizadas depois.
alter table public.punches add column if not exists "receivedAt" timestamptz not null default now();
create index if not exists punches_employeeid_ts_idx on public.punches ("employeeId", timestamp);

-- 2. Funções de apoio fora do schema exposto pela API (não viram RPC).
create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated;

create or replace function private.current_profile_id()
returns text language sql stable security definer set search_path = '' as $$
  select u.id from public.users u
  where u."authId" = auth.uid() and u."isActive" is true
  limit 1
$$;

create or replace function private.is_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.users u
    where u."authId" = auth.uid() and u."isActive" is true and u.role = 'admin'
  )
$$;

create or replace function private.iso_now()
returns text language sql stable set search_path = '' as $$
  select to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;

revoke all on function private.current_profile_id(), private.is_admin(), private.iso_now() from public, anon;
grant execute on function private.current_profile_id(), private.is_admin(), private.iso_now() to authenticated;

-- 3. Regras de integridade das batidas (mensagens claras para o app).
create or replace function private.punches_before_insert()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_ts timestamptz;
  v_admin boolean := private.is_admin();
begin
  new."receivedAt" := now();
  -- Manutenção direta no banco (postgres/service_role) não passa pelas regras do app.
  if current_user not in ('authenticated', 'anon') then return new; end if;
  begin
    v_ts := new.timestamp::timestamptz;
  exception when others then
    raise exception 'Horário da batida inválido.' using errcode = '22007';
  end;
  if v_ts > now() + interval '5 minutes' then
    raise exception 'Batida com horário futuro não é permitida.' using errcode = '22023';
  end if;
  if not v_admin then
    if new."employeeId" is distinct from private.current_profile_id() then
      raise exception 'Colaborador só registra o próprio ponto.' using errcode = '42501';
    end if;
    if new.source is distinct from 'self'
       or new."punchType" not in ('clock_in', 'lunch_out', 'lunch_in', 'clock_out')
       or new."pairId" is not null
       or new."revertedAt" is not null or new."revertedBy" is not null or new."revertReason" is not null then
      raise exception 'Operação permitida somente ao administrador.' using errcode = '42501';
    end if;
    if v_ts < now() - interval '7 days' then
      raise exception 'Batida com mais de 7 dias exige lançamento do administrador.' using errcode = '22023';
    end if;
  end if;
  return new;
end $$;

-- Registro de ponto é imutável: só a reversão (uma vez) é aceita, com autor
-- e horário definidos pelo servidor.
create or replace function private.punches_before_update()
returns trigger language plpgsql set search_path = '' as $$
begin
  if current_user not in ('authenticated', 'anon') then return new; end if;
  if (new.id, new."employeeId", new."punchType", new.timestamp, new.source, new.notes,
      new."createdAt", new.company, new."pairId", new."receivedAt")
     is distinct from
     (old.id, old."employeeId", old."punchType", old.timestamp, old.source, old.notes,
      old."createdAt", old.company, old."pairId", old."receivedAt") then
    raise exception 'Registro de ponto não pode ser alterado; use a reversão.' using errcode = '42501';
  end if;
  if old."revertedAt" is not null then
    raise exception 'Apontamento já revertido.' using errcode = '23514';
  end if;
  if new."revertedAt" is null or coalesce(btrim(new."revertReason"), '') = '' then
    raise exception 'Reversão exige motivo.' using errcode = '23514';
  end if;
  new."revertedAt" := private.iso_now();
  new."revertedBy" := private.current_profile_id();
  return new;
end $$;

drop trigger if exists punches_before_insert on public.punches;
create trigger punches_before_insert before insert on public.punches
  for each row execute function private.punches_before_insert();
drop trigger if exists punches_before_update on public.punches;
create trigger punches_before_update before update on public.punches
  for each row execute function private.punches_before_update();

-- 4. Permissões: anônimo não acessa nada; autenticado só o que a política liberar.
revoke all on public.users, public.punches from anon, authenticated;
grant select on public.users to authenticated;          -- escritas de usuários: só via Edge Function admin-users
grant select, insert on public.punches to authenticated;
grant update ("revertedAt", "revertedBy", "revertReason") on public.punches to authenticated;

alter table public.users enable row level security;
alter table public.punches enable row level security;

drop policy if exists users_select on public.users;
create policy users_select on public.users for select to authenticated
  using ((select private.is_admin()) or "authId" = (select auth.uid()));

drop policy if exists punches_select on public.punches;
create policy punches_select on public.punches for select to authenticated
  using ((select private.is_admin()) or "employeeId" = (select private.current_profile_id()));

drop policy if exists punches_insert on public.punches;
create policy punches_insert on public.punches for insert to authenticated
  with check ((select private.is_admin()) or "employeeId" = (select private.current_profile_id()));

drop policy if exists punches_update_admin on public.punches;
create policy punches_update_admin on public.punches for update to authenticated
  using ((select private.is_admin())) with check ((select private.is_admin()));
-- Sem política de DELETE: exclusão física é impossível pela API.
-- A coluna password é removida em fase2/migrar_contas.sql, depois de copiada para o Auth.
