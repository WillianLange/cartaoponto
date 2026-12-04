-- =====================================================================
-- v8.2: jornada com vigência + fechamento de período
-- Idempotente e compatível com o frontend v8.1 (as tabelas novas ficam
-- sem uso até a v8.2 entrar). Ordem: 1) esta migração; 2) frontend v8.2.
--
-- Regras:
--   * work_schedules: cada alteração de carga horária vira uma versão nova
--     com data de vigência. Versões nunca são editadas nem apagadas.
--   * period_closings: mês fechado não aceita batida, reversão nem nova
--     vigência de jornada, para ninguém. Reabrir exige motivo e fica registrado.
--   * period_snapshots: retrato do espelho de cada colaborador no fechamento.
--     O relatório de mês fechado é exibido a partir dele.
--   * Fechamento automático no dia 2 de cada mês (pg_cron), para o mês anterior,
--     se ele nunca foi fechado nem reaberto.
-- =====================================================================

-- 1. Funções de apoio -------------------------------------------------
create or replace function private.valid_week_hours(p jsonb)
returns boolean language sql immutable set search_path = '' as $$
  select jsonb_typeof(p) = 'array'
     and jsonb_array_length(p) = 7
     and not exists (
       select 1 from jsonb_array_elements(p) e
       where jsonb_typeof(e) <> 'number' or (e #>> '{}')::numeric < 0 or (e #>> '{}')::numeric > 24
     )
$$;

-- Data civil de Brasília de um instante ISO (o fechamento é por mês local).
create or replace function private.local_date(p_ts text)
returns date language plpgsql stable set search_path = '' as $$
begin
  return (p_ts::timestamptz at time zone 'America/Sao_Paulo')::date;
exception when others then
  return null;
end $$;

create or replace function private.today_local()
returns date language sql stable set search_path = '' as $$
  select (now() at time zone 'America/Sao_Paulo')::date
$$;

-- 2. Histórico de jornada --------------------------------------------
create table if not exists public.work_schedules (
  id uuid primary key default gen_random_uuid(),
  "employeeId" text not null references public.users(id),
  "validFrom" date not null,
  "expectedHoursWeekly" jsonb not null check (private.valid_week_hours("expectedHoursWeekly")),
  "workSchedule" text not null default '',
  reason text not null default '',
  "createdAt" timestamptz not null default now(),
  "createdBy" text
);
create index if not exists work_schedules_emp_idx on public.work_schedules ("employeeId", "validFrom", "createdAt");

-- Jornada atual de cada perfil vira a versão inicial, válida desde sempre.
insert into public.work_schedules ("employeeId", "validFrom", "expectedHoursWeekly", "workSchedule", reason)
select u.id, date '2000-01-01',
       case when private.valid_week_hours(to_jsonb(u."expectedHoursWeekly")) then to_jsonb(u."expectedHoursWeekly")
            else '[0,8,8,8,8,8,0]'::jsonb end,
       coalesce(u."workSchedule", ''), 'Jornada inicial (migração v8.2)'
from public.users u
where not exists (select 1 from public.work_schedules w where w."employeeId" = u.id);

-- 3. Fechamento de período -------------------------------------------
create table if not exists public.period_closings (
  id uuid primary key default gen_random_uuid(),
  period date not null check (period = date_trunc('month', period)::date),
  mode text not null check (mode in ('manual', 'auto')),
  "closedAt" timestamptz not null default now(),
  "closedBy" text,
  "reopenedAt" timestamptz,
  "reopenedBy" text,
  "reopenReason" text
);
create unique index if not exists period_closings_active_key on public.period_closings (period) where "reopenedAt" is null;

create table if not exists public.period_snapshots (
  "closingId" uuid not null references public.period_closings(id),
  "employeeId" text not null references public.users(id),
  report jsonb not null,
  "createdAt" timestamptz not null default now(),
  "createdBy" text,
  primary key ("closingId", "employeeId")
);

create or replace function private.is_period_closed(p_day date)
returns boolean language sql stable security definer set search_path = '' as $$
  select p_day is not null and exists (
    select 1 from public.period_closings c
    where c.period = date_trunc('month', p_day)::date and c."reopenedAt" is null
  )
$$;

-- Último dia coberto por fechamento ativo (vigências novas começam depois dele).
create or replace function private.last_closed_day()
returns date language sql stable security definer set search_path = '' as $$
  select (max(c.period) + interval '1 month' - interval '1 day')::date
  from public.period_closings c where c."reopenedAt" is null
$$;

revoke all on function private.valid_week_hours(jsonb), private.local_date(text), private.today_local(),
  private.is_period_closed(date), private.last_closed_day() from public, anon;
grant execute on function private.valid_week_hours(jsonb), private.local_date(text), private.today_local(),
  private.is_period_closed(date), private.last_closed_day() to authenticated;

-- 4. Travas -----------------------------------------------------------
-- Vale para todos os papéis, inclusive manutenção direta: para mexer num mês
-- fechado é preciso reabri-lo (com motivo registrado).
create or replace function private.punches_period_lock()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_day date := private.local_date(case when tg_op = 'INSERT' then new.timestamp else old.timestamp end);
begin
  if private.is_period_closed(v_day) then
    raise exception 'O período %/% está fechado. Reabra o fechamento para alterar registros desse mês.',
      to_char(v_day, 'MM'), to_char(v_day, 'YYYY') using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' and private.is_period_closed(private.local_date(new.timestamp)) then
    raise exception 'O período de destino está fechado.' using errcode = '42501';
  end if;
  return new;
end $$;

drop trigger if exists punches_period_lock on public.punches;
create trigger punches_period_lock before insert or update on public.punches
  for each row execute function private.punches_period_lock();

create or replace function private.work_schedules_before_insert()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_last date := private.last_closed_day();
begin
  new."createdAt" := clock_timestamp();  -- ordem exata mesmo dentro da mesma transação
  if current_user in ('authenticated', 'anon') then
    new."createdBy" := private.current_profile_id();
  end if;
  new."workSchedule" := coalesce(btrim(new."workSchedule"), '');
  new.reason := coalesce(btrim(new.reason), '');
  -- A primeira versão de um perfil novo nasce sem batidas, então não afeta meses fechados.
  if v_last is not null and new."validFrom" <= v_last
     and exists (select 1 from public.work_schedules w where w."employeeId" = new."employeeId") then
    raise exception 'A nova jornada precisa começar depois do último mês fechado (%). Reabra o fechamento para alterar a jornada desse período.',
      to_char(v_last, 'MM/YYYY') using errcode = '42501';
  end if;
  return new;
end $$;

drop trigger if exists work_schedules_before_insert on public.work_schedules;
create trigger work_schedules_before_insert before insert on public.work_schedules
  for each row execute function private.work_schedules_before_insert();

-- Perfil novo (criado pela Edge Function) já nasce com a versão inicial de jornada.
create or replace function private.users_after_insert_schedule()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.work_schedules ("employeeId", "validFrom", "expectedHoursWeekly", "workSchedule", reason, "createdBy")
  values (new.id, date '2000-01-01',
          case when private.valid_week_hours(to_jsonb(new."expectedHoursWeekly")) then to_jsonb(new."expectedHoursWeekly")
               else '[0,8,8,8,8,8,0]'::jsonb end,
          coalesce(new."workSchedule", ''), 'Jornada do cadastro', private.current_profile_id());
  return new;
end $$;

drop trigger if exists users_after_insert_schedule on public.users;
create trigger users_after_insert_schedule after insert on public.users
  for each row execute function private.users_after_insert_schedule();

-- 4b. Férias coletivas (valem para toda a equipe) ----------------------
-- Dias dentro de um período ativo têm carga prevista zero. Lançamento e
-- revogação só pelo admin; datas não mudam depois de gravadas (para corrigir,
-- revoga e lança de novo). Nada disso é aceito em mês fechado.
create table if not exists public.collective_leaves (
  id uuid primary key default gen_random_uuid(),
  "startDate" date not null,
  "endDate" date not null,
  description text not null default '',
  "createdAt" timestamptz not null default now(),
  "createdBy" text,
  "revokedAt" timestamptz,
  "revokedBy" text,
  "revokeReason" text,
  check ("endDate" >= "startDate" and "endDate" - "startDate" <= 92)
);

create or replace function private.range_touches_closed(p_start date, p_end date)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.period_closings c
    where c."reopenedAt" is null
      and c.period between date_trunc('month', p_start)::date and date_trunc('month', p_end)::date
  )
