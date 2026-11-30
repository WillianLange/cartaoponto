# Inova Soluções | Cartão Ponto no Navegador

Portal do colaborador para registro de ponto no navegador (PWA), com dados no Supabase e operação resiliente a falhas de rede.

## Como abrir

- abrir `index.html` na raiz do projeto ou publicar a pasta em `HTTPS` (necessário para instalar como PWA)
- no Windows: `Iniciar-Sistema.bat`, `.\Abrir-Sistema.ps1` ou `.\install.ps1` (cria atalho no desktop)

## Uso no celular

A aplicação é um `PWA` instalável: publicada em `HTTPS`, o colaborador abre no navegador do celular e adiciona à tela inicial.

## Credenciais iniciais

- Login: `admin`
- Senha: `123456` (criado somente quando o banco na nuvem responde e está vazio)

## O que esta versão faz

- login, cadastro e edição de colaboradores com jornada de 4 ou 2 batidas e carga prevista por dia da semana
- seleção de empresa no ponto: escolhida na entrada e no retorno do almoço, fixa até a batida seguinte
- inserção manual de batidas pelo administrador
- **lançamento de horas extras pelo administrador** em dias com a jornada regular fechada: empresa, início, fim e justificativa obrigatória; sem sobreposição com a jornada ou com outras extras
- reversão de batidas **com trilha de auditoria**: o registro original é mantido e marcado como revertido (data, responsável e motivo); extras revertem o par inteiro
- apuração exclusivamente em tempo (HH:MM): previsto, trabalhado, extras em dia útil, extras em domingo/feriado, déficit e saldo do banco de horas
- tolerância do Art. 58, §1º da CLT (10 min/dia) sobre a jornada regular; acima do limite computa a totalidade (Súmula 366 do TST); extras lançadas são computadas integralmente
- feriados nacionais e municipais de Brusque (inclusive datas móveis e 4 de agosto)
- relatório geral e por empresa, com exportação em CSV e espelho de ponto para impressão
- backup e restauração em JSON

## Como os dados são salvos

- **Fonte principal:** Supabase (tabelas `users` e `punches`), acessado via REST
- **Leitura paginada** em blocos de 1.000 linhas com ordenação estável, para não perder registros no limite da API
- **Escritas resilientes:** timeout de 10 s, retry com backoff exponencial para falhas transitórias e fila local de pendências (`outbox`) que reenvia automaticamente quando a conexão volta; o rodapé mostra o estado da nuvem e as pendências
- **Cache local:** `localStorage` guarda a última cópia para consulta sem internet
- antes de gravar uma batida, o sistema relê o dia na nuvem para evitar duplicidade entre dispositivos

## Estrutura

- `index.html`, `styles.css`, `app.js`: interface, regras de negócio e integração
- `sw.js`, `manifest.webmanifest`, `icons/`: PWA (o service worker só armazena arquivos da própria aplicação, nunca dados da API)
- `tests/app.test.js`: testes automatizados (`npm test`)

## Pendências conhecidas

- **Segurança:** RLS desativado e senhas em texto puro no Supabase. Próxima etapa planejada: Supabase Auth + políticas RLS.
- alertas de intervalo intrajornada (Art. 71), interjornada (Art. 66) e adicional noturno (Art. 73) ainda não implementados
- extras que cruzam a meia-noite devem ser lançadas em dois dias
