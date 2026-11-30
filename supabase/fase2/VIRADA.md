# Fase 2: roteiro de virada (Auth + RLS)

## O que muda

- Login passa a ser feito pelo **Supabase Auth**. O colaborador continua digitando só o login; por trás vira `login@ponto.inovasolucoes.app`.
- Senhas saem de `public.users` e ficam no Auth, com **hash bcrypt**.
- **RLS ativo**: sem login, a chave pública não lê nada. O colaborador vê só o próprio perfil e as próprias batidas. O administrador vê tudo.
- Batidas são **imutáveis** no banco. A única alteração aceita é a reversão, uma vez só, com autor e horário gravados pelo servidor.
- Cadastro, troca de login, redefinição de senha e bloqueio de usuários passam pela Edge Function `admin-users`.
- Todas as contas migradas precisam **trocar a senha no primeiro acesso**, porque as senhas atuais estavam legíveis pela API pública.

## Pré-requisitos (painel do Supabase)

1. Authentication > Sign In / Providers: **desligar "Allow new users to sign up"**.
2. Authentication > Sign In / Providers > Email: **desligar "Confirm email"**. As contas já nascem confirmadas, então isso só evita pedido de confirmação em mudanças de login.

## Ordem da janela (cerca de 10 minutos, fora do horário de batida)

| # | Passo | Quem |
|---|---|---|
| 1 | Publicar a Edge Function `admin-users` (`--no-verify-jwt`) | Claude |
| 2 | Publicar o frontend v8 no GitHub | Claude |
| 3 | Aplicar `migrations/20261130120000_fase2_auth_rls.sql` | Claude |
| 4 | Executar `fase2/migrar_contas.sql` | Claude |
| 5 | Entrar como admin, trocar a senha e verificar painel e relatório | Willian |
| 6 | Entrar como um colaborador, trocar a senha e verificar Meu ponto | Willian |
| 7 | Rodar o advisor de segurança do Supabase (RLS desligado deve sumir) | Claude |

Entre os passos 3 e 4 o sistema fica alguns segundos sem login. Batidas tentadas nesse intervalo ficam na fila local do navegador e sobem sozinhas.

## Critério de rollback

Rodar o rollback se o login falhar no passo 5 ou 6 e a causa não for corrigida em 15 minutos.

1. Executar `fase2/rollback.sql`.
2. Republicar o frontend v7 (commit `dd0274f`).

Batidas feitas na v8 continuam no banco e aparecem na v7.

## Limpeza (7 dias após a virada estável)

- `drop table private.users_password_backup;`

## Testes que sustentam este roteiro

- `supabase/tests/rls_test.sh`: 41 verificações num Postgres 16 local que imita o Supabase. Cobre migração, contas, anônimo, colaborador, admin, conta desativada e rollback.
- `supabase/functions/admin-users/index.test.mjs`: 15 cenários da Edge Function. Cobre permissão, validação, compensação, bloqueio e timeout.
- `tests/app.test.js`: regras CLT, extras, reversão, paginação, retry, fila offline, autenticação, renovação de token e fila por usuário.
- `e2e_v8.py` (Playwright no Chrome): 29 verificações de fluxo real no navegador.
