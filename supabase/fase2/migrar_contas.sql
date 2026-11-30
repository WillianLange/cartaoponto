-- =====================================================================
-- FASE 2: migração das contas para o Supabase Auth (executar UMA vez,
-- logo após a migração 20261130120000_fase2_auth_rls.sql).
-- Tudo roda numa única transação: qualquer falha desfaz o script inteiro.
--
-- Decisões a confirmar antes de rodar (bloco "parâmetros"):
--   * domínio técnico dos e-mails de login (o usuário digita só o login);
--   * qual dos dois cadastros "admin" permanece e de qual vem a senha;
--   * cadastros a desativar (o duplicado criado pelo seed).
-- Todas as contas migradas ficam marcadas para troca obrigatória de senha:
-- as senhas atuais estavam legíveis pela API pública e devem ser tratadas
-- como expostas.
-- =====================================================================
do $migracao$
declare
  -- ------------------------- parâmetros -------------------------
  v_dominio            text   := 'ponto.inovasolucoes.app';
  v_admin_mantido      text   := 'admin-id-primario';
  v_admin_senha_de     text   := 'admin-id-primario';  -- senha própria do admin original (confirmado pelo Willian em 30/11)
  v_desativar          text[] := array['6aa0678f-55d1-4ca5-aefc-cc55b3b18c90'];
  -- ---------------------------------------------------------------
  r                record;
  v_uid            uuid;
  v_email          text;
  v_senha          text;
  v_ativos         int;
  v_vinculados     int;
begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'users' and column_name = 'password') is false then
    raise exception 'Coluna password já removida: migração de contas já executada.';
  end if;

  -- Cópia de segurança das senhas antigas para eventual rollback.
  -- Schema private não é exposto pela API. Apagar após a estabilização (ver rollback.sql).
  create table if not exists private.users_password_backup as
    select id, username, password, "isActive", now() as backed_up_at from public.users;
  revoke all on private.users_password_backup from public, anon, authenticated;

  update public.users set "isActive" = false, "updatedAt" = private.iso_now()
  where id = any(v_desativar);

  if exists (select lower(username) from public.users where "isActive" group by lower(username) having count(*) > 1) then
    raise exception 'Há logins duplicados entre usuários ativos. Ajuste v_desativar.';
  end if;
  if exists (select 1 from public.users where "isActive" and username !~ '^[a-z0-9][a-z0-9._-]*$') then
    raise exception 'Há login com caractere inválido para conta de acesso: %',
      (select string_agg(username, ', ') from public.users where "isActive" and username !~ '^[a-z0-9][a-z0-9._-]*$');
  end if;

  for r in select * from public.users where "isActive" and "authId" is null order by id loop
    v_senha := case when r.id = v_admin_mantido
      then (select password from public.users where id = v_admin_senha_de)
      else r.password end;
    if coalesce(length(v_senha), 0) < 6 then
      raise exception 'Usuário % sem senha válida para migrar.', r.username;
    end if;

    v_uid := gen_random_uuid();
    v_email := lower(r.username) || '@' || v_dominio;

    insert into auth.users (
      instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
      confirmation_token, recovery_token, email_change_token_new, email_change,
      is_super_admin, is_sso_user, is_anonymous)
    values (
      '00000000-0000-0000-0000-000000000000', v_uid, 'authenticated', 'authenticated', v_email,
      extensions.crypt(v_senha, extensions.gen_salt('bf', 10)), now(),
      jsonb_build_object('provider', 'email', 'providers', jsonb_build_array('email'),
                         'must_change_password', true, 'profile_id', r.id),
      jsonb_build_object('name', r.name), now(), now(),
      '', '', '', '', false, false, false);

    insert into auth.identities (provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
    values (v_uid::text, v_uid,
            jsonb_build_object('sub', v_uid::text, 'email', v_email, 'email_verified', true, 'phone_verified', false),
            'email', null, now(), now());

    update public.users set "authId" = v_uid where id = r.id;
  end loop;

  select count(*) into v_ativos from public.users where "isActive";
  select count(*) into v_vinculados from public.users where "isActive" and "authId" is not null;
  if v_ativos <> v_vinculados then
    raise exception 'Vinculação incompleta: % ativos, % vinculados.', v_ativos, v_vinculados;
  end if;

  alter table public.users drop column password;
  create unique index if not exists users_username_ativo_key on public.users (lower(username)) where "isActive";

  raise notice 'Contas migradas: % usuário(s) ativo(s) vinculado(s) ao Auth.', v_vinculados;
end
$migracao$;