$$;
revoke all on function private.range_touches_closed(date, date) from public, anon;
grant execute on function private.range_touches_closed(date, date) to authenticated;

create or replace function private.collective_leaves_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new."createdAt" := now();
    new."revokedAt" := null; new."revokedBy" := null; new."revokeReason" := null;
    new.description := coalesce(btrim(new.description), '');
    if current_user in ('authenticated', 'anon') then new."createdBy" := private.current_profile_id(); end if;
    if exists (select 1 from public.collective_leaves l
               where l."revokedAt" is null and l."startDate" <= new."endDate" and l."endDate" >= new."startDate") then
      raise exception 'Já existe férias coletivas lançadas nesse intervalo. Revogue a anterior para lançar de novo.' using errcode = '23P01';
    end if;
  else
    if (new.id, new."startDate", new."endDate", new.description, new."createdAt", new."createdBy")
       is distinct from (old.id, old."startDate", old."endDate", old.description, old."createdAt", old."createdBy") then
      raise exception 'Férias coletivas lançadas não podem ser editadas; revogue e lance de novo.' using errcode = '42501';
    end if;
    if old."revokedAt" is not null then
      raise exception 'Este lançamento já foi revogado.' using errcode = '23514';
    end if;
    if new."revokedAt" is null or length(coalesce(btrim(new."revokeReason"), '')) < 5 then
      raise exception 'Revogação exige motivo (mínimo de 5 caracteres).' using errcode = '23514';
    end if;
    new."revokedAt" := now();
    new."revokedBy" := private.current_profile_id();
    new."revokeReason" := btrim(new."revokeReason");
  end if;
  if private.range_touches_closed(new."startDate", new."endDate") then
    raise exception 'O intervalo de férias coletivas inclui mês fechado. Reabra o fechamento para alterar.' using errcode = '42501';
  end if;
  return new;
