// Testes da Edge Function admin-users com um Supabase falso em memória
// (Auth admin + PostgREST). Uso: node supabase/functions/admin-users/index.test.mjs
import assert from "node:assert/strict";
import { handle } from "./index.ts";

const ENV = { url: "https://fake.supabase.co", serviceKey: "service-key", emailDomain: "ponto.test" };

function makeBackend() {
  const authUsers = new Map(); // id -> { email, password, banned, app_metadata }
  const tokens = new Map();    // token -> authId
  const profiles = new Map();
  const calls = [];
  let failNextProfileInsert = false;
  let slowAuth = false;

  const json = (status, body) => new Response(body === undefined ? "" : JSON.stringify(body), { status });

  async function fetchImpl(url, init = {}) {
    const u = new URL(url);
    const method = init.method || "GET";
    calls.push(`${method} ${u.pathname}`);
    if (init.signal?.aborted) throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
    const body = init.body ? JSON.parse(init.body) : null;
    const bearer = (init.headers?.Authorization || "").replace("Bearer ", "");

    if (u.pathname === "/auth/v1/user") {
      const id = tokens.get(bearer);
      return id ? json(200, { id }) : json(401, { msg: "invalid" });
    }
    if (u.pathname.startsWith("/auth/v1/admin/users")) {
      assert.equal(bearer, ENV.serviceKey, "API admin exige a chave secreta");
      if (slowAuth) {
        await new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "TimeoutError" }))));
      }
      const id = u.pathname.split("/")[5];
      if (method === "POST") {
        if ([...authUsers.values()].some((a) => a.email === body.email)) return json(422, { error_code: "email_exists" });
        const newId = `auth-${authUsers.size + 1}`;
        authUsers.set(newId, { email: body.email, password: body.password, banned: false, app_metadata: body.app_metadata });
        return json(200, { id: newId });
      }
      if (method === "PUT") {
        const a = authUsers.get(id);
        if (!a) return json(404, {});
        if (body.email) a.email = body.email;
        if (body.password) a.password = body.password;
        if (body.ban_duration) a.banned = body.ban_duration !== "none";
        if (body.app_metadata) a.app_metadata = { ...a.app_metadata, ...body.app_metadata };
        return json(200, { id });
      }
      if (method === "DELETE") { authUsers.delete(id); return json(200, {}); }
    }
    if (u.pathname === "/rest/v1/users") {
      assert.equal(bearer, ENV.serviceKey);
      const q = u.searchParams;
      const eq = (k) => q.get(k)?.replace(/^eq\./, "");
      if (method === "GET") {
        let rows = [...profiles.values()];
        if (q.get("authId")) rows = rows.filter((p) => p.authId === eq("authId"));
        if (q.get("id")?.startsWith("eq.")) rows = rows.filter((p) => p.id === eq("id"));
        if (q.get("id")?.startsWith("neq.")) rows = rows.filter((p) => p.id !== q.get("id").slice(4));
        if (q.get("username")) rows = rows.filter((p) => p.username === eq("username"));
        if (q.get("isActive")) rows = rows.filter((p) => p.isActive === true);
        return json(200, rows);
      }
      if (method === "POST") {
        if (failNextProfileInsert) { failNextProfileInsert = false; return json(500, { message: "boom" }); }
        profiles.set(body.id, { ...body });
        return json(201, [profiles.get(body.id)]);
      }
      if (method === "PATCH") {
        const p = profiles.get(eq("id"));
        Object.assign(p, body);
        return json(200, [p]);
      }
    }
    return json(404, { message: `rota inesperada ${method} ${u.pathname}` });
  }

  return {
    fetchImpl, authUsers, tokens, profiles, calls,
    failInsertOnce() { failNextProfileInsert = true; },
    setSlowAuth(v) { slowAuth = v; },
    addProfile(p) { profiles.set(p.id, { isActive: true, authId: null, companies: [], ...p }); },
  };
}

const req = (body, token = "tok-admin", method = "POST") => new Request("https://fn/admin-users", {
  method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-correlation-id": "test-cid" },
  body: method === "POST" ? JSON.stringify(body) : undefined,
});

