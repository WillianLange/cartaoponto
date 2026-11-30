// Edge Function "admin-users": única porta de escrita para cadastros de usuários.
// Usa a API administrativa do Supabase Auth (chave secreta só no servidor) para
// criar contas, trocar login, redefinir senha e bloquear acesso, mantendo o
// perfil em public.users sincronizado. Somente administradores ativos chamam.
//
// Deploy: supabase functions deploy admin-users --no-verify-jwt
// (o token do chamador é validado aqui dentro, em /auth/v1/user, o que funciona
// com chaves JWT legadas ou assimétricas).

type Env = { url: string; serviceKey: string; emailDomain: string };
type Json = Record<string, unknown>;
type Profile = {
  id: string; name: string; username: string; role: string; journeyType: string;
  department: string; workSchedule: string; expectedHoursWeekly: number[];
  isActive: boolean; companies: string[]; authId: string | null;
  createdAt: string; updatedAt: string;
};

const TIMEOUT_MS = 10_000;
const BAN_FOREVER = "876000h";
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,39}$/;
const JOURNEYS = new Set(["integral", "meio-periodo"]);
const PROFILE_FIELDS = "id,name,username,role,journeyType,department,workSchedule,expectedHoursWeekly,isActive,companies,authId,createdAt,updatedAt";

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-correlation-id",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function log(level: string, event: string, data: Json) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, event, ...data }));
}

function isoNow() { return new Date().toISOString(); }

function reply(status: number, body: Json) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

async function call(fetchImpl: typeof fetch, url: string, init: RequestInit & { key: string; bearer?: string }) {
  const { key, bearer, ...rest } = init;
  const response = await fetchImpl(url, {
    ...rest,
    headers: { apikey: key, Authorization: `Bearer ${bearer ?? key}`, "Content-Type": "application/json", ...(rest.headers || {}) },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: response.status, ok: response.ok, body };
}

// ---------- validação (rejeita qualquer campo inesperado ou malformado) ----------
function str(value: unknown, field: string, { required = false, max = 120 } = {}): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new HttpError(400, `Campo obrigatório: ${field}.`);
    return undefined;
  }
  if (typeof value !== "string") throw new HttpError(400, `Campo inválido: ${field}.`);
  const clean = value.trim();
  if (required && !clean) throw new HttpError(400, `Campo obrigatório: ${field}.`);
  if (clean.length > max) throw new HttpError(400, `Campo muito longo: ${field}.`);
  return clean;
}

function username(value: unknown, required: boolean) {
  const clean = str(value, "login", { required, max: 40 })?.toLowerCase();
  if (clean !== undefined && !USERNAME_RE.test(clean)) {
    throw new HttpError(400, "Login inválido: use de 2 a 40 caracteres entre letras minúsculas, números, ponto, hífen ou sublinhado.");
  }
  return clean;
}

function password(value: unknown, required: boolean) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new HttpError(400, "Informe a senha inicial.");
    return undefined;
  }
  if (typeof value !== "string" || value.length < 8 || value.length > 72) {
    throw new HttpError(400, "A senha deve ter entre 8 e 72 caracteres.");
  }
  return value;
}

export function parseProfileFields(input: Json, requireAll: boolean) {
  const out: Partial<Profile> = {};
  const name = str(input.name, "nome", { required: requireAll });
  if (name !== undefined) out.name = name;
  if (input.journeyType !== undefined || requireAll) {
    if (!JOURNEYS.has(String(input.journeyType))) throw new HttpError(400, "Tipo de jornada inválido.");
    out.journeyType = String(input.journeyType);
  }
  const department = str(input.department, "setor");
  if (department !== undefined) out.department = department;
  const workSchedule = str(input.workSchedule, "carga horária");
  if (workSchedule !== undefined) out.workSchedule = workSchedule;
  if (input.expectedHoursWeekly !== undefined || requireAll) {
    const hours = input.expectedHoursWeekly;
    if (!Array.isArray(hours) || hours.length !== 7 || hours.some((h) => typeof h !== "number" || !Number.isFinite(h) || h < 0 || h > 24)) {
      throw new HttpError(400, "Carga diária inválida: informe 7 valores entre 0 e 24 horas.");
    }
    out.expectedHoursWeekly = hours as number[];
  }
  if (input.companies !== undefined || requireAll) {
    const list = input.companies;
    if (!Array.isArray(list) || list.some((c) => typeof c !== "string")) throw new HttpError(400, "Lista de empresas inválida.");
    const companies = Array.from(new Set((list as string[]).map((c) => c.trim()).filter(Boolean)));
    if (!companies.length) throw new HttpError(400, "Cadastre pelo menos uma empresa para o colaborador.");
    if (companies.length > 30 || companies.some((c) => c.length > 120)) throw new HttpError(400, "Lista de empresas muito grande.");
    out.companies = companies;
  }
  if (input.isActive !== undefined) {
    if (typeof input.isActive !== "boolean") throw new HttpError(400, "Status inválido.");
    out.isActive = input.isActive;
  }
  return out;
}

