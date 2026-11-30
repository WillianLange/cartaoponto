-- Ambiente local que imita o Supabase para testar a Fase 2 sem tocar em produção.
-- Recria: papéis anon/authenticated/service_role, schema auth (users, identities,
-- auth.uid() lendo request.jwt.claims), pgcrypto em "extensions" e as tabelas
-- public.users / public.punches com o mesmo formato do banco de produção.
drop database if exists ponto_test;
create database ponto_test;
\connect ponto_test

do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
end $$;

create schema extensions;
create extension pgcrypto with schema extensions;
create schema auth;

create table auth.users (
  instance_id uuid, id uuid primary key, aud varchar, role varchar, email varchar unique,
  encrypted_password varchar, email_confirmed_at timestamptz, invited_at timestamptz,
  confirmation_token varchar, confirmation_sent_at timestamptz, recovery_token varchar,
  recovery_sent_at timestamptz, email_change_token_new varchar, email_change varchar,
  email_change_sent_at timestamptz, last_sign_in_at timestamptz, raw_app_meta_data jsonb,
  raw_user_meta_data jsonb, is_super_admin boolean, created_at timestamptz, updated_at timestamptz,
  phone text default null, phone_confirmed_at timestamptz, phone_change text default '',
  phone_change_token varchar default '', phone_change_sent_at timestamptz,
  email_change_token_current varchar default '', email_change_confirm_status smallint default 0,
  banned_until timestamptz, reauthentication_token varchar default '', reauthentication_sent_at timestamptz,
  is_sso_user boolean not null default false, deleted_at timestamptz, is_anonymous boolean not null default false
);
create table auth.identities (
  provider_id text not null, user_id uuid not null references auth.users(id) on delete cascade,
  identity_data jsonb not null, provider text not null, last_sign_in_at timestamptz,
  created_at timestamptz, updated_at timestamptz,
  email text generated always as (lower(identity_data ->> 'email')) stored,
  id uuid not null default gen_random_uuid() primary key,
  unique (provider_id, provider)
);
create function auth.uid() returns uuid language sql stable as $$
  select nullif(coalesce(current_setting('request.jwt.claim.sub', true),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')), '')::uuid
$$;
grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;

create table public.users (
  id text primary key, name text, username text, password text, role text, "journeyType" text,
  department text, "workSchedule" text, "expectedHoursWeekly" jsonb, "isActive" boolean,
  "createdAt" text, "updatedAt" text, companies text[] default '{}'::text[]
);
create table public.punches (
  id text primary key, "employeeId" text references public.users(id), "punchType" text,
  timestamp text, source text, notes text, "createdAt" text, company text,
  "pairId" text, "revertedAt" text, "revertedBy" text, "revertReason" text
);
-- Mesmo estado de permissões de produção hoje: tudo liberado para anon/authenticated.
grant usage on schema public to anon, authenticated, service_role;
grant all on public.users, public.punches to anon, authenticated, service_role;

-- Massa de teste espelhando a situação real (inclui os dois "admin" duplicados).
insert into public.users values
 ('admin-id-primario','Administrador','admin','senhaAdm1','admin','integral','Gestão','',
  '[0,8,8,8,8,8,0]','true','2024-01-01T12:00:00.000Z','2024-01-01T12:00:00.000Z','{"Inova"}'),
 ('6aa0678f-55d1-4ca5-aefc-cc55b3b18c90','Administrador','admin','123456','admin','integral','Gestão','',
  '[0,8,8,8,8,8,0]','true','2026-06-12T20:57:54.127Z','2026-06-12T20:57:54.127Z','{}'),
 ('emp-a','Ana Teste','ana','senhaAna1','employee','integral','Tinturaria','08:00-17:00',
  '[0,8,8,8,8,8,0]','true','2025-01-01T00:00:00Z','2025-01-01T00:00:00Z','{"Empresa A","Empresa B"}'),
 ('emp-b','Bruno Teste','bruno','senhaBru1','employee','meio-periodo','Laboratório','',
  '[0,4,4,4,4,4,0]','true','2025-01-01T00:00:00Z','2025-01-01T00:00:00Z','{"Empresa A"}');
insert into public.punches values
 ('p-a1','emp-a','clock_in','2026-11-27T11:00:00.000Z','self','','2026-11-27T11:00:00.000Z','Empresa A',null,null,null,null),
 ('p-a2','emp-a','clock_out','2026-11-27T20:00:00.000Z','self','','2026-11-27T20:00:00.000Z','Empresa A',null,null,null,null),
 ('p-b1','emp-b','clock_in','2026-11-27T11:00:00.000Z','self','','2026-11-27T11:00:00.000Z','Empresa A',null,null,null,null),
 ('p-adm','admin-id-primario','clock_in','2024-01-02T11:00:00.000Z','self','','2024-01-02T11:00:00.000Z','Inova',null,null,null,null);