const valid = {
  action: "create", name: "Carla Nova", username: "carla", password: "senhaForte1",
  journeyType: "integral", department: "Tinturaria", workSchedule: "08:00-17:00",
  expectedHoursWeekly: [0, 8, 8, 8, 8, 8, 0], companies: ["Empresa A", " Empresa A ", "Empresa B"],
};

function setup() {
  const b = makeBackend();
  b.authUsers.set("auth-admin", { email: "admin@ponto.test", password: "x", banned: false });
  b.authUsers.set("auth-emp", { email: "ana@ponto.test", password: "x", banned: false });
  b.addProfile({ id: "adm", name: "Admin", username: "admin", role: "admin", authId: "auth-admin" });
  b.addProfile({ id: "ana", name: "Ana", username: "ana", role: "employee", authId: "auth-emp", companies: ["Empresa A"] });
  b.addProfile({ id: "legado", name: "Legado", username: "legado", role: "employee", isActive: false });
  b.tokens.set("tok-admin", "auth-admin");
  b.tokens.set("tok-emp", "auth-emp");
  return b;
}

const silence = console.log; console.log = () => {};
const results = [];
async function test(name, fn) {
  try { await fn(); results.push(`  ok  ${name}`); }
  catch (error) { results.push(`  FALHOU  ${name}\n        ${error.message}`); process.exitCode = 1; }
}

await test("preflight CORS responde sem autenticação", async () => {
  const r = await handle(req(null, "", "OPTIONS"), ENV, setup().fetchImpl);
  assert.equal(r.status, 200);
  assert.ok(r.headers.get("access-control-allow-headers").includes("authorization"));
});

await test("sem token: 401", async () => {
  const r = await handle(req(valid, ""), ENV, setup().fetchImpl);
  assert.equal(r.status, 401);
});

await test("token inválido: 401", async () => {
  const r = await handle(req(valid, "tok-falso"), ENV, setup().fetchImpl);
  assert.equal(r.status, 401);
});

await test("colaborador não gerencia usuários: 403", async () => {
  const b = setup();
  const r = await handle(req(valid, "tok-emp"), ENV, b.fetchImpl);
  assert.equal(r.status, 403);
  assert.equal(b.authUsers.size, 2);
});

await test("admin cria colaborador: conta Auth + perfil vinculado + troca de senha obrigatória", async () => {
  const b = setup();
  const r = await handle(req(valid), ENV, b.fetchImpl);
  const body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.user.username, "carla");
  assert.equal(body.user.role, "employee");
  assert.deepEqual(body.user.companies, ["Empresa A", "Empresa B"]);
  const auth = b.authUsers.get(body.user.authId);
  assert.equal(auth.email, "carla@ponto.test");
  assert.equal(auth.password, "senhaForte1");
  assert.equal(auth.app_metadata.must_change_password, true);
  assert.ok(!("password" in body.user), "perfil nunca carrega senha");
});

await test("campo extra role=admin no cadastro é ignorado (sem escalada)", async () => {
  const b = setup();
  const r = await handle(req({ ...valid, role: "admin" }), ENV, b.fetchImpl);
  assert.equal((await r.json()).user.role, "employee");
});

await test("login duplicado: 409 sem criar conta", async () => {
  const b = setup();
  const r = await handle(req({ ...valid, username: "ana" }), ENV, b.fetchImpl);
  assert.equal(r.status, 409);
  assert.equal(b.authUsers.size, 2);
});

await test("validações: senha curta, login inválido, carga horária e empresas", async () => {
  const b = setup();
  for (const [patch, text] of [
    [{ password: "123" }, "senha"], [{ username: "Ana Maria" }, "Login inválido"],
    [{ expectedHoursWeekly: [8, 8] }, "Carga diária"], [{ companies: [] }, "empresa"],
    [{ journeyType: "noturno" }, "jornada"], [{ name: "   " }, "nome"],
  ]) {
    const r = await handle(req({ ...valid, ...patch }), ENV, b.fetchImpl);
    const body = await r.json();
    assert.equal(r.status, 400, JSON.stringify(patch));
    assert.match(body.error, new RegExp(text, "i"));
  }
  assert.equal(b.authUsers.size, 2, "nenhuma conta criada em validação falha");
});