// ---------- acesso a dados ----------
function rest(env: Env, fetchImpl: typeof fetch) {
  const base = `${env.url}/rest/v1/users`;
  return {
    async byAuthId(authId: string) {
      const r = await call(fetchImpl, `${base}?select=${PROFILE_FIELDS}&authId=eq.${encodeURIComponent(authId)}`, { method: "GET", key: env.serviceKey });
      if (!r.ok) throw new HttpError(502, "Falha ao consultar perfis.");
      return (r.body as Profile[])[0] || null;
    },
    async byId(id: string) {
      const r = await call(fetchImpl, `${base}?select=${PROFILE_FIELDS}&id=eq.${encodeURIComponent(id)}`, { method: "GET", key: env.serviceKey });
      if (!r.ok) throw new HttpError(502, "Falha ao consultar perfis.");
      return (r.body as Profile[])[0] || null;
    },
    async usernameTaken(name: string, exceptId: string | null) {
      const filter = `username=eq.${encodeURIComponent(name)}&isActive=is.true${exceptId ? `&id=neq.${encodeURIComponent(exceptId)}` : ""}`;
      const r = await call(fetchImpl, `${base}?select=id&${filter}`, { method: "GET", key: env.serviceKey });
      if (!r.ok) throw new HttpError(502, "Falha ao consultar perfis.");
      return (r.body as unknown[]).length > 0;
    },
    async insert(profile: Profile) {
      const r = await call(fetchImpl, base, { method: "POST", key: env.serviceKey, headers: { Prefer: "return=representation" }, body: JSON.stringify(profile) });
      if (!r.ok) throw new HttpError(r.status === 409 ? 409 : 502, r.status === 409 ? "Este login já está em uso." : "Falha ao gravar o perfil.");
      return (r.body as Profile[])[0];
    },
    async patch(id: string, fields: Partial<Profile>) {
      const r = await call(fetchImpl, `${base}?id=eq.${encodeURIComponent(id)}`, { method: "PATCH", key: env.serviceKey, headers: { Prefer: "return=representation" }, body: JSON.stringify(fields) });
      if (!r.ok) throw new HttpError(r.status === 409 ? 409 : 502, r.status === 409 ? "Este login já está em uso." : "Falha ao atualizar o perfil.");
      return (r.body as Profile[])[0];
    },
  };
}

function authAdmin(env: Env, fetchImpl: typeof fetch) {
  const base = `${env.url}/auth/v1/admin/users`;
  const failure = (r: { status: number; body: unknown }) => {
    const code = (r.body as Json | null)?.error_code ?? (r.body as Json | null)?.code;
    if (r.status === 422 && String(code).includes("email_exists")) return new HttpError(409, "Este login já está em uso.");
    if (r.status === 422 && String(code).includes("weak_password")) return new HttpError(400, "Senha fraca: escolha uma senha mais forte.");
    return new HttpError(502, `Falha no serviço de autenticação (HTTP ${r.status}).`);
  };
  return {
    async create(email: string, pass: string, profileId: string, name: string) {
      const r = await call(fetchImpl, base, { method: "POST", key: env.serviceKey, body: JSON.stringify({
        email, password: pass, email_confirm: true,
        app_metadata: { must_change_password: true, profile_id: profileId }, user_metadata: { name },
      }) });
      if (!r.ok) throw failure(r);
      return (r.body as { id: string }).id;
    },
    async update(authId: string, attrs: Json) {
      const r = await call(fetchImpl, `${base}/${encodeURIComponent(authId)}`, { method: "PUT", key: env.serviceKey, body: JSON.stringify(attrs) });
      if (!r.ok) throw failure(r);
    },
    async remove(authId: string) {
      await call(fetchImpl, `${base}/${encodeURIComponent(authId)}`, { method: "DELETE", key: env.serviceKey }).catch(() => null);
    },
  };
}

async function requireAdmin(req: Request, env: Env, fetchImpl: typeof fetch) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) throw new HttpError(401, "Sessão ausente. Entre novamente.");
  const who = await call(fetchImpl, `${env.url}/auth/v1/user`, { method: "GET", key: env.serviceKey, bearer: token });
  if (who.status === 401 || who.status === 403) throw new HttpError(401, "Sessão expirada. Entre novamente.");
  if (!who.ok) throw new HttpError(502, "Falha ao validar a sessão.");
  const caller = await rest(env, fetchImpl).byAuthId((who.body as { id: string }).id);
  if (!caller || !caller.isActive || caller.role !== "admin") throw new HttpError(403, "Somente administradores gerenciam usuários.");
  return caller;
}