end $$;

drop trigger if exists collective_leaves_guard on public.collective_leaves;
create trigger collective_leaves_guard before insert or update on public.collective_leaves
  for each row execute function private.collective_leaves_guard();

-- 5. Operações de fechamento (RPC, somente administrador) --------------
create or replace function private.insert_snapshots(p_closing uuid, p_snapshots jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_count integer;
begin
  if p_snapshots is null or jsonb_typeof(p_snapshots) <> 'array' then return 0; end if;
  insert into public.period_snapshots ("closingId", "employeeId", report, "createdBy")
  select p_closing, s ->> 'employeeId', s -> 'report', private.current_profile_id()
  from jsonb_array_elements(p_snapshots) s
  where jsonb_typeof(s -> 'report') = 'object'
    and exists (select 1 from public.users u where u.id = s ->> 'employeeId')
  on conflict ("closingId", "employeeId") do nothing;   -- retrato é imutável
  get diagnostics v_count = row_count;
  return v_count;
end $$;

create or replace function public.close_period(p_period date, p_snapshots jsonb default '[]'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_row public.period_closings;
  v_saved integer;
begin
  if not private.is_admin() then
    raise exception 'Somente o administrador fecha períodos.' using errcode = '42501';
  end if;
  if p_period is null or p_period <> date_trunc('month', p_period)::date then
    raise exception 'Informe o primeiro dia do mês a fechar.' using errcode = '22023';
  end if;
  if p_period >= date_trunc('month', private.today_local())::date then
    raise exception 'Só é possível fechar meses já encerrados.' using errcode = '22023';
  end if;
  if private.is_period_closed(p_period) then
    raise exception 'Este mês já está fechado.' using errcode = '23505';
  end if;
  insert into public.period_closings (period, mode, "closedBy")
  values (p_period, 'manual', private.current_profile_id()) returning * into v_row;
  v_saved := private.insert_snapshots(v_row.id, p_snapshots);
  return to_jsonb(v_row) || jsonb_build_object('snapshots', v_saved);
end $$;

create or replace function public.save_period_snapshots(p_period date, p_snapshots jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  if not private.is_admin() then
    raise exception 'Somente o administrador grava retratos de fechamento.' using errcode = '42501';
  end if;
  select c.id into v_id from public.period_closings c where c.period = p_period and c."reopenedAt" is null;
  if v_id is null then
    raise exception 'Este mês não está fechado.' using errcode = '22023';
  end if;
  return jsonb_build_object('closingId', v_id, 'snapshots', private.insert_snapshots(v_id, p_snapshots));
end $$;

create or replace function public.reopen_period(p_period date, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_row public.period_closings;
begin
  if not private.is_admin() then
    raise exception 'Somente o administrador reabre períodos.' using errcode = '42501';
  end if;
  if length(coalesce(btrim(p_reason), '')) < 5 then
    raise exception 'Informe o motivo da reabertura (mínimo de 5 caracteres).' using errcode = '23514';
  end if;
  update public.period_closings c
     set "reopenedAt" = now(), "reopenedBy" = private.current_profile_id(), "reopenReason" = btrim(p_reason)
   where c.period = p_period and c."reopenedAt" is null
  returning * into v_row;
  if v_row.id is null then
    raise exception 'Este mês não está fechado.' using errcode = '22023';
  end if;
  return to_jsonb(v_row);
end $$;

-- Fechamento automático: mês anterior, somente se nunca foi fechado nem reaberto
-- (uma reabertura deliberada do administrador não é desfeita pelo agendamento).
create or replace function private.auto_close_previous_month()
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_period date := (date_trunc('month', private.today_local()) - interval '1 month')::date;
begin
  if exists (select 1 from public.period_closings c where c.period = v_period) then
    return 'ignorado: ' || to_char(v_period, 'MM/YYYY') || ' já teve fechamento';
  end if;
  insert into public.period_closings (period, mode, "closedBy") values (v_period, 'auto', null);
  return 'fechado: ' || to_char(v_period, 'MM/YYYY');
end $$;

revoke all on function private.insert_snapshots(uuid, jsonb), private.auto_close_previous_month() from public, anon, authenticated;
revoke all on function public.close_period(date, jsonb), public.save_period_snapshots(date, jsonb),
  public.reopen_period(date, text) from public, anon;
grant execute on function public.close_period(date, jsonb), public.save_period_snapshots(date, jsonb),
  public.reopen_period(date, text) to authenticated;

-- 6. Permissões e RLS --------------------------------------------------
revoke all on public.work_schedules, public.period_closings, public.period_snapshots from anon, authenticated;
grant select, insert on public.work_schedules to authenticated;      -- sem update/delete: versões imutáveis
grant select on public.period_closings, public.period_snapshots to authenticated;  -- escrita só pelas RPCs

alter table public.work_schedules enable row level security;
alter table public.period_closings enable row level security;
alter table public.period_snapshots enable row level security;

drop policy if exists work_schedules_select on public.work_schedules;
create policy work_schedules_select on public.work_schedules for select to authenticated
  using ((select private.is_admin()) or "employeeId" = (select private.current_profile_id()));
drop policy if exists work_schedules_insert on public.work_schedules;
create policy work_schedules_insert on public.work_schedules for insert to authenticated
  with check ((select private.is_admin()));

drop policy if exists period_closings_select on public.period_closings;
create policy period_closings_select on public.period_closings for select to authenticated
  using ((select private.current_profile_id()) is not null);

drop policy if exists period_snapshots_select on public.period_snapshots;
create policy period_snapshots_select on public.period_snapshots for select to authenticated
  using ((select private.is_admin()) or "employeeId" = (select private.current_profile_id()));

revoke all on public.collective_leaves from anon, authenticated;
grant select, insert on public.collective_leaves to authenticated;
grant update ("revokedAt", "revokeReason") on public.collective_leaves to authenticated;  -- só revogação
alter table public.collective_leaves enable row level security;

drop policy if exists collective_leaves_select on public.collective_leaves;
create policy collective_leaves_select on public.collective_leaves for select to authenticated
  using ((select private.current_profile_id()) is not null);
drop policy if exists collective_leaves_insert on public.collective_leaves;
create policy collective_leaves_insert on public.collective_leaves for insert to authenticated
  with check ((select private.is_admin()));
drop policy if exists collective_leaves_update on public.collective_leaves;
create policy collective_leaves_update on public.collective_leaves for update to authenticated
  using ((select private.is_admin())) with check ((select private.is_admin()));

-- 7. Agendamento (dia 2, 03:00 de Brasília = 06:00 UTC) ----------------
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
    perform cron.unschedule(jobid) from cron.job where jobname = 'ponto-fechamento-automatico';
    perform cron.schedule('ponto-fechamento-automatico', '0 6 2 * *', 'select private.auto_close_previous_month()');
  else
    raise notice 'pg_cron indisponível: fechamento automático não agendado.';
  end if;
end $$;