await test("falha ao gravar perfil desfaz a conta criada (sem órfãos)", async () => {
  const b = setup();
  b.failInsertOnce();
  const r = await handle(req(valid), ENV, b.fetchImpl);
  assert.equal(r.status, 502);
  assert.equal(b.authUsers.size, 2);
  assert.ok(b.calls.includes("DELETE /auth/v1/admin/users/auth-3"));
});

await test("admin troca login e senha: Auth e perfil atualizados", async () => {
  const b = setup();
  const r = await handle(req({ action: "update", id: "ana", username: "ana.paula", password: "novaSenha9", name: "Ana Paula" }), ENV, b.fetchImpl);
  assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
  const auth = b.authUsers.get("auth-emp");
  assert.equal(auth.email, "ana.paula@ponto.test");
  assert.equal(auth.password, "novaSenha9");
  assert.equal(auth.app_metadata.must_change_password, true);
  assert.equal(b.profiles.get("ana").username, "ana.paula");
  assert.equal(b.profiles.get("ana").name, "Ana Paula");
});

await test("desativar bloqueia a conta; reativar desbloqueia", async () => {
  const b = setup();
  await handle(req({ action: "update", id: "ana", isActive: false }), ENV, b.fetchImpl);
  assert.equal(b.authUsers.get("auth-emp").banned, true);
  assert.equal(b.profiles.get("ana").isActive, false);
  await handle(req({ action: "update", id: "ana", isActive: true }), ENV, b.fetchImpl);
  assert.equal(b.authUsers.get("auth-emp").banned, false);
});

await test("admin não desativa o próprio acesso", async () => {
  const r = await handle(req({ action: "update", id: "adm", isActive: false }), ENV, setup().fetchImpl);
  assert.equal(r.status, 400);
});

await test("reativar perfil legado sem conta exige senha e cria a conta", async () => {
  const b = setup();
  let r = await handle(req({ action: "update", id: "legado", isActive: true }), ENV, b.fetchImpl);
  assert.equal(r.status, 400);
  r = await handle(req({ action: "update", id: "legado", isActive: true, password: "senhaLegado1" }), ENV, b.fetchImpl);
  const body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.ok(body.user.authId);
  assert.equal(b.authUsers.get(body.user.authId).email, "legado@ponto.test");
});

await test("usuário inexistente: 404; ação desconhecida: 400; GET: 405", async () => {
  const b = setup();
  assert.equal((await handle(req({ action: "update", id: "nao-existe" }), ENV, b.fetchImpl)).status, 404);
  assert.equal((await handle(req({ action: "drop" }), ENV, b.fetchImpl)).status, 400);
  assert.equal((await handle(req(null, "tok-admin", "GET"), ENV, b.fetchImpl)).status, 405);
});

await test("timeout do Auth vira 504 com mensagem clara (sem travar)", async () => {
  const b = setup();
  b.setSlowAuth(true);
  const started = Date.now();
  const original = AbortSignal.timeout;
  AbortSignal.timeout = () => original.call(AbortSignal, 50);
  const keepAlive = setTimeout(() => {}, 5000); // o timer do AbortSignal.timeout não segura o processo no Node
  try {
    const r = await handle(req(valid), ENV, b.fetchImpl);
    const body = await r.json();
    assert.equal(r.status, 504, JSON.stringify(body));
    assert.equal(body.correlationId, "test-cid");
    assert.ok(Date.now() - started < 2000);
  } finally {
    clearTimeout(keepAlive);
    AbortSignal.timeout = original;
  }
});

console.log = silence;
console.log(results.join("\n"));
console.log(process.exitCode ? "\nEdge Function: há falhas." : "\nEdge Function admin-users: todos os testes passaram.");