// ---------- ações ----------
async function createUser(input: Json, env: Env, fetchImpl: typeof fetch) {
  const login = username(input.username, true)!;
  const pass = password(input.password, true)!;
  const fields = parseProfileFields(input, true);
  const db = rest(env, fetchImpl);
  if (await db.usernameTaken(login, null)) throw new HttpError(409, "Este login já está em uso.");

  const id = crypto.randomUUID();
  const authId = await authAdmin(env, fetchImpl).create(`${login}@${env.emailDomain}`, pass, id, fields.name!);
  const now = isoNow();
  try {
    return await db.insert({
      id, username: login, role: "employee", isActive: true, authId,
      department: "", workSchedule: "", createdAt: now, updatedAt: now,
      ...(fields as Profile),
    });
  } catch (error) {
    await authAdmin(env, fetchImpl).remove(authId); // compensação: não deixa conta órfã
    throw error;
  }
}

async function updateUser(input: Json, caller: Profile, env: Env, fetchImpl: typeof fetch) {
  const id = str(input.id, "id", { required: true, max: 80 })!;
  const db = rest(env, fetchImpl);
  const auth = authAdmin(env, fetchImpl);
  const current = await db.byId(id);
  if (!current) throw new HttpError(404, "Usuário não encontrado.");

  const fields = parseProfileFields(input, false);
  const login = username(input.username, false);
  const pass = password(input.password, false);
  if (current.id === caller.id && fields.isActive === false) throw new HttpError(400, "Você não pode desativar o próprio acesso.");
  const loginChanged = login !== undefined && login !== current.username;
  const willBeActive = fields.isActive ?? current.isActive;
  if (loginChanged && willBeActive && await db.usernameTaken(login!, current.id)) throw new HttpError(409, "Este login já está em uso.");

  let authId = current.authId;
  let createdAuth = false;
  const email = `${login ?? current.username}@${env.emailDomain}`;
  if (!authId && willBeActive) {
    if (!pass) throw new HttpError(400, "Este usuário ainda não tem conta de acesso: defina uma senha para ativá-lo.");
    authId = await auth.create(email, pass, current.id, fields.name ?? current.name);
    createdAuth = true;
  } else if (authId) {
    const attrs: Json = {};
    if (loginChanged) { attrs.email = email; attrs.email_confirm = true; }
    if (pass) { attrs.password = pass; attrs.app_metadata = { must_change_password: true }; }
    if (fields.isActive !== undefined && fields.isActive !== current.isActive) attrs.ban_duration = fields.isActive ? "none" : BAN_FOREVER;
    if (Object.keys(attrs).length) await auth.update(authId, attrs);
  }

  try {
    return await db.patch(current.id, { ...fields, ...(loginChanged ? { username: login } : {}), authId, updatedAt: isoNow() });
  } catch (error) {
    if (createdAuth && authId) await auth.remove(authId);
    else if (authId && loginChanged) await auth.update(authId, { email: `${current.username}@${env.emailDomain}`, email_confirm: true }).catch(() => null);
    throw error;
  }
}

export async function handle(req: Request, env: Env, fetchImpl: typeof fetch = fetch): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const correlationId = req.headers.get("x-correlation-id") || crypto.randomUUID();
  const startedAt = Date.now();
  let action = "?";
  try {
    if (req.method !== "POST") throw new HttpError(405, "Método não permitido.");
    const caller = await requireAdmin(req, env, fetchImpl);
    let input: Json;
    try { input = await req.json(); } catch { throw new HttpError(400, "Corpo da requisição inválido."); }
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, "Corpo da requisição inválido.");
    action = String(input.action);
    const user = action === "create" ? await createUser(input, env, fetchImpl)
      : action === "update" ? await updateUser(input, caller, env, fetchImpl)
      : (() => { throw new HttpError(400, "Ação desconhecida."); })();
    log("info", "admin_users_ok", { correlationId, action, actor: caller.id, target: user.id, elapsedMs: Date.now() - startedAt });
    return reply(200, { ok: true, user });
  } catch (error) {
    const status = error instanceof HttpError ? error.status : (error as Error)?.name === "TimeoutError" ? 504 : 500;
    const message = error instanceof HttpError ? error.message
      : status === 504 ? "Tempo limite excedido ao falar com o banco. Tente novamente." : "Erro interno.";
    log(status >= 500 ? "error" : "warn", "admin_users_failed", { correlationId, action, status, message, detail: String((error as Error)?.message || error), elapsedMs: Date.now() - startedAt });
    return reply(status, { ok: false, error: message, correlationId });
  }
}

export function envFromDeno(get: (name: string) => string | undefined): Env {
  let serviceKey = get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!serviceKey) {
    try { serviceKey = JSON.parse(get("SUPABASE_SECRET_KEYS") || "{}").default || ""; } catch { serviceKey = ""; }
  }
  return { url: get("SUPABASE_URL") || "", serviceKey, emailDomain: get("AUTH_EMAIL_DOMAIN") || "ponto.inovasolucoes.app" };
}

// deno-lint-ignore no-explicit-any
const DenoRef = (globalThis as any).Deno;
if (DenoRef?.serve) {
  const env = envFromDeno((name) => DenoRef.env.get(name));
  DenoRef.serve((req: Request) => handle(req, env));
}
