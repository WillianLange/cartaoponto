// --- CONFIGURAÇÕES SUPABASE ---
const SUPABASE_URL = "https://ahknfgfinwbwczkgjfjf.supabase.co";
// Chave publicável: identifica o projeto. Quem libera os dados é o login
// (Supabase Auth) somado às políticas de RLS do banco.
const SUPABASE_KEY = "sb_publishable_uR9PBom78o08tJwco0Hksg_ul9qqUuR";
// Domínio técnico das contas de acesso: o colaborador digita só o login.
const AUTH_EMAIL_DOMAIN = "ponto.inovasolucoes.app";
const ADMIN_USERS_FUNCTION = `${SUPABASE_URL}/functions/v1/admin-users`;

// --- RESILIÊNCIA DE REDE ---
// O banco remoto é tratado como instável: toda chamada tem timeout agressivo,
// retry com backoff exponencial (somente falhas transitórias) e as escritas
// passam por uma fila local (outbox) que garante que nenhuma batida se perca.
const API_TIMEOUT_MS = 10000;
const API_MAX_RETRIES = 3;
const API_BACKOFF_BASE_MS = 500;
const API_BACKOFF_MAX_MS = 8000;
const API_PAGE_SIZE = 1000; // Limite padrão de linhas por resposta do Supabase.
const API_WRITE_CHUNK = 500;
const OUTBOX_RETRY_MAX_MS = 5 * 60 * 1000;
const TOKEN_REFRESH_MARGIN_S = 90;

// Chaves locais. Cache e fila são separados por usuário: um navegador
// compartilhado nunca mistura dados nem envia batidas com a sessão de outro.
const AUTH_SESSION_KEY = "inova-ponto-auth-v3";
const CACHE_KEY_PREFIX = "inova-ponto-cache-v3:";
const OUTBOX_KEY_PREFIX = "inova-ponto-outbox-v3:";
// Chaves da v7 (o cache antigo guardava senhas em texto): migradas e apagadas.
const LEGACY_KEYS = { db: "inova-ponto-browser-db-v2", session: "inova-ponto-browser-session-v2", outbox: "inova-ponto-outbox-v1" };

const USER_COLUMNS = ["id", "name", "username", "role", "journeyType", "department", "workSchedule", "expectedHoursWeekly", "isActive", "createdAt", "updatedAt", "companies", "authId"];
const PUNCH_COLUMNS = ["id", "employeeId", "punchType", "timestamp", "source", "notes", "createdAt", "company", "pairId", "revertedAt", "revertedBy", "revertReason"];
const SCHEDULE_COLUMNS = ["id", "employeeId", "validFrom", "expectedHoursWeekly", "workSchedule", "reason", "createdAt", "createdBy"];
const CLOSING_COLUMNS = ["id", "period", "mode", "closedAt", "closedBy", "reopenedAt", "reopenedBy", "reopenReason"];
const SNAPSHOT_COLUMNS = ["closingId", "employeeId", "report", "createdAt"];
const LEAVE_COLUMNS = ["id", "startDate", "endDate", "description", "createdAt", "createdBy", "revokedAt", "revokedBy", "revokeReason"];
// Versão inicial de jornada criada na migração: vale "desde sempre".
const SCHEDULE_ORIGIN = "2000-01-01";
const SNAPSHOT_VERSION = 1;

class ApiError extends Error {
  constructor(message, status, retryable, code = "") {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.retryable = retryable;
    this.code = code;
  }
}

function logEvent(level, event, data = {}) {
  const entry = { ts: new Date().toISOString(), level, event, ...data };
  const sink = level === "error" ? console.error : level === "warn" ? console.warn : console.info;
  sink("[cartao-ponto]", JSON.stringify(entry));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoffDelay(attempt) {
  const exp = Math.min(API_BACKOFF_MAX_MS, API_BACKOFF_BASE_MS * 2 ** attempt);
  return Math.round(exp / 2 + Math.random() * (exp / 2)); // jitter
}

function readJson(key, fallback = null) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (error) {
    logEvent("error", "local_storage_corrupted", { key, message: error.message });
    return fallback;
  }
}

// Extrai a mensagem legível de respostas do PostgREST / Auth / Edge Function.
function describeHttpError(status, body) {
  const data = body && typeof body === "object" ? body : {};
  const text = data.error || data.message || data.msg || data.error_description || (typeof body === "string" ? body : "");
  return { message: String(text || `HTTP ${status}`).slice(0, 240), code: String(data.error_code || data.code || "") };
}

async function fetchWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    throw new ApiError(error && error.name === "AbortError" ? `Tempo limite de ${timeoutMs / 1000}s excedido` : String((error && error.message) || error), 0, true);
  } finally {
    clearTimeout(timer);
  }
}

async function parseBody(response) {
  const text = await response.text().catch(() => "");
  try { return text ? JSON.parse(text) : null; } catch (error) { return text; }
}

// --- AUTENTICAÇÃO (Supabase Auth via REST, sem dependências) ---
const authState = { session: null, refreshing: null };

function loadAuthSession() {
  authState.session = readJson(AUTH_SESSION_KEY);
  return authState.session;
}

function saveAuthSession(payload) {
  const expiresAt = Number(payload.expires_at) || Math.floor(Date.now() / 1000) + Number(payload.expires_in || 3600);
  authState.session = {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    expiresAt,
    user: payload.user || (authState.session && authState.session.user) || null,
  };
  localStorage.setItem(AUTH_SESSION_KEY, JSON.stringify(authState.session));
  return authState.session;
}

function clearAuthSession() {
  authState.session = null;
  localStorage.removeItem(AUTH_SESSION_KEY);
}

function loginToEmail(login) {
  return `${normalizeUsername(login)}@${AUTH_EMAIL_DOMAIN}`;
}

async function authCall(path, { method = "POST", body, bearer, retries = 1 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetchWithTimeout(`${SUPABASE_URL}/auth/v1/${path}`, {
        method,
        headers: { apikey: SUPABASE_KEY, "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      }, API_TIMEOUT_MS);
      const data = await parseBody(response);
      if (response.ok) return data;
      const { message, code } = describeHttpError(response.status, data);
      throw new ApiError(message, response.status, response.status >= 500 || response.status === 429, code);
    } catch (error) {
      if (!error.retryable || attempt >= retries) throw error;
      await sleep(backoffDelay(attempt));
    }
  }
}

function authErrorMessage(error) {
  const text = `${error.code} ${error.message}`.toLowerCase();
  if (error.status === 0) return "Sem conexão com o servidor de acesso. Verifique a internet e tente de novo.";
  if (text.includes("banned")) return "Acesso desativado. Procure o administrador do ponto.";
  if (text.includes("invalid") && (text.includes("credential") || text.includes("grant"))) return "Login ou senha inválidos.";
  if (text.includes("same_password") || text.includes("different from the old")) return "A nova senha precisa ser diferente da atual.";
  if (text.includes("weak") || text.includes("password should")) return "Senha fraca: use pelo menos 8 caracteres, misturando letras e números.";
  if (error.status === 429) return "Muitas tentativas seguidas. Aguarde alguns minutos.";
  return `Falha no acesso: ${error.message}`;
}

async function signIn(login, password) {
  const data = await authCall("token?grant_type=password", { body: { email: loginToEmail(login), password } });
  return saveAuthSession(data);
}

// Uma única renovação por vez, mesmo com várias chamadas simultâneas.
async function refreshSession() {
  if (authState.refreshing) return authState.refreshing;
  const current = authState.session;
  if (!current || !current.refreshToken) throw new ApiError("Sessão ausente.", 401, false, "no_session");
  authState.refreshing = (async () => {
    try {
      return saveAuthSession(await authCall("token?grant_type=refresh_token", { body: { refresh_token: current.refreshToken }, retries: 2 }));
    } catch (error) {
      if (error.status >= 400 && error.status < 500) {
        clearAuthSession();
        throw new ApiError("Sessão expirada. Entre novamente.", 401, false, "session_expired");
      }
      throw error; // rede: mantém a sessão para tentar depois
    } finally {
      authState.refreshing = null;
    }
  })();
  return authState.refreshing;
}

async function getAccessToken() {
  const session = authState.session;
  if (!session) throw new ApiError("Sessão ausente.", 401, false, "no_session");
  if (session.expiresAt - TOKEN_REFRESH_MARGIN_S <= Date.now() / 1000) {
    return (await refreshSession()).accessToken;
  }
  return session.accessToken;
}

async function signOutRemote() {
  const session = authState.session;
  if (!session) return;
  try {
    await authCall("logout", { bearer: session.accessToken, retries: 0 });
  } catch (error) {
    logEvent("warn", "logout_remote_failed", { message: error.message });
  }
}

function mustChangePassword(user) {
  return Boolean(user && user.app_metadata && user.app_metadata.must_change_password
    && !(user.user_metadata && user.user_metadata.password_changed_at));
}

async function changeOwnPassword(currentPassword, newPassword) {
  const login = state.me.username;
  await signIn(login, currentPassword); // confirma a senha atual e renova a sessão
  const user = await authCall("user", {
    method: "PUT",
    bearer: await getAccessToken(),
    body: { password: newPassword, data: { password_changed_at: new Date().toISOString() } },
    retries: 0,
  });
  authState.session.user = user;
  localStorage.setItem(AUTH_SESSION_KEY, JSON.stringify(authState.session));
  return user;
}

// --- API REST (PostgREST) autenticada ---
async function apiRequest(path, { method = "GET", headers = {}, body, timeoutMs = API_TIMEOUT_MS, retries = API_MAX_RETRIES, correlationId = makeId() } = {}) {
  let refreshedAfter401 = false;
  for (let attempt = 0; ; attempt++) {
    const startedAt = Date.now();
    try {
      const token = await getAccessToken();
      const response = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${path}`, {
        method,
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...headers },
        body,
      }, timeoutMs);
      if (response.ok) return response;
      const { message, code } = describeHttpError(response.status, await parseBody(response));
      if (response.status === 401 && !refreshedAfter401) {
        refreshedAfter401 = true; // token revogado ou expirado: renova uma vez e repete
        await refreshSession();
        attempt -= 1;
        continue;
      }
      throw new ApiError(message, response.status, response.status >= 500 || response.status === 429, code);
    } catch (error) {
      const apiError = error instanceof ApiError ? error : new ApiError(String((error && error.message) || error), 0, true);
      logEvent("warn", "api_request_failed", {
        correlationId, method, path: path.split("?")[0], attempt, status: apiError.status, elapsedMs: Date.now() - startedAt, message: apiError.message,
      });
      if (apiError.code === "session_expired") onSessionExpired();
      if (!apiError.retryable || attempt >= retries) throw apiError;
      await sleep(backoffDelay(attempt));
    }
  }
}

// Leitura paginada: o Supabase corta respostas em 1.000 linhas sem avisar.
// A ordenação estável (timestamp + id) garante páginas sem buracos nem repetição.
// O laço só termina com uma página vazia, o que também cobre servidores
// configurados com limite menor que API_PAGE_SIZE.
async function apiFetchAll(table, { order = "id.asc", filter = "", select = "*", pageSize = API_PAGE_SIZE, correlationId = makeId() } = {}) {
  const rows = [];
  for (let offset = 0; ; ) {
    const query = `${table}?select=${select}${filter ? `&${filter}` : ""}&order=${order}&limit=${pageSize}&offset=${offset}`;
    const page = await (await apiRequest(query, { correlationId })).json();
    if (!Array.isArray(page) || page.length === 0) break;
    rows.push(...page);
    offset += page.length;
  }
  return rows;
}

function pickColumns(record, columns) {
  return Object.fromEntries(columns.map((column) => [column, record[column] === undefined ? null : record[column]]));
}

// Inserção idempotente: reenviar um id já gravado não faz nada (ON CONFLICT DO NOTHING).
// Exige apenas permissão de INSERT, que é o que o colaborador tem.
async function apiInsertPunches(records, options = {}) {
  for (let index = 0; index < records.length; index += API_WRITE_CHUNK) {
    const chunk = records.slice(index, index + API_WRITE_CHUNK).map((record) => pickColumns(record, PUNCH_COLUMNS));
    await apiRequest("punches", {
      method: "POST",
      headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
      body: JSON.stringify(chunk),
      ...options,
    });
  }
}

// Reversão: o servidor define autor e horário; só reverte o que ainda está ativo.
async function apiRevertPunch(id, reason, options = {}) {
  const response = await apiRequest(`punches?id=eq.${encodeURIComponent(id)}&revertedAt=is.null&select=id,revertedAt,revertedBy`, {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({ revertedAt: nowIso(), revertReason: reason }),
    ...options,
  });
  const rows = await response.json();
  return Array.isArray(rows) ? rows[0] || null : null;
}

// Funções do banco (fechamento de período). Sem retry automático: uma repetição
// após timeout poderia esbarrar no próprio fechamento já gravado.
async function apiRpc(name, args, options = {}) {
  const response = await apiRequest(`rpc/${name}`, { method: "POST", body: JSON.stringify(args), retries: 0, timeoutMs: 15000, ...options });
  return response.json();
}

// Nova versão de jornada (somente admin; o servidor define autor e horário).
async function apiInsertSchedule(record) {
  const response = await apiRequest("work_schedules", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify([pickColumns(record, ["employeeId", "validFrom", "expectedHoursWeekly", "workSchedule", "reason"])]),
    retries: 0,
  });
  const rows = await response.json();
  return Array.isArray(rows) ? rows[0] : rows;
}

async function apiInsertLeave(record) {
  const response = await apiRequest("collective_leaves", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify([pickColumns(record, ["startDate", "endDate", "description"])]),
    retries: 0,
  });
  const rows = await response.json();
  return Array.isArray(rows) ? rows[0] : rows;
}

async function apiRevokeLeave(id, reason) {
  const response = await apiRequest(`collective_leaves?id=eq.${encodeURIComponent(id)}&revokedAt=is.null&select=${LEAVE_COLUMNS.join(",")}`, {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({ revokedAt: nowIso(), revokeReason: reason }),
    retries: 0,
  });
  const rows = await response.json();
  return Array.isArray(rows) ? rows[0] || null : null;
}

// Chamada à Edge Function de gestão de usuários (somente administrador, online).
async function callAdminUsers(payload, { retries = 0 } = {}) {
  const correlationId = makeId();
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetchWithTimeout(ADMIN_USERS_FUNCTION, {
        method: "POST",
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${await getAccessToken()}`, "Content-Type": "application/json", "X-Correlation-Id": correlationId },
        body: JSON.stringify(payload),
      }, 15000);
      const data = await parseBody(response);
      if (response.ok && data && data.ok) return data.user;
      const { message, code } = describeHttpError(response.status, data);
      throw new ApiError(message, response.status, response.status >= 502, code);
    } catch (error) {
      logEvent("warn", "admin_users_failed", { correlationId, action: payload.action, attempt, status: error.status, message: error.message });
      if (error.code === "session_expired") onSessionExpired();
      if (!error.retryable || attempt >= retries) {
        if (error.status === 0) throw new Error("Sem conexão: o cadastro de usuários exige internet. Nada foi alterado.");
        throw error;
      }
      await sleep(backoffDelay(attempt));
    }
  }
}

// --- OUTBOX (fila local de escritas pendentes, por usuário) ---
// inserts: batidas novas (idempotentes por id). reverts: reversões pendentes.
// rejected: o servidor recusou de forma definitiva; fica visível para o admin.
const outbox = {
  ownerId: null,
  pending: { inserts: {}, reverts: {} },
  rejected: [],
  flushing: null,
  retryTimer: null,
  retryAttempt: 0,
  lastError: "",
};

function outboxKey(profileId) {
  return `${OUTBOX_KEY_PREFIX}${profileId}`;
}

function loadOutbox(profileId) {
  const parsed = readJson(outboxKey(profileId), {});
  outbox.ownerId = profileId;
  outbox.pending = { inserts: parsed.inserts || {}, reverts: parsed.reverts || {} };
  outbox.rejected = Array.isArray(parsed.rejected) ? parsed.rejected : [];
  outbox.retryAttempt = 0;
  outbox.lastError = "";
}

function resetOutbox() {
  if (outbox.retryTimer) clearTimeout(outbox.retryTimer);
  outbox.ownerId = null;
  outbox.pending = { inserts: {}, reverts: {} };
  outbox.rejected = [];
  outbox.retryTimer = null;
  outbox.retryAttempt = 0;
  outbox.lastError = "";
}

function saveOutbox() {
  if (!outbox.ownerId) return;
  const key = outboxKey(outbox.ownerId);
  if (!pendingCount() && !outbox.rejected.length) {
    localStorage.removeItem(key);
    return;
  }
  localStorage.setItem(key, JSON.stringify({ ...outbox.pending, rejected: outbox.rejected.slice(-50) }));
}

function pendingCount() {
  return Object.keys(outbox.pending.inserts).length + Object.keys(outbox.pending.reverts).length;
}

function enqueueInserts(records) {
  records.forEach((record) => {
    outbox.pending.inserts[record.id] = JSON.parse(JSON.stringify(record));
  });
  saveOutbox();
}

function enqueueRevert(record) {
  // Ainda não enviada: a reversão viaja junto com a própria inserção (admin).
  if (outbox.pending.inserts[record.id]) {
    outbox.pending.inserts[record.id] = JSON.parse(JSON.stringify(record));
  } else {
    outbox.pending.reverts[record.id] = { id: record.id, revertReason: record.revertReason, queuedAt: nowIso() };
  }
  saveOutbox();
}

function quarantine(kind, record, error) {
  outbox.rejected.push({ kind, id: record.id, record, message: error.message, status: error.status, at: nowIso() });
  logEvent("error", "outbox_record_rejected", { kind, id: record.id, status: error.status, message: error.message });
  toast(`O servidor recusou um registro: ${error.message}`);
}

// Persiste localmente, enfileira e tenta sincronizar. Retorna true se a nuvem confirmou.
async function persistPunches(records) {
  if (!records.length) return true;
  enqueueInserts(records);
  persistDatabase();
  return flushOutbox();
}

async function persistRevert(records) {
  records.forEach(enqueueRevert);
  persistDatabase();
  return flushOutbox();
}

async function flushInserts(correlationId) {
  const snapshot = Object.values(outbox.pending.inserts);
  if (!snapshot.length) return;
  const settle = (records) => {
    records.forEach((record) => {
      const current = outbox.pending.inserts[record.id];
      if (current && JSON.stringify(current) === JSON.stringify(record)) delete outbox.pending.inserts[record.id];
    });
    saveOutbox();
  };
  try {
    await apiInsertPunches(snapshot, { correlationId });
    settle(snapshot);
  } catch (error) {
    if (error.retryable !== false || error.code === "session_expired") throw error;
    // Recusa definitiva num lote: isola registro a registro para não travar a fila.
    for (const record of snapshot) {
      try {
        await apiInsertPunches([record], { correlationId, retries: 1 });
      } catch (single) {
        if (single.retryable !== false || single.code === "session_expired") throw single;
        quarantine("insert", record, single);
      }
      settle([record]);
    }
  }
}

async function flushReverts(correlationId) {
  for (const item of Object.values(outbox.pending.reverts)) {
    try {
      const row = await apiRevertPunch(item.id, item.revertReason, { correlationId });
      if (row) applyServerRevert(row);
      else logEvent("warn", "revert_noop", { correlationId, id: item.id }); // já revertida em outro dispositivo
    } catch (error) {
      if (error.retryable !== false || error.code === "session_expired") throw error;
      quarantine("revert", item, error);
    }
    delete outbox.pending.reverts[item.id];
    saveOutbox();
  }
}

function applyServerRevert(row) {
  const punch = state.db.punches.find((item) => item.id === row.id);
  if (!punch) return;
  punch.revertedAt = row.revertedAt;
  punch.revertedBy = row.revertedBy;
}

async function flushOutbox() {
  if (!outbox.ownerId || !authState.session) return pendingCount() === 0;
  if (outbox.flushing) return outbox.flushing;
  outbox.flushing = (async () => {
    const correlationId = makeId();
    try {
      await flushInserts(correlationId);
      await flushReverts(correlationId);
      outbox.retryAttempt = 0;
      outbox.lastError = "";
      state.cloudStatus = "online";
      persistDatabase();
      return pendingCount() === 0;
    } catch (error) {
      outbox.lastError = error.message;
      logEvent("error", "outbox_flush_failed", { correlationId, pending: pendingCount(), message: error.message });
      if (error.status === 0 || error.retryable) state.cloudStatus = "offline";
      if (error.code !== "session_expired") scheduleOutboxRetry();
      return false;
    } finally {
      outbox.flushing = null;
      renderStorageBadge();
    }
  })();
  return outbox.flushing;
}

function scheduleOutboxRetry() {
  if (outbox.retryTimer || !pendingCount()) return;
  const delay = Math.min(OUTBOX_RETRY_MAX_MS, backoffDelay(outbox.retryAttempt) * 4);
  outbox.retryAttempt += 1;
  outbox.retryTimer = setTimeout(() => {
    outbox.retryTimer = null;
    flushOutbox();
  }, delay);
}

// Registros pendentes prevalecem sobre a cópia da nuvem (são mais recentes).
function mergePendingInto(database) {
  const pending = Object.values(outbox.pending.inserts).map(normalizePunch).filter(Boolean);
  const byId = new Map(database.punches.map((record) => [record.id, record]));
  pending.forEach((record) => byId.set(record.id, record));
  Object.values(outbox.pending.reverts).forEach((item) => {
    const punch = byId.get(item.id);
    if (punch && !punch.revertedAt) byId.set(item.id, { ...punch, revertedAt: item.queuedAt, revertedBy: outbox.ownerId, revertReason: item.revertReason });
  });
  database.punches = Array.from(byId.values());
  return database;
}

// Batidas feitas na v7 sem conexão continuam valendo: entram na fila do dono.
function adoptLegacyOutbox(profile) {
  const legacy = readJson(LEGACY_KEYS.outbox);
  if (!legacy) return;
  const remaining = {};
  const adopted = [];
  Object.values(legacy.punches || {}).map(normalizePunch).filter(Boolean).forEach((punch) => {
    if (profile.role === "admin" || punch.employeeId === profile.id) adopted.push(punch);
    else remaining[punch.id] = punch; // de outro colaborador neste navegador: aguarda o dono entrar
  });
  if (adopted.length) {
    enqueueInserts(adopted);
    logEvent("info", "legacy_outbox_adopted", { count: adopted.length, profileId: profile.id });
  }
  if (Object.keys(remaining).length) localStorage.setItem(LEGACY_KEYS.outbox, JSON.stringify({ punches: remaining }));
  else localStorage.removeItem(LEGACY_KEYS.outbox);
}

function purgeLegacyStorage() {
  // O cache da v7 continha senhas em texto puro: removido na primeira abertura da v8.
  localStorage.removeItem(LEGACY_KEYS.db);
  localStorage.removeItem(LEGACY_KEYS.session);
}

// Atualiza o estado local com as batidas do dia direto da nuvem, reduzindo
// duplicidades entre dispositivos. Falha de rede não bloqueia a operação.
async function refreshDayFromCloud(employeeId, dateKey) {
  if (state.cloudStatus === "offline") return false;
  try {
    const start = parseDateKey(dateKey);
    start.setHours(0, 0, 0, 0);
    const end = addDays(start, 1);
    end.setHours(0, 0, 0, 0);
    const filter = `employeeId=eq.${encodeURIComponent(employeeId)}&timestamp=gte.${encodeURIComponent(start.toISOString())}&timestamp=lt.${encodeURIComponent(end.toISOString())}`;
    const response = await apiRequest(`punches?select=${PUNCH_COLUMNS.join(",")}&${filter}`, { timeoutMs: 5000, retries: 1 });
    const rows = await response.json();
    const byId = new Map(state.db.punches.map((punch) => [punch.id, punch]));
    rows.map(normalizePunch).filter(Boolean).forEach((punch) => {
      if (!outbox.pending.inserts[punch.id] && !outbox.pending.reverts[punch.id]) byId.set(punch.id, punch);
    });
    state.db.punches = Array.from(byId.values());
    return true;
  } catch (error) {
    logEvent("warn", "day_refresh_failed", { employeeId, dateKey, message: error.message });
    return false;
  }
}
// ------------------------------

const PUNCH_TYPES = [
  { value: "clock_in", label: "Entrada" },
  { value: "lunch_out", label: "Saída almoço" },
  { value: "lunch_in", label: "Retorno almoço" },
  { value: "clock_out", label: "Saída" },
];

// Períodos de hora extra lançados pelo administrador: um par início/fim
// ligado por pairId. Não participam da sequência regular de batidas.
const EXTRA_PUNCH_TYPES = [
  { value: "extra_in", label: "Início hora extra" },
  { value: "extra_out", label: "Fim hora extra" },
];

const PUNCH_LABELS = Object.fromEntries([...PUNCH_TYPES, ...EXTRA_PUNCH_TYPES].map((item) => [item.value, item.label]));
const REGULAR_PUNCH_VALUES = new Set(PUNCH_TYPES.map((item) => item.value));

function isRegularPunch(punch) {
  return REGULAR_PUNCH_VALUES.has(punch.punchType);
}

function isExtraPunch(punch) {
  return punch.punchType === "extra_in" || punch.punchType === "extra_out";
}

function isActivePunch(punch) {
  return !punch.revertedAt;
}

function activePunches() {
  return state.db.punches.filter(isActivePunch);
}

// Próxima batida regular esperada, ignorando extras lançadas pelo admin.
function getNextExpectedPunch(employee, dayPunches) {
  const regular = dayPunches.filter(isRegularPunch);
  return getExpectedPunches(employee.journeyType)[regular.length] || null;
}

const JOURNEY_TYPES = {
  integral: { label: "Integral" }, 
  "meio-periodo": { label: "Meio Período" }, 
};

function getExpectedPunches(journeyType) {
  if (journeyType === "meio-periodo") {
    return [
      { value: "clock_in", label: "Entrada" },
      { value: "clock_out", label: "Saída" },
    ];
  }
  return PUNCH_TYPES;
}

// --- JORNADA COM VIGÊNCIA ---
// Cada alteração de carga horária é uma versão com data de início. O dia é
// apurado com a versão vigente naquela data, então mudar a jornada hoje não
// altera o previsto de meses anteriores.
function defaultWeeklyHours(employee) {
  if (Array.isArray(employee.expectedHoursWeekly) && employee.expectedHoursWeekly.length === 7) return employee.expectedHoursWeekly;
  const daily = employee.expectedHours || (employee.journeyType === "meio-periodo" ? 4 : 8);
  return [0, daily, daily, daily, daily, daily, 0];
}

function schedulesOf(employeeId) {
  return (state.db.schedules || [])
    .filter((item) => item.employeeId === employeeId)
    .sort((a, b) => a.validFrom.localeCompare(b.validFrom) || a.createdAt.localeCompare(b.createdAt));
}

// Versão vigente na data (na mesma data, a mais recente prevalece). Sem histórico,
// usa o cadastro (perfis criados antes da v8.2 ou cópia local antiga).
function scheduleFor(employee, dateKey) {
  const versions = schedulesOf(employee.id);
  let current = null;
  for (const version of versions) {
    if (version.validFrom <= dateKey) current = version;
    else break;
  }
  if (current) return current;
  return { employeeId: employee.id, validFrom: SCHEDULE_ORIGIN, expectedHoursWeekly: defaultWeeklyHours(employee), workSchedule: employee.workSchedule || "", reason: "", createdAt: "", createdBy: null, legacy: true };
}

function latestSchedule(employee) {
  const versions = schedulesOf(employee.id);
  return versions.length ? versions[versions.length - 1] : scheduleFor(employee, SCHEDULE_ORIGIN);
}

function describeCurrentSchedule(employee) {
  const today = todayKey();
  const current = scheduleFor(employee, today);
  const next = schedulesOf(employee.id).find((version) => version.validFrom > today);
  const total = `${formatMinutesClock(weeklyMinutes(current.expectedHoursWeekly))} semanais`;
  const base = current.workSchedule ? `${current.workSchedule} (${total})` : total;
  return next ? `${base}. Nova jornada a partir de ${formatDate(next.validFrom)}` : base;
}

function weeklyMinutes(hours) {
  return Math.round(hours.reduce((total, value) => total + (Number(value) || 0), 0) * 60);
}

function sameWeeklyHours(a, b) {
  return a.length === b.length && a.every((value, index) => Math.abs(Number(value) - Number(b[index])) < 0.001);
}

// --- FÉRIAS COLETIVAS ---
// Períodos lançados pelo admin para toda a equipe: carga prevista zero.
function leaveFor(dateKey) {
  return (state.db.leaves || []).find((item) => !item.revokedAt && item.startDate <= dateKey && item.endDate >= dateKey) || null;
}

function dayTypeLabel(day, workLabel = "Dia de trabalho") {
  return day.holidayName || day.leaveName || (day.isWorkDay ? workLabel : "Folga");
}

// --- FECHAMENTO DE PERÍODO ---
// Mês fechado: o banco recusa batidas, reversões e novas vigências nele, e o
// espelho é exibido a partir do retrato gravado no fechamento.
function monthKeyOf(dateKey) {
  return `${String(dateKey).slice(0, 7)}-01`;
}

function monthLabelShort(periodKey) {
  return `${periodKey.slice(5, 7)}/${periodKey.slice(0, 4)}`;
}

function activeClosingFor(dateKey) {
  const period = monthKeyOf(dateKey);
  return (state.db.closings || []).find((item) => item.period === period && !item.reopenedAt) || null;
}

function isDateClosed(dateKey) {
  return Boolean(activeClosingFor(dateKey));
}

function assertDateOpen(dateKey) {
  if (isDateClosed(dateKey)) {
    throw new Error(`O período ${monthLabelShort(monthKeyOf(dateKey))} está fechado. Para alterar, reabra o fechamento em Relatórios.`);
  }
}

function lastClosedDay() {
  const periods = (state.db.closings || []).filter((item) => !item.reopenedAt).map((item) => item.period).sort();
  if (!periods.length) return null;
  const last = parseDateKey(periods[periods.length - 1]);
  return toDateKeyLocal(new Date(last.getFullYear(), last.getMonth() + 1, 0, 12));
}

function snapshotFor(employeeId, closing) {
  if (!closing) return null;
  const found = (state.db.snapshots || []).find((item) => item.closingId === closing.id && item.employeeId === employeeId);
  return found && found.report && Array.isArray(found.report.days) ? found.report : null;
}

function monthRangeOf(periodKey) {
  const start = parseDateKey(periodKey);
  return { start: periodKey, end: toDateKeyLocal(new Date(start.getFullYear(), start.getMonth() + 1, 0, 12)) };
}

// Retrato do mês, calculado sempre dos registros (nunca de outro retrato).
function buildPeriodSnapshot(employee, periodKey) {
  const { start, end } = monthRangeOf(periodKey);
  const grouped = groupPunchesByDay(getPunchesForRange(employee.id, start, end));
  return {
    version: SNAPSHOT_VERSION,
    period: periodKey,
    employeeId: employee.id,
    generatedAt: nowIso(),
    days: enumerateDates(start, end).map((dateKey) => summarizeDay(employee, dateKey, grouped.get(dateKey) || [])),
  };
}

// Quem entra no retrato: colaboradores ativos e quem tem batida no mês.
function employeesForPeriod(periodKey) {
  const { start, end } = monthRangeOf(periodKey);
  const withPunches = new Set(activePunches()
    .filter((punch) => { const day = toDateKeyLocal(new Date(punch.timestamp)); return day >= start && day <= end; })
    .map((punch) => punch.employeeId));
  return state.db.users.filter((user) => user.role === "employee" && (user.isActive || withPunches.has(user.id)));
}

function describeClosing(closing) {
  const when = closing.closedAt ? formatDateTime(closing.closedAt) : "-";
  return closing.mode === "auto"
    ? `Fechado automaticamente em ${when}`
    : `Fechado em ${when} por ${describeUser(closing.closedBy)}`;
}

// Texto de situação para relatórios que incluem meses fechados.
function describeReportClosure(startDate, endDate) {
  const notes = [];
  for (let period = monthKeyOf(startDate); period <= monthKeyOf(endDate); ) {
    const closing = activeClosingFor(period);
    if (closing) notes.push(`${monthLabelShort(period)}: ${describeClosing(closing)}`);
    const date = parseDateKey(period);
    period = toDateKeyLocal(new Date(date.getFullYear(), date.getMonth() + 1, 1, 12));
  }
  return notes.join(" | ");
}

// --- PARÂMETROS DE APURAÇÃO CLT (exclusivamente tempo, sem valores financeiros) ---
// Art. 58, §1º da CLT: variações de horário no registro de ponto não excedentes
// de 5 minutos por marcação, observado o limite máximo de 10 minutos diários,
// não são descontadas nem computadas como jornada extraordinária.
// Súmula 366 do TST: ultrapassado o limite diário de 10 minutos, computa-se a
// TOTALIDADE da variação (e não apenas o excedente).
// Observação técnica: como o sistema armazena a carga diária prevista (e não o
// horário previsto de cada marcação), a tolerância é aplicada sobre o saldo
// diário (trabalhado - previsto), respeitando o teto legal de 10 minutos/dia.
const CLT_TOLERANCE_PER_PUNCH_MINUTES = 5;
const CLT_TOLERANCE_DAILY_MINUTES = 10;

const WEEKDAY_NAMES = ["Domingo", "Segunda-feira", "Terça-feira", "Quarta-feira", "Quinta-feira", "Sexta-feira", "Sábado"];

const MOTIVATIONAL_MESSAGES = [
  { text: "Excelência operacional começa quando disciplina e clareza caminham juntas.", author: "Visão institucional" },
  { text: "Processos elegantes reduzem ruído e ampliam confiança.", author: "Diretriz executiva" },
  { text: "Consistência diária é a forma mais silenciosa de liderança.", author: "Cultura de gestão" },
  { text: "Ambientes bem organizados favorecem decisões mais seguras.", author: "Mensagem do dia" },
  { text: "Sofisticação também está na simplicidade de uma rotina bem conduzida.", author: "Presença corporativa" },
  { text: "Resultados sustentáveis nascem de operações estáveis.", author: "Ritmo executivo" },
  { text: "Clareza no acompanhamento fortalece a confiança em toda a operação.", author: "Leitura estratégica" },
  { text: "Quando o padrão visual transmite ordem, a rotina acompanha.", author: "Painel institucional" },
];

const state = {
  db: createEmptyDatabase(),
  me: null,
  activeSection: "dashboardSection",
  selectedPunchDay: todayKey(),
  adjustmentFilters: null,
  reportFilters: null,
  report: null,
  cloudStatus: "unknown", // online | offline | unknown
  mustChangePassword: false,
};

const dom = {
  portalEntry: document.getElementById("portalEntry"),
  loginScreen: document.getElementById("loginScreen"),
  appScreen: document.getElementById("appScreen"),
  loginForm: document.getElementById("loginForm"),
  logoutButton: document.getElementById("logoutButton"),
  sessionRole: document.getElementById("sessionRole"),
  sessionName: document.getElementById("sessionName"),
  clockBadge: document.getElementById("clockBadge"),
  authClock: document.getElementById("authClock"),
  authDate: document.getElementById("authDate"),
  storageBadge: document.getElementById("storageBadge"),
  navButtons: Array.from(document.querySelectorAll("[data-section]")),
  sections: Array.from(document.querySelectorAll(".section-block")),
  dashboardMetrics: document.getElementById("dashboardMetrics"),
  todayHighlight: document.getElementById("todayHighlight"),
  holidayGrid: document.getElementById("holidayGrid"),
  activityList: document.getElementById("activityList"),
  backupExportButton: document.getElementById("backupExportButton"),
  backupImportInput: document.getElementById("backupImportInput"),
  motivationMessage: document.getElementById("motivationMessage"),
  motivationAuthor: document.getElementById("motivationAuthor"),
  employeeForm: document.getElementById("employeeForm"),
  employeeList: document.getElementById("employeeList"),
  cancelEditButton: document.getElementById("cancelEditButton"),
  manualPunchForm: document.getElementById("manualPunchForm"),
  manualEmployee: document.getElementById("manualEmployee"),
  manualPunchType: document.getElementById("manualPunchType"),
  manualPunchCompany: document.getElementById("manualPunchCompany"),
  extraPunchForm: document.getElementById("extraPunchForm"),
  extraEmployee: document.getElementById("extraEmployee"),
  extraCompany: document.getElementById("extraCompany"),
  extraDayPreview: document.getElementById("extraDayPreview"),
  adjustmentFilterForm: document.getElementById("adjustmentFilterForm"),
  adjustmentEmployee: document.getElementById("adjustmentEmployee"),
  adjustmentSummary: document.getElementById("adjustmentSummary"),
  adjustmentList: document.getElementById("adjustmentList"),
  punchDayForm: document.getElementById("punchDayForm"),
  punchDayInput: document.getElementById("punchDayInput"),
  punchSummary: document.getElementById("punchSummary"),
  punchCompanyContainer: document.getElementById("punchCompanyContainer"),
  punchCompanySelect: document.getElementById("punchCompanySelect"),
  punchCompanyHint: document.getElementById("punchCompanyHint"),
  punchObservationInput: document.getElementById("punchObservationInput"),
  punchButtons: Array.from(document.querySelectorAll(".punch-btn")),
  todayPunchTable: document.getElementById("todayPunchTable"),
  profileForm: document.getElementById("profileForm"),
  passwordChangeNotice: document.getElementById("passwordChangeNotice"),
  reportForm: document.getElementById("reportForm"),
  reportEmployee: document.getElementById("reportEmployee"),
  reportCompany: document.getElementById("reportCompany"),
  reportSummary: document.getElementById("reportSummary"),
  reportTable: document.getElementById("reportTable"),
  closingList: document.getElementById("closingList"),
  leaveForm: document.getElementById("leaveForm"),
  leaveList: document.getElementById("leaveList"),
  scheduleVigencyRow: document.getElementById("scheduleVigencyRow"),
  scheduleHistory: document.getElementById("scheduleHistory"),
  toast: document.getElementById("toast"),
};

let isAppReady = false;

bootstrap();

async function bootstrap() {
  bindEvents(); // Garante que o evento de form (submit) seja capturado imediatamente
  try {
    purgeLegacyStorage();
    renderBrandMessage();
    renderPunchTypeOptions();
    setInitialDates();
    updateClock();
    setInterval(updateClock, 1000);
    window.addEventListener("online", () => {
      state.cloudStatus = "unknown";
      flushOutbox();
    });
    if (loadAuthSession()) await startSession({ restoring: true });
  } catch (error) {
    logEvent("error", "bootstrap_failed", { message: error.message });
  } finally {
    isAppReady = true;
    refreshUi();
  }
}

// Carrega perfil e dados do usuário autenticado. Sem rede, usa o cache local
// do próprio usuário (o app nunca trava por queda de conexão).
async function startSession({ restoring = false } = {}) {
  const authUser = authState.session && authState.session.user;
  if (!authUser || !authUser.id) throw new ApiError("Sessão sem usuário.", 401, false, "no_session");
  let profile = null;
  try {
    const rows = await (await apiRequest(`users?select=${USER_COLUMNS.join(",")}&authId=eq.${encodeURIComponent(authUser.id)}`, { retries: 1 })).json();
    profile = rows[0] ? normalizeUser(rows[0]) : null;
    state.cloudStatus = "online";
    if (!profile) {
      clearAuthSession();
      throw new Error("Sua conta não tem perfil de ponto ativo. Procure o administrador.");
    }
  } catch (error) {
    if (error.code === "session_expired" || !(error instanceof ApiError) || !(error.status === 0 || error.retryable)) throw error;
    const cached = readJson(`${CACHE_KEY_PREFIX}${authUser.profileId || ""}`) || findCachedProfile(authUser.id);
    if (!cached) throw new Error("Sem conexão com o servidor e sem cópia local deste usuário. Tente de novo com internet.");
    profile = cached.me;
    state.cloudStatus = "offline";
  }

  authState.session.user.profileId = profile.id;
  localStorage.setItem(AUTH_SESSION_KEY, JSON.stringify(authState.session));
  loadOutbox(profile.id);
  adoptLegacyOutbox(profile);
  state.db = await loadDatabase(profile);
  state.me = findUserById(profile.id) || profile;
  state.mustChangePassword = mustChangePassword(authState.session.user);
  if (!restoring) {
    state.activeSection = state.mustChangePassword ? "profileSection" : "dashboardSection";
    state.selectedPunchDay = todayKey();
  }
  if (pendingCount()) flushOutbox();
  if (state.me.role === "admin" && state.cloudStatus === "online") {
    ensureClosingSnapshots().then((saved) => { if (saved) refreshUi(); });
  }
}

function findCachedProfile(authId) {
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (!key || !key.startsWith(CACHE_KEY_PREFIX)) continue;
    const cached = readJson(key);
    if (cached && cached.me && cached.me.authId === authId) return cached;
  }
  return null;
}

function cacheKey() {
  return state.me ? `${CACHE_KEY_PREFIX}${state.me.id}` : null;
}

let sessionExpiredNotified = false;
function onSessionExpired() {
  if (!state.me || sessionExpiredNotified) return;
  sessionExpiredNotified = true;
  const pending = pendingCount();
  endSession();
  toast(pending
    ? `Sessão expirada. Entre novamente para enviar ${pending} registro(s) pendente(s), que continuam guardados neste navegador.`
    : "Sessão expirada. Entre novamente.");
}

// Encerra a sessão local. A fila de pendências do usuário é preservada.
function endSession({ dropCache = false } = {}) {
  if (dropCache && cacheKey()) localStorage.removeItem(cacheKey());
  clearAuthSession();
  resetOutbox();
  state.me = null;
  state.db = createEmptyDatabase();
  state.report = null;
  state.reportFilters = null;
  state.adjustmentFilters = null;
  state.mustChangePassword = false;
  state.activeSection = "dashboardSection";
  refreshUi();
}

function bindEvents() {
  dom.loginForm.addEventListener("submit", onLogin);
  dom.logoutButton.addEventListener("click", logout);
  dom.employeeForm.addEventListener("submit", onSaveEmployee);
  dom.cancelEditButton.addEventListener("click", resetEmployeeForm);
  dom.manualPunchForm.addEventListener("submit", onManualPunch);
  dom.manualEmployee.addEventListener("change", updateManualCompanySelector);
  dom.extraPunchForm.addEventListener("submit", onExtraPunch);
  dom.extraEmployee.addEventListener("change", onExtraContextChange);
  dom.extraPunchForm.elements.date.addEventListener("change", onExtraContextChange);
  dom.adjustmentFilterForm.addEventListener("submit", onLoadAdjustments);
  dom.employeeList.addEventListener("click", onEmployeeListClick);
  dom.adjustmentList.addEventListener("click", onAdjustmentClick);
  dom.punchDayForm.addEventListener("submit", onPunchDaySubmit);
  dom.punchButtons.forEach((button) => button.addEventListener("click", () => onSelfPunch(button.dataset.type)));
  dom.profileForm.addEventListener("submit", onUpdateCredentials);
  dom.reportForm.addEventListener("submit", onGenerateReport);
  dom.reportEmployee.addEventListener("change", () => populateReportCompanySelector(dom.reportEmployee.value));
  dom.navButtons.forEach((button) => button.addEventListener("click", () => showSection(button.dataset.section)));
  if (dom.closingList) dom.closingList.addEventListener("click", onClosingListClick);
  if (dom.leaveForm) dom.leaveForm.addEventListener("submit", onSaveLeave);
  if (dom.leaveList) dom.leaveList.addEventListener("click", onLeaveListClick);
  if (dom.backupExportButton) dom.backupExportButton.addEventListener("click", exportBackup);
  dom.backupImportInput.addEventListener("change", importBackup);
}

function refreshUi() {
  syncSessionUser();
  renderAuthState();
  renderStorageBadge();
  if (!state.me) return;
  populateEmployeeSelectors();
  renderDashboard();
  renderEmployeeList();
  renderPunchSection();
  renderProfileForm();
  renderAdjustmentsFromState();
  renderReportFromState();
  renderClosingList();
  renderLeaveList();
}

function renderAuthState() {
  const authenticated = Boolean(state.me);
  dom.portalEntry.classList.toggle("hidden", authenticated);
  dom.loginScreen.classList.toggle("hidden", authenticated);
  dom.appScreen.classList.toggle("hidden", !authenticated);
  if (!authenticated) return;

  const isAdmin = state.me.role === "admin";
  dom.sessionRole.textContent = isAdmin ? "Gestão administrativa do ponto" : "Ambiente do colaborador";
  dom.sessionName.textContent = state.me.name;
  document.querySelectorAll(".admin-only").forEach((element) => {
    element.classList.toggle("hidden", !isAdmin);
  });
  dom.navButtons.forEach((button) => {
    button.disabled = state.mustChangePassword && button.dataset.section !== "profileSection";
  });
  if (dom.passwordChangeNotice) dom.passwordChangeNotice.classList.toggle("hidden", !state.mustChangePassword);
  showSection(state.mustChangePassword ? "profileSection" : state.activeSection);
}

function renderBrandMessage() {
  if (!dom.motivationMessage || !dom.motivationAuthor) {
    return;
  }

  const index = Math.floor(Math.random() * MOTIVATIONAL_MESSAGES.length);
  const message = MOTIVATIONAL_MESSAGES[index];
  dom.motivationMessage.textContent = message.text;
  dom.motivationAuthor.textContent = message.author;
}

function showSection(sectionId) {
  const allowedSection = canAccessSection(sectionId) ? sectionId : "dashboardSection";
  state.activeSection = allowedSection;
  dom.sections.forEach((section) => {
    section.classList.toggle("hidden", section.id !== allowedSection);
  });
  dom.navButtons.forEach((button) => {
    button.classList.toggle("active", button.dataset.section === allowedSection);
  });
}

function canAccessSection(sectionId) {
  if (!state.me) return false; // Não autenticado
  if (state.mustChangePassword) return sectionId === "profileSection";
  if (["employeesSection", "adjustmentsSection", "reportsSection", "backupSection"].includes(sectionId)) {
    return state.me.role === "admin";
  }
  return true;
}

function setInitialDates() {
  const today = todayKey();
  const monthRange = currentMonthRange();
  dom.punchDayInput.value = today;
  dom.manualPunchForm.elements.date.value = today;
  dom.extraPunchForm.elements.date.value = today;
  dom.adjustmentFilterForm.elements.date.value = today;
  dom.reportForm.elements.startDate.value = monthRange.start;
  dom.reportForm.elements.endDate.value = monthRange.end;
}

function renderPunchTypeOptions() {
  dom.manualPunchType.innerHTML = PUNCH_TYPES.map(
    (item) => `<option value="${item.value}">${item.label}</option>`,
  ).join("");
}

function renderDashboard() {
  renderDashboardMetrics();
  renderTodayHighlight();
  renderHolidayGrid();
  renderActivityList();
}

function renderDashboardMetrics() {
  const metrics = state.me.role === "admin" ? buildAdminMetrics() : buildEmployeeMetrics();
  dom.dashboardMetrics.innerHTML = metrics.map((metric) => `
    <article class="metric">
      <span class="metric-label">${metric.label}</span>
      <strong>${escapeHtml(metric.value)}</strong>
      <p>${escapeHtml(metric.detail)}</p>
    </article>
  `).join("");
}

function buildAdminMetrics() {
  const employees = getEmployees();
  const weekRange = currentWeekRange();
  const monthRange = currentMonthRange();
  let weekWorked = 0;
  let monthWorked = 0;
  let monthExtra = 0;
  let monthMissing = 0;

  employees.forEach((employee) => {
    const weekReport = buildReport(employee, weekRange.start, weekRange.end);
    const monthReport = buildReport(employee, monthRange.start, monthRange.end);
    weekWorked += weekReport.totalWorkedMinutes;
    monthWorked += monthReport.totalWorkedMinutes;
    monthExtra += monthReport.totalOvertimeMinutes;
    monthMissing += monthReport.totalMissingMinutes;
  });

  return [
    { label: "Colaboradores", value: String(employees.length), detail: employees.length ? "Colaboradores ativos" : "Cadastre o primeiro colaborador em Colaboradores" },
    { label: "Horas na semana", value: formatMinutesClock(weekWorked), detail: `${formatDate(weekRange.start)} a ${formatDate(weekRange.end)}` },
    { label: "Horas no mês", value: formatMinutesClock(monthWorked), detail: monthLabel(monthRange.start) },
    { label: "Saldo do mês", value: formatMinutesSigned(monthExtra - monthMissing), detail: `Extras ${formatMinutesClock(monthExtra)} • Déficit ${formatMinutesClock(monthMissing)}` },
  ];
}

function buildEmployeeMetrics() {
  const weekRange = currentWeekRange();
  const monthRange = currentMonthRange();
  const todayPunches = getPunchesForDay(state.me.id, todayKey());
  const todaySummary = summarizeDay(state.me, todayKey(), todayPunches);
  const regularToday = todayPunches.filter(isRegularPunch);
  const nextPunchObj = getNextExpectedPunch(state.me, todayPunches);
  const nextType = nextPunchObj ? nextPunchObj.label : "Jornada concluída";
  const weekReport = buildReport(state.me, weekRange.start, weekRange.end);
  const monthReport = buildReport(state.me, monthRange.start, monthRange.end);

  return [
    { label: "Semana atual", value: formatMinutesClock(weekReport.totalWorkedMinutes), detail: `Extras ${formatMinutesClock(weekReport.totalOvertimeMinutes)}` },
    { label: "Mês atual", value: formatMinutesClock(monthReport.totalWorkedMinutes), detail: `Saldo ${formatMinutesSigned(monthReport.netBalanceMinutes)}` },
    { label: "Previsto hoje", value: formatMinutesClock(todaySummary.expectedMinutes), detail: todaySummary.holidayName || todaySummary.leaveName || todaySummary.journeyDescription },
    { label: "Próxima ação", value: nextType, detail: `${regularToday.length} batida(s) registrada(s) hoje` },
  ];
}

function renderTodayHighlight() {
  if (state.me.role === "admin") {
    const today = todayKey();
    const employees = getEmployees();
    const started = employees.filter((employee) => getPunchesForDay(employee.id, today).length > 0).length;
    const completed = employees.filter((employee) => getPunchesForDay(employee.id, today).some((punch) => punch.punchType === "clock_out")).length;
    const pending = Math.max(0, employees.length - completed);
    const latestPunch = activePunches()
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
      .find((punch) => toDateKeyLocal(new Date(punch.timestamp)) === today);

    dom.todayHighlight.innerHTML = `
      <div class="metric-grid compact-metric-grid">
        <article class="metric mini-metric"><span class="metric-label">Iniciaram</span><strong>${started}</strong><p>Com pelo menos uma batida hoje</p></article>
        <article class="metric mini-metric"><span class="metric-label">Concluíram</span><strong>${completed}</strong><p>Com saída final registrada</p></article>
        <article class="metric mini-metric"><span class="metric-label">Pendentes</span><strong>${pending}</strong><p>Aguardando fechamento do dia</p></article>
      </div>
      <div class="hint-box top-gap">
        <strong>Última movimentação</strong>
        <p>${latestPunch ? escapeHtml(describePunchActivity(latestPunch, true)) : "Nenhum apontamento feito hoje."}</p>
      </div>
    `;
    return;
  }

  const today = todayKey();
  const punches = getPunchesForDay(state.me.id, today);
  const summary = summarizeDay(state.me, today, punches);
  const nextPunchObj = getNextExpectedPunch(state.me, punches);
  const nextType = nextPunchObj ? nextPunchObj.label : "Jornada concluída";

  dom.todayHighlight.innerHTML = `
    <div class="highlight-panel">
      <strong>${formatDate(today)}</strong>
      <p>${escapeHtml(summary.holidayName || summary.leaveName || summary.journeyDescription)}</p>
      <div class="metric-grid compact-metric-grid top-gap">
        <article class="metric mini-metric"><span class="metric-label">Trabalhado</span><strong>${formatMinutesClock(summary.workedMinutes)}</strong><p>Total calculado até agora</p></article>
        <article class="metric mini-metric"><span class="metric-label">Extras</span><strong>${formatMinutesClock(summary.overtimeMinutes)}</strong><p>Somente após cumprir o previsto</p></article>
        <article class="metric mini-metric"><span class="metric-label">Próxima ação</span><strong>${nextType}</strong><p>${nextPunchObj ? "Batida disponível para hoje" : "Jornada finalizada"}</p></article>
      </div>
    </div>
  `;
}

function renderHolidayGrid() {
  const holidays = upcomingHolidays(6);
  dom.holidayGrid.innerHTML = holidays.map((holiday) => `
    <article class="stack-card">
      <span class="metric-label">${formatDate(holiday.date)}</span>
      <strong>${holiday.name}</strong>
    </article>
  `).join("");
}

function renderActivityList() {
  const punches = state.me.role === "admin"
    ? activePunches()
    : activePunches().filter((item) => item.employeeId === state.me.id);
  const recent = punches.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp)).slice(0, 8);
  if (!recent.length) {
    dom.activityList.innerHTML = "<p>Nenhum apontamento registrado ainda.</p>";
    return;
  }
  dom.activityList.innerHTML = recent.map((punch) => `
    <article class="activity-item">
      <div>
        <strong>${escapeHtml(describePunchActivity(punch, state.me.role === "admin"))}</strong>
        <p>${formatDateTime(punch.timestamp)}</p>
      </div>
      <span class="tag">${formatPunchSource(punch.source)}</span>
    </article>
  `).join("");
}

function renderEmployeeList() {
  if (!state.me || state.me.role !== "admin") return;
  const employees = getEmployees();

  if (!employees.length) {
    dom.employeeList.innerHTML = "<p>Nenhum colaborador cadastrado.</p>";
    return;
  }

  dom.employeeList.innerHTML = `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Nome</th>
            <th>Login</th>
            <th>Jornada</th>
            <th>Setor</th>
            <th>Carga Horária</th>
            <th>Empresas</th>
            <th>Hoje</th>
            <th>Ações</th>
          </tr>
        </thead>
        <tbody>
          ${employees.map((employee) => `
            <tr>
              <td><strong>${escapeHtml(employee.name)}</strong></td>
              <td>${escapeHtml(employee.username)}</td>
              <td>${JOURNEY_TYPES[employee.journeyType] ? JOURNEY_TYPES[employee.journeyType].label : "N/A"}</td>
              <td>${escapeHtml(employee.department || "Não informado")}</td>
              <td>${escapeHtml(describeCurrentSchedule(employee))}</td>
              <td>${employee.companies.length ? escapeHtml(employee.companies.join(", ")) : "Nenhuma"}</td>
              <td>${getPunchesForDay(employee.id, todayKey()).filter(isRegularPunch).length} batida(s)</td>
              <td class="row-actions">
                <button class="small-btn" type="button" data-edit-id="${escapeHtml(employee.id)}">Editar</button>
              </td>
            </tr>
          `).join("")}
        </tbody>
      </table>
    </div>
  `;
}

function populateEmployeeSelectors() {
  const employees = getEmployees();
  const options = employees.length
    ? employees.map((employee) => `<option value="${escapeHtml(employee.id)}">${escapeHtml(employee.name)}</option>`).join("")
    : '<option value="">Nenhum colaborador cadastrado</option>';

  const previousExtraEmployee = dom.extraEmployee.value;
  [dom.manualEmployee, dom.extraEmployee, dom.adjustmentEmployee, dom.reportEmployee].forEach((select) => {
    const previous = select.value;
    select.innerHTML = options;
    select.disabled = employees.length === 0;
    if (previous && employees.some((employee) => employee.id === previous)) select.value = previous;
  });

  const disableForms = employees.length === 0;
  dom.manualPunchForm.querySelector('button[type="submit"]').disabled = disableForms;
  dom.adjustmentFilterForm.querySelector('button[type="submit"]').disabled = disableForms;
  dom.reportForm.querySelector('button[type="submit"]').disabled = disableForms;

  if (!disableForms) {
    const firstEmployeeId = employees[0].id;
    dom.manualEmployee.value = dom.manualEmployee.value || firstEmployeeId;
    dom.adjustmentEmployee.value = state.adjustmentFilters?.employeeId || dom.adjustmentEmployee.value || firstEmployeeId;
    dom.reportEmployee.value = state.reportFilters?.employeeId || dom.reportEmployee.value || firstEmployeeId;
  }
  populateReportCompanySelector(dom.reportEmployee.value, state.reportFilters?.company || "");
  updateManualCompanySelector();
  updateExtraCompanySelector(previousExtraEmployee === dom.extraEmployee.value ? dom.extraCompany.value : "");
  renderExtraDayPreview();
}

function companyOptions(companies, placeholder) {
  return `<option value="">${escapeHtml(placeholder)}</option>`
    + companies.map((company) => `<option value="${escapeHtml(company)}">${escapeHtml(company)}</option>`).join("");
}

function updateExtraCompanySelector(selected = "") {
  const employee = findUserById(dom.extraEmployee.value);
  const companies = employee?.companies || [];
  dom.extraCompany.innerHTML = companies.length
    ? companyOptions(companies, "Selecione a empresa")
    : '<option value="">Nenhuma empresa autorizada</option>';
  dom.extraCompany.disabled = companies.length === 0;
  if (selected && companies.includes(selected)) dom.extraCompany.value = selected;
}

function onExtraContextChange() {
  updateExtraCompanySelector(dom.extraCompany.value);
  renderExtraDayPreview();
}

// Mostra ao admin os períodos já ocupados no dia, para evitar sobreposição.
function renderExtraDayPreview() {
  const employee = findUserById(dom.extraEmployee.value);
  const dateKey = dom.extraPunchForm.elements.date.value;
  const submit = dom.extraPunchForm.querySelector('button[type="submit"]');
  if (!employee || !dateKey) {
    dom.extraDayPreview.innerHTML = "";
    submit.disabled = true;
    return;
  }
  if (isDateClosed(dateKey)) {
    submit.disabled = true;
    dom.extraDayPreview.innerHTML = `<strong>Período ${monthLabelShort(monthKeyOf(dateKey))} fechado.</strong> Para lançar extras nesse mês, reabra o fechamento em Relatórios.`;
    dom.extraDayPreview.classList.add("warning");
    return;
  }
  const punches = getPunchesForDay(employee.id, dateKey);
  const summary = summarizeDay(employee, dateKey, punches);
  const closed = isRegularJourneyClosed(punches);
  const regularText = summary.workSegments.filter((segment) => !segment.isExtra)
    .map((segment) => `${formatTime(new Date(segment.start))}-${formatTime(new Date(segment.end))}`).join(" / ");
  submit.disabled = !closed;
  dom.extraDayPreview.innerHTML = closed
    ? `<strong>Jornada do dia:</strong> ${escapeHtml(regularText || "-")}`
      + (summary.extraSegments.length ? `<br><strong>Extras já lançadas:</strong> ${escapeHtml(formatExtraSegmentsText(summary.extraSegments))}` : "")
    : "<strong>Jornada regular não fechada.</strong> O lançamento de extras exige a saída registrada neste dia.";
  dom.extraDayPreview.classList.toggle("warning", !closed);
}

function populateReportCompanySelector(employeeId, selectedCompany = "") {
  const employee = findUserById(employeeId);
  const companies = getReportCompanies(employeeId);

  dom.reportCompany.innerHTML = '<option value="">Geral (todas as empresas)</option>'
    + companies.map((company) => `<option value="${escapeHtml(company)}">${escapeHtml(company)}</option>`).join("");
  dom.reportCompany.value = companies.includes(selectedCompany) ? selectedCompany : "";
  dom.reportCompany.disabled = !employee;
}

function getReportCompanies(employeeId) {
  const employee = findUserById(employeeId);
  const historicalCompanies = activePunches()
    .filter((punch) => punch.employeeId === employeeId && punch.company)
    .map((punch) => punch.company);
  return Array.from(new Set([...(employee?.companies || []), ...historicalCompanies]))
    .sort((a, b) => a.localeCompare(b, "pt-BR"));
}

function updateManualCompanySelector() {
  const employee = findUserById(dom.manualEmployee.value);
  const companies = employee?.companies || [];
  dom.manualPunchCompany.innerHTML = companies.length
    ? companyOptions(companies, "Selecione a empresa")
    : '<option value="">Nenhuma empresa autorizada</option>';
  dom.manualPunchCompany.disabled = companies.length === 0;
}

function renderPunchSection() {
  if (!state.me) return;

  const dateKey = state.selectedPunchDay || todayKey();
  const punches = getPunchesForDay(state.me.id, dateKey);
  const summary = summarizeDay(state.me, dateKey, punches);
  const isToday = dateKey === todayKey();
  const expectedPunchesList = getExpectedPunches(state.me.journeyType);
  const regularPunches = punches.filter(isRegularPunch);
  const nextPunch = getNextExpectedPunch(state.me, punches);

  dom.punchDayInput.value = dateKey;
  dom.punchSummary.innerHTML = `
    <div class="metric-grid compact-metric-grid">
      <article class="metric mini-metric"><span class="metric-label">Data</span><strong>${formatDate(dateKey)}</strong><p>${escapeHtml(summary.holidayName || summary.leaveName || summary.journeyDescription)}</p></article>
      <article class="metric mini-metric"><span class="metric-label">Previsto</span><strong>${formatMinutesClock(summary.expectedMinutes)}</strong><p>${summary.isWorkDay ? "Dia de trabalho" : "Dia de folga"}</p></article>
      <article class="metric mini-metric"><span class="metric-label">Trabalhado</span><strong>${formatMinutesClock(summary.workedMinutes)}</strong><p>Saldo ${formatMinutesSigned(summary.overtimeMinutes - summary.missingMinutes)}</p></article>
      <article class="metric mini-metric"><span class="metric-label">Próxima ação</span><strong>${nextPunch ? nextPunch.label : "Jornada concluída"}</strong><p>${isToday ? "Batidas disponíveis apenas no dia atual" : "Visualização histórica"}</p></article>
    </div>
  `;

  renderPunchCompanySelector(regularPunches, nextPunch, isToday);

  const allowedValues = expectedPunchesList.map(p => p.value);
  dom.punchButtons.forEach((button) => {
    const donePunch = regularPunches.find((punch) => punch.punchType === button.dataset.type);
    const caption = button.querySelector("span");
    button.style.display = allowedValues.includes(button.dataset.type) ? "" : "none";
    button.disabled = !isToday || !nextPunch || button.dataset.type !== nextPunch.value;
    button.classList.toggle("is-done", Boolean(donePunch));
    if (caption) {
      caption.textContent = donePunch
        ? `Registrada às ${formatTime(new Date(donePunch.timestamp))}`
        : (button.disabled ? "Aguardando" : "Registrar agora");
    }
  });
  dom.punchObservationInput.disabled = !isToday || !nextPunch;

  renderPunchTable(dom.todayPunchTable, punches, false);
}

function renderPunchCompanySelector(punches, nextPunch, isToday) {
  const companies = state.me.companies || [];
  const requiresChoice = nextPunch && ["clock_in", "lunch_in"].includes(nextPunch.value);
  const activeCompany = getCompanyForNextPunch(punches, nextPunch?.value);

  dom.punchCompanyContainer.classList.remove("hidden");
  if (!companies.length) {
    dom.punchCompanySelect.innerHTML = '<option value="">Nenhuma empresa autorizada</option>';
    dom.punchCompanySelect.disabled = true;
    dom.punchCompanyHint.textContent = "Procure o administrador para cadastrar ao menos uma empresa.";
    return;
  }

  dom.punchCompanySelect.innerHTML = companyOptions(companies, "Selecione a empresa");
  dom.punchCompanySelect.value = requiresChoice ? "" : activeCompany;
  dom.punchCompanySelect.disabled = !isToday || !nextPunch || !requiresChoice;
  dom.punchCompanyHint.textContent = requiresChoice
    ? "Escolha a empresa para o novo período de trabalho."
    : activeCompany
      ? `Empresa fixa neste período: ${activeCompany}`
      : "A jornada ainda não foi iniciada ou já foi concluída.";
}

function getCompanyForNextPunch(punches, punchType) {
  if (punchType === "lunch_out") return punches.find((punch) => punch.punchType === "clock_in")?.company || "";
  if (punchType === "clock_out") {
    return punches.find((punch) => punch.punchType === "lunch_in")?.company
      || punches.find((punch) => punch.punchType === "clock_in")?.company
      || "";
  }
  return "";
}

function renderAdjustmentsFromState() {
  if (!state.me || state.me.role !== "admin") {
    dom.adjustmentSummary.innerHTML = "";
    dom.adjustmentList.innerHTML = "";
    return;
  }
  if (!state.adjustmentFilters) {
    dom.adjustmentSummary.innerHTML = "";
    dom.adjustmentList.innerHTML = "";
    return;
  }

  const employee = findUserById(state.adjustmentFilters.employeeId);
  if (!employee) {
    dom.adjustmentSummary.innerHTML = "<p>Colaborador não encontrado.</p>";
    dom.adjustmentList.innerHTML = "";
    return;
  }

  dom.adjustmentEmployee.value = state.adjustmentFilters.employeeId;
  dom.adjustmentFilterForm.elements.date.value = state.adjustmentFilters.date;
  const punches = getPunchesForDay(employee.id, state.adjustmentFilters.date, { includeReverted: true });
  const revertedCount = punches.filter((punch) => !isActivePunch(punch)).length;
  dom.adjustmentSummary.innerHTML = `
    <article class="metric">
      <span class="metric-label">${escapeHtml(employee.name)}</span>
      <strong>${formatDate(state.adjustmentFilters.date)}</strong>
      <p>${punches.length - revertedCount} apontamento(s) ativo(s)${revertedCount ? ` • ${revertedCount} revertido(s), mantido(s) para auditoria` : ""}</p>
    </article>
  `;
  renderPunchTable(dom.adjustmentList, punches, true);
}

function renderReportFromState() {
  if (!state.me || state.me.role !== "admin" || !state.reportFilters) {
    dom.reportSummary.innerHTML = "";
    dom.reportTable.innerHTML = "";
    state.report = null;
    return;
  }

  const employee = findUserById(state.reportFilters.employeeId);
  if (!employee) {
    dom.reportSummary.innerHTML = "<p>Colaborador não encontrado.</p>";
    dom.reportTable.innerHTML = "";
    state.report = null;
    return;
  }

  dom.reportEmployee.value = state.reportFilters.employeeId;
  populateReportCompanySelector(state.reportFilters.employeeId, state.reportFilters.company);
  dom.reportForm.elements.startDate.value = state.reportFilters.startDate;
  dom.reportForm.elements.endDate.value = state.reportFilters.endDate;
  state.report = buildReport(employee, state.reportFilters.startDate, state.reportFilters.endDate, state.reportFilters.company);
  if (state.report.companyFilter) {
    renderCompanyReport();
    return;
  }
  const netInfo = describeNetBalance(state.report.netBalanceMinutes);
  dom.reportSummary.innerHTML = `
    <div class="metric-grid">
      <article class="metric"><span class="metric-label">Previsto</span><strong>${formatMinutesClock(state.report.expectedMinutes)}</strong></article>
      <article class="metric"><span class="metric-label">Trabalhado</span><strong>${formatMinutesClock(state.report.totalWorkedMinutes)}</strong></article>
      <article class="metric"><span class="metric-label">Extras em dia útil</span><strong>${formatMinutesClock(state.report.totalOvertimeWeekdayMinutes)}</strong><p>Enquadramento padrão (ex.: 50%)</p></article>
      <article class="metric"><span class="metric-label">Extras em domingo e feriado</span><strong>${formatMinutesClock(state.report.totalOvertimeSundayHolidayMinutes)}</strong><p>Enquadramento conforme CCT (CLT: 100%)</p></article>
      <article class="metric"><span class="metric-label">Déficit</span><strong>${formatMinutesClock(state.report.totalMissingMinutes)}</strong><p>Atrasos, faltas e saídas antecipadas</p></article>
      <article class="metric"><span class="metric-label">Saldo líquido (banco de horas)</span><strong>${formatMinutesSigned(state.report.netBalanceMinutes)}</strong><p>${netInfo.label}</p></article>
    </div>
    ${closureHintHtml(state.report)}
    <div class="hint-box top-gap">
      <strong>Tolerância legal aplicada</strong>
      <p>Art. 58, §1º da CLT: variações diárias de até ${CLT_TOLERANCE_DAILY_MINUTES} minutos (limite de ${CLT_TOLERANCE_PER_PUNCH_MINUTES} min por marcação) foram desconsideradas em ${state.report.toleranceDays} dia(s) do período. A tolerância incide só sobre a jornada regular; extras lançadas pelo administrador (${formatMinutesClock(state.report.totalExtraLaunchedMinutes)} no período) são computadas integralmente.</p>
    </div>
    <div class="toolbar start top-gap">
      <button id="downloadReportButton" class="primary-btn" type="button">Baixar CSV</button>
      <button id="printReportButton" class="primary-btn" type="button">Imprimir Espelho de Ponto</button>
    </div>
  `;

  document.getElementById("downloadReportButton").addEventListener("click", downloadReportCsv);
  document.getElementById("printReportButton").addEventListener("click", printReport);

  dom.reportTable.innerHTML = `
    <div class="table-wrap top-gap">
      <table>
        <thead>
          <tr>
            <th>Data</th>
            <th>Dia</th>
            <th>Tipo</th>
            <th>Empresa</th>
            <th>Entrada</th>
            <th>Saída almoço</th>
            <th>Retorno almoço</th>
            <th>Saída</th>
            <th>Extras lançadas</th>
            <th>Previsto</th>
            <th>Trabalhado</th>
            <th>Extras Útil</th>
            <th>Extras Dom/Fer</th>
            <th>Déficit</th>
          </tr>
        </thead>
        <tbody>
          ${state.report.days.map((day) => `
            <tr class="day-status-${day.status}">
              <td>${formatDate(day.date)}${day.toleranceApplied ? ' <span class="tolerance-mark" title="Tolerância Art. 58, §1º CLT aplicada sobre a jornada regular (variação ≤ 10 min desconsiderada)">§</span>' : ""}</td>
              <td>${day.weekDay}</td>
              <td><span class="tag">${escapeHtml(dayTypeLabel(day))}</span></td>
              <td>${escapeHtml(day.company || "-")}</td>
              <td>${day.times.clock_in || "-"}</td>
              <td>${day.times.lunch_out || "-"}</td>
              <td>${day.times.lunch_in || "-"}</td>
              <td>${day.times.clock_out || "-"}</td>
              <td>${escapeHtml(formatExtraSegmentsText(day.extraSegments) || "-")}</td>
              <td>${formatMinutesClock(day.expectedMinutes)}</td>
              <td>${formatMinutesClock(day.workedMinutes)}</td>
              <td>${formatMinutesClock(day.overtimeWeekdayMinutes)}</td>
              <td>${formatMinutesClock(day.overtimeSundayHolidayMinutes)}</td>
              <td>${formatMinutesClock(day.missingMinutes)}</td>
            </tr>
          `).join("")}
        </tbody>
        <tfoot>
          <tr class="report-totals">
            <td colspan="8"><strong>TOTAIS DO PERÍODO</strong></td>
            <td><strong>${formatMinutesClock(state.report.totalExtraLaunchedMinutes)}</strong></td>
            <td><strong>${formatMinutesClock(state.report.expectedMinutes)}</strong></td>
            <td><strong>${formatMinutesClock(state.report.totalWorkedMinutes)}</strong></td>
            <td><strong>${formatMinutesClock(state.report.totalOvertimeWeekdayMinutes)}</strong></td>
            <td><strong>${formatMinutesClock(state.report.totalOvertimeSundayHolidayMinutes)}</strong></td>
            <td><strong>${formatMinutesClock(state.report.totalMissingMinutes)}</strong></td>
          </tr>
          <tr class="report-totals">
            <td colspan="9"><strong>SALDO LÍQUIDO (BANCO DE HORAS)</strong></td>
            <td colspan="5"><strong>${formatMinutesSigned(state.report.netBalanceMinutes)} (${describeNetBalance(state.report.netBalanceMinutes).label})</strong></td>
          </tr>
        </tfoot>
      </table>
    </div>
  `;
}

function renderCompanyReport() {
  const report = state.report;
  const activeDays = report.days.filter((day) => day.companyWorkedMinutes > 0);
  dom.reportSummary.innerHTML = `
    <div class="metric-grid">
      <article class="metric"><span class="metric-label">Empresa</span><strong>${escapeHtml(report.companyFilter)}</strong><p>${escapeHtml(report.employee.name)}</p></article>
      <article class="metric"><span class="metric-label">Horas trabalhadas</span><strong>${formatMinutesClock(report.totalCompanyWorkedMinutes)}</strong><p>No período selecionado</p></article>
      <article class="metric"><span class="metric-label">Dias com atividade</span><strong>${activeDays.length}</strong><p>${formatDate(report.startDate)} a ${formatDate(report.endDate)}</p></article>
    </div>
    ${closureHintHtml(report)}
    <div class="hint-box top-gap">
      <strong>Relatório por empresa</strong>
      <p>Este filtro apresenta somente o tempo efetivamente trabalhado na empresa selecionada. Carga prevista, extras, déficit e banco de horas permanecem no relatório Geral.</p>
    </div>
    <div class="toolbar start top-gap">
      <button id="downloadReportButton" class="primary-btn" type="button">Baixar CSV</button>
      <button id="printReportButton" class="primary-btn" type="button">Imprimir Relatório</button>
    </div>
  `;

  document.getElementById("downloadReportButton").addEventListener("click", downloadReportCsv);
  document.getElementById("printReportButton").addEventListener("click", printReport);

  if (!activeDays.length) {
    dom.reportTable.innerHTML = '<div class="hint-box"><p>Nenhuma hora trabalhada nesta empresa durante o período selecionado.</p></div>';
    return;
  }

  dom.reportTable.innerHTML = `
    <div class="table-wrap top-gap">
      <table>
        <thead><tr><th>Data</th><th>Dia</th><th>Tipo</th><th>Empresa</th><th>Períodos trabalhados</th><th>Horas trabalhadas</th></tr></thead>
        <tbody>
          ${activeDays.map((day) => `
            <tr>
              <td>${formatDate(day.date)}</td>
              <td>${day.weekDay}</td>
              <td><span class="tag">${escapeHtml(dayTypeLabel(day))}</span></td>
              <td>${escapeHtml(report.companyFilter)}</td>
              <td>${formatCompanySegments(day.companySegments)}</td>
              <td><strong>${formatMinutesClock(day.companyWorkedMinutes)}</strong></td>
            </tr>
          `).join("")}
        </tbody>
        <tfoot><tr class="report-totals"><td colspan="5"><strong>TOTAL NA EMPRESA</strong></td><td><strong>${formatMinutesClock(report.totalCompanyWorkedMinutes)}</strong></td></tr></tfoot>
      </table>
    </div>
  `;
}

function closureHintHtml(report) {
  if (!report.closureNote) return "";
  return `<div class="hint-box top-gap closed-note"><strong>Período fechado</strong><p>${escapeHtml(report.closureNote)}. Os dias desses meses são exibidos como foram fechados e não mudam com alterações posteriores.</p></div>`;
}

// --- TELA DE FÉRIAS COLETIVAS (admin) ---
function countWorkDaysAffected(startDate, endDate) {
  return enumerateDates(startDate, endDate).filter((dateKey) => {
    const weekday = parseDateKey(dateKey).getDay();
    return weekday !== 0 && weekday !== 6 && !holidayName(dateKey);
  }).length;
}

function renderLeaveList() {
  if (!dom.leaveList) return;
  if (!state.me || state.me.role !== "admin") {
    dom.leaveList.innerHTML = "";
    return;
  }
  const leaves = (state.db.leaves || []).slice().sort((a, b) => b.startDate.localeCompare(a.startDate) || b.createdAt.localeCompare(a.createdAt));
  if (!leaves.length) {
    dom.leaveList.innerHTML = '<div class="hint-box"><p>Nenhum período de férias coletivas lançado.</p></div>';
    return;
  }
  dom.leaveList.innerHTML = `
    <div class="table-wrap">
      <table class="leave-table">
        <thead><tr><th>Período</th><th>Situação</th><th>Detalhes</th><th>Ação</th></tr></thead>
        <tbody>
          ${leaves.map((leave) => {
            const closed = enumerateDates(leave.startDate, leave.endDate).some(isDateClosed);
            const status = leave.revokedAt ? '<span class="tag">Revogado</span>' : '<span class="tag tag-leave">Ativo</span>';
            const detail = leave.revokedAt
              ? `Revogado em ${escapeHtml(formatDateTime(leave.revokedAt))} por ${escapeHtml(describeUser(leave.revokedBy))}. Motivo: ${escapeHtml(leave.revokeReason || "-")}.`
              : `${escapeHtml(leave.description || "Sem descrição")}. ${countWorkDaysAffected(leave.startDate, leave.endDate)} dia(s) útil(eis) sem carga prevista.`;
            const action = leave.revokedAt ? "" : closed
              ? '<span class="tag">Mês fechado</span>'
              : `<button class="small-btn small-danger" type="button" data-revoke-leave="${escapeHtml(leave.id)}">Revogar</button>`;
            return `<tr class="${leave.revokedAt ? "punch-reverted" : ""}"><td><strong>${formatDate(leave.startDate)} a ${formatDate(leave.endDate)}</strong></td><td>${status}</td><td>${detail}</td><td class="row-actions">${action}</td></tr>`;
          }).join("")}
        </tbody>
      </table>
    </div>
  `;
}

async function onSaveLeave(event) {
  event.preventDefault();
  const submit = dom.leaveForm.querySelector('button[type="submit"]');
  try {
    const formData = new FormData(dom.leaveForm);
    const startDate = String(formData.get("startDate") || "");
    const endDate = String(formData.get("endDate") || "");
    const description = String(formData.get("description") || "").trim();
    if (!startDate || !endDate) throw new Error("Informe o primeiro e o último dia de férias.");
    if (endDate < startDate) throw new Error("O último dia precisa ser igual ou posterior ao primeiro.");
    if (enumerateDates(startDate, endDate).length > 93) throw new Error("Período longo demais: lance no máximo 93 dias por vez.");
    const closedDay = enumerateDates(startDate, endDate).find(isDateClosed);
    if (closedDay) throw new Error(`O período ${monthLabelShort(monthKeyOf(closedDay))} está fechado. Reabra o fechamento para lançar férias nesse mês.`);
    const overlap = (state.db.leaves || []).find((item) => !item.revokedAt && item.startDate <= endDate && item.endDate >= startDate);
    if (overlap) throw new Error(`Já existe férias coletivas de ${formatDate(overlap.startDate)} a ${formatDate(overlap.endDate)}. Revogue a anterior para lançar de novo.`);
    submit.disabled = true;
    const saved = normalizeLeave(await apiInsertLeave({ startDate, endDate, description }));
    if (saved) state.db.leaves.push(saved);
    logEvent("info", "collective_leave_added", { startDate, endDate });
    persistDatabase();
    dom.leaveForm.reset();
    refreshUi();
    showSection("employeesSection");
    toast(`Férias coletivas lançadas de ${formatDate(startDate)} a ${formatDate(endDate)}: ${countWorkDaysAffected(startDate, endDate)} dia(s) útil(eis) sem carga prevista.`);
  } catch (error) {
    toast(error.message);
  } finally {
    submit.disabled = false;
  }
}

async function onLeaveListClick(event) {
  const button = event.target.closest("[data-revoke-leave]");
  if (!button) return;
  const leave = (state.db.leaves || []).find((item) => item.id === button.dataset.revokeLeave);
  if (!leave || leave.revokedAt) return;
  const reason = window.prompt(`Informe o motivo para revogar as férias coletivas de ${formatDate(leave.startDate)} a ${formatDate(leave.endDate)}. Os dias voltam a ter carga prevista.`);
  if (reason === null) return;
  button.disabled = true;
  try {
    if (reason.trim().length < 5) throw new Error("Informe o motivo da revogação (mínimo de 5 caracteres).");
    const row = await apiRevokeLeave(leave.id, reason.trim());
    if (!row) throw new Error("Lançamento não encontrado ou já revogado.");
    Object.assign(leave, normalizeLeave(row));
    persistDatabase();
    refreshUi();
    showSection("employeesSection");
    toast("Férias coletivas revogadas. Os dias voltam a ter carga prevista.");
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

// --- TELA DE FECHAMENTO DE PERÍODOS (admin) ---
function closingCandidates(limit = 12) {
  const current = parseDateKey(monthKeyOf(todayKey()));
  const periods = new Set();
  for (let back = 1; back <= limit; back++) {
    periods.add(toDateKeyLocal(new Date(current.getFullYear(), current.getMonth() - back, 1, 12)));
  }
  (state.db.closings || []).forEach((item) => periods.add(item.period));
  return Array.from(periods).filter((period) => period < monthKeyOf(todayKey())).sort().reverse();
}

function renderClosingList() {
  if (!dom.closingList) return;
  if (!state.me || state.me.role !== "admin") {
    dom.closingList.innerHTML = "";
    return;
  }
  const rows = closingCandidates().map((period) => {
    const active = activeClosingFor(period);
    const history = (state.db.closings || []).filter((item) => item.period === period).sort((a, b) => a.closedAt.localeCompare(b.closedAt));
    const lastReopen = history.filter((item) => item.reopenedAt).pop();
    let status;
    let detail;
    let action;
    if (active) {
      const expected = employeesForPeriod(period).length;
      const saved = (state.db.snapshots || []).filter((item) => item.closingId === active.id).length;
      status = '<span class="tag tag-closed">Fechado</span>';
      detail = escapeHtml(describeClosing(active)) + (saved < expected ? `. Retrato pendente para ${expected - saved} colaborador(es); é gravado automaticamente com o administrador conectado.` : ".");
      action = `<button class="small-btn small-danger" type="button" data-reopen-period="${period}">Reabrir</button>`;
    } else {
      status = '<span class="tag">Aberto</span>';
      detail = lastReopen
        ? `Reaberto em ${escapeHtml(formatDateTime(lastReopen.reopenedAt))} por ${escapeHtml(describeUser(lastReopen.reopenedBy))}. Motivo: ${escapeHtml(lastReopen.reopenReason || "-")}.`
        : "Aceita batidas e ajustes.";
      action = `<button class="small-btn" type="button" data-close-period="${period}">Fechar mês</button>`;
    }
    return `<tr><td><strong>${monthLabel(period)}</strong></td><td>${status}</td><td>${detail}</td><td class="row-actions">${action}</td></tr>`;
  }).join("");
  dom.closingList.innerHTML = `
    <div class="table-wrap">
      <table class="closing-table">
        <thead><tr><th>Mês</th><th>Situação</th><th>Detalhes</th><th>Ação</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}

async function onClosingListClick(event) {
  const closeButton = event.target.closest("[data-close-period]");
  const reopenButton = event.target.closest("[data-reopen-period]");
  if (!closeButton && !reopenButton) return;
  const button = closeButton || reopenButton;
  button.disabled = true;
  try {
    if (closeButton) await closeMonth(closeButton.dataset.closePeriod);
    else await reopenMonth(reopenButton.dataset.reopenPeriod);
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

async function reloadFromCloud() {
  state.db = await loadDatabase(state.me);
  if (state.cloudStatus !== "online") throw new Error("Sem conexão com o servidor. Nada foi alterado.");
}

async function closeMonth(period) {
  const label = monthLabelShort(period);
  const pendingInMonth = Object.values(outbox.pending.inserts)
    .some((punch) => monthKeyOf(toDateKeyLocal(new Date(punch.timestamp))) === period);
  if (pendingInMonth || Object.keys(outbox.pending.reverts).length) {
    throw new Error(`Há registros ainda não sincronizados. Aguarde a sincronização antes de fechar ${label}.`);
  }
  if (!window.confirm(`Fechar ${label}? Depois de fechado, o mês não aceita batidas, reversões nem mudança de jornada, e o espelho fica congelado. Só é possível alterar reabrindo o fechamento com motivo.`)) return;
  // Retrato calculado sobre a cópia mais recente do servidor.
  await reloadFromCloud();
  const snapshots = employeesForPeriod(period).map((employee) => ({ employeeId: employee.id, report: buildPeriodSnapshot(employee, period) }));
  const result = await apiRpc("close_period", { p_period: period, p_snapshots: snapshots });
  logEvent("info", "period_closed", { period, snapshots: result && result.snapshots });
  await reloadFromCloud().catch((error) => logEvent("warn", "reload_after_close_failed", { message: error.message }));
  refreshUi();
  toast(`${label} fechado. Espelho congelado para ${snapshots.length} colaborador(es).`);
}

async function reopenMonth(period) {
  const label = monthLabelShort(period);
  const reason = window.prompt(`Informe o motivo para reabrir ${label}. A reabertura fica registrada e o mês volta a aceitar ajustes.`);
  if (reason === null) return;
  if (reason.trim().length < 5) throw new Error("Informe o motivo da reabertura (mínimo de 5 caracteres).");
  await apiRpc("reopen_period", { p_period: period, p_reason: reason.trim() });
  logEvent("info", "period_reopened", { period });
  await reloadFromCloud().catch((error) => logEvent("warn", "reload_after_reopen_failed", { message: error.message }));
  refreshUi();
  toast(`${label} reaberto. Feche novamente depois dos ajustes.`);
}

// Fechamento automático (dia 2) grava só a trava; o retrato de cada colaborador
// é completado aqui, com os registros já travados, assim que o admin entra.
async function ensureClosingSnapshots() {
  let saved = 0;
  for (const closing of (state.db.closings || []).filter((item) => !item.reopenedAt)) {
    const missing = employeesForPeriod(closing.period)
      .filter((employee) => !(state.db.snapshots || []).some((item) => item.closingId === closing.id && item.employeeId === employee.id));
    if (!missing.length) continue;
    try {
      const snapshots = missing.map((employee) => ({ employeeId: employee.id, report: buildPeriodSnapshot(employee, closing.period) }));
      await apiRpc("save_period_snapshots", { p_period: closing.period, p_snapshots: snapshots });
      snapshots.forEach((item) => state.db.snapshots.push({ closingId: closing.id, employeeId: item.employeeId, report: item.report, createdAt: nowIso() }));
      saved += snapshots.length;
    } catch (error) {
      logEvent("warn", "snapshot_save_failed", { period: closing.period, message: error.message });
    }
  }
  if (saved) persistDatabase();
  return saved;
}

function renderProfileForm() {
  dom.profileForm.elements.username.value = state.me.username;
  dom.profileForm.elements.currentPassword.labels[0].textContent = state.mustChangePassword ? "Senha atual (a que você usou para entrar)" : "Senha atual";
}

function renderPunchTable(container, punches, allowDelete) {
  if (!punches.length) {
    container.innerHTML = "<p>Nenhum apontamento encontrado.</p>";
    return;
  }

  container.innerHTML = `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Tipo</th>
            <th>Empresa</th>
            <th>Horário e observação</th>
            <th>Origem</th>
            ${allowDelete ? "<th>Ações</th>" : ""}
          </tr>
        </thead>
        <tbody>
          ${punches.map((punch) => {
            const reverted = !isActivePunch(punch);
            const revertInfo = reverted
              ? `<span class="muted-inline">Revertido em ${escapeHtml(formatDateTime(punch.revertedAt))} por ${escapeHtml(describeUser(punch.revertedBy))}. Motivo: ${escapeHtml(punch.revertReason || "-")}</span>`
              : "";
            return `
            <tr class="${reverted ? "punch-reverted" : ""}">
              <td>${escapeHtml(PUNCH_LABELS[punch.punchType] || punch.punchType)}${isExtraPunch(punch) ? ' <span class="tag tag-extra">Hora extra</span>' : ""}</td>
              <td>${escapeHtml(punch.company || "-")}</td>
              <td>
                <div class="time-note">
                  <strong>${escapeHtml(formatDateTime(punch.timestamp))}</strong>
                  ${punch.notes ? `<span>${escapeHtml(punch.notes)}</span>` : '<span class="muted-inline">Sem observação.</span>'}
                  ${revertInfo}
                </div>
              </td>
              <td>${formatPunchSource(punch.source)}</td>
              ${allowDelete ? `<td>${reverted ? '<span class="tag">Revertido</span>' : isDateClosed(toDateKeyLocal(new Date(punch.timestamp))) ? '<span class="tag">Mês fechado</span>' : `<button class="small-btn small-danger" type="button" data-delete-punch="${escapeHtml(punch.id)}">Reverter</button>`}</td>` : ""}
            </tr>
          `;
          }).join("")}
        </tbody>
      </table>
    </div>
  `;
}

async function onLogin(event) {
  event.preventDefault();

  if (!isAppReady) {
    toast("Carregando o sistema, aguarde um instante...");
    return;
  }

  const submit = dom.loginForm.querySelector('button[type="submit"]');
  const formData = new FormData(dom.loginForm);
  const username = normalizeUsername(formData.get("username"));
  const password = String(formData.get("password") || "");
  if (!username || !password) {
    toast("Informe login e senha.");
    return;
  }

  submit.disabled = true;
  submit.textContent = "Entrando...";
  try {
    await signIn(username, password);
    sessionExpiredNotified = false;
    await startSession();
    dom.loginForm.reset();
    refreshUi();
    toast(state.mustChangePassword ? "Acesso realizado. Defina sua nova senha para continuar." : "Acesso realizado com sucesso.");
  } catch (error) {
    clearAuthSession();
    logEvent("warn", "login_failed", { username, status: error.status, message: error.message });
    toast(error instanceof ApiError ? authErrorMessage(error) : error.message);
  } finally {
    submit.disabled = false;
    submit.textContent = "Entrar";
  }
}

async function logout() {
  const pending = pendingCount();
  if (pending && !window.confirm(`Há ${pending} registro(s) ainda não enviados à nuvem. Eles ficam guardados neste navegador e serão enviados no seu próximo acesso. Sair mesmo assim?`)) {
    return;
  }
  await signOutRemote();
  endSession({ dropCache: true });
}

async function onSaveEmployee(event) {
  event.preventDefault();
  const submit = dom.employeeForm.querySelector('button[type="submit"]');

  try {
    const formData = new FormData(dom.employeeForm);
    const employeeId = String(formData.get("employeeId") || "");
    const name = String(formData.get("name") || "").trim();
    const username = normalizeUsername(formData.get("username"));
    const password = String(formData.get("password") || "");
    const journeyType = String(formData.get("journeyType") || "");
    const department = String(formData.get("department") || "").trim();
    const companies = normalizeCompanies(formData.get("companies"));
    const workSchedule = String(formData.get("workSchedule") || "").trim();
    const expectedHoursWeekly = Array.from({ length: 7 }, (_, i) => Number(String(formData.get(`expectedHours${i}`) || "0").replace(",", ".")) || 0);
    const validFrom = String(formData.get("validFrom") || "");
    const scheduleReason = String(formData.get("scheduleReason") || "").trim();

    if (!name) throw new Error("Informe o nome do colaborador.");
    if (expectedHoursWeekly.some((value) => value < 0 || value > 24)) throw new Error("Horas previstas por dia devem ficar entre 0 e 24.");
    if (!username) throw new Error("Informe o login do colaborador.");
    if (!/^[a-z0-9][a-z0-9._-]{1,39}$/.test(username)) throw new Error("Login inválido: use letras minúsculas, números, ponto, hífen ou sublinhado (sem espaços ou acentos).");
    if (!JOURNEY_TYPES[journeyType]) throw new Error("Selecione um tipo de jornada válido.");
    if (!companies.length) throw new Error("Cadastre pelo menos uma empresa para o colaborador.");
    if (password && password.length < 8) throw new Error("A senha deve ter pelo menos 8 caracteres.");
    ensureUniqueUsername(username, employeeId || null);

    const fields = { name, journeyType, department, companies };
    let payload;
    let scheduleChange = null;
    if (employeeId) {
      const employee = findUserById(employeeId);
      if (!employee || employee.role !== "employee") throw new Error("Colaborador não encontrado.");
      // Jornada não é editada no cadastro: alteração vira nova versão com vigência.
      const baseline = state.employeeFormBaseline || latestSchedule(employee);
      if (!sameWeeklyHours(baseline.expectedHoursWeekly, expectedHoursWeekly) || (baseline.workSchedule || "") !== workSchedule) {
        if (!validFrom) throw new Error("Informe a partir de quando a nova jornada vale.");
        const closedUntil = lastClosedDay();
        if (closedUntil && validFrom <= closedUntil) {
          throw new Error(`A nova jornada precisa começar depois do último mês fechado (${monthLabelShort(monthKeyOf(closedUntil))}).`);
        }
        scheduleChange = { employeeId, validFrom, expectedHoursWeekly, workSchedule, reason: scheduleReason };
      }
      payload = { action: "update", id: employeeId, ...fields, username, ...(password ? { password } : {}) };
    } else {
      if (!password) throw new Error("Informe uma senha inicial com pelo menos 8 caracteres.");
      payload = { action: "create", ...fields, workSchedule, expectedHoursWeekly, username, password };
    }

    submit.disabled = true;
    if (scheduleChange) {
      const created = normalizeSchedule(await apiInsertSchedule(scheduleChange));
      if (created) state.db.schedules.push(created);
      state.employeeFormBaseline = { expectedHoursWeekly, workSchedule }; // nova tentativa não duplica a versão
      logEvent("info", "schedule_version_added", { employeeId, validFrom, weeklyMinutes: weeklyMinutes(expectedHoursWeekly) });
    }
    // Atualização é idempotente (pode repetir); criação não repete para não duplicar conta.
    const saved = normalizeUser(await callAdminUsers(payload, { retries: employeeId ? 2 : 0 }));
    const index = state.db.users.findIndex((user) => user.id === saved.id);
    if (index >= 0) state.db.users[index] = saved;
    else state.db.users.push(saved);
    persistDatabase();
    const scheduleNote = scheduleChange ? ` Nova jornada vale a partir de ${formatDate(scheduleChange.validFrom)}; dias anteriores não mudam.` : "";
    toast(employeeId
      ? (password ? `Colaborador atualizado. A nova senha vale a partir do próximo acesso e deverá ser trocada pelo colaborador.${scheduleNote}` : `Colaborador atualizado.${scheduleNote}`)
      : "Colaborador cadastrado. No primeiro acesso ele deverá trocar a senha inicial.");
    resetEmployeeForm();
    refreshUi();
    showSection("employeesSection");
  } catch (error) {
    toast(error.message);
  } finally {
    submit.disabled = false;
  }
}

function onEmployeeListClick(event) {
  const button = event.target.closest("[data-edit-id]");
  if (!button) return;

  const employee = findUserById(button.dataset.editId);
  if (!employee) {
    toast("Colaborador não encontrado.");
    return;
  }

  dom.employeeForm.elements.employeeId.value = employee.id;
  dom.employeeForm.elements.name.value = employee.name;
  dom.employeeForm.elements.username.value = employee.username;
  dom.employeeForm.elements.password.value = "";
  dom.employeeForm.elements.journeyType.value = employee.journeyType;
  dom.employeeForm.elements.department.value = employee.department;
  dom.employeeForm.elements.companies.value = employee.companies.join(", ");

  // O formulário parte da jornada vigente na data sugerida; mudar horas ou
  // descrição gera uma versão nova a partir da data informada.
  const startDate = defaultScheduleStart();
  const current = scheduleFor(employee, startDate);
  state.employeeFormBaseline = { expectedHoursWeekly: current.expectedHoursWeekly.slice(), workSchedule: current.workSchedule || "" };
  if (dom.employeeForm.elements.workSchedule) dom.employeeForm.elements.workSchedule.value = current.workSchedule || "";
  for (let i = 0; i < 7; i++) {
    if (dom.employeeForm.elements[`expectedHours${i}`]) dom.employeeForm.elements[`expectedHours${i}`].value = current.expectedHoursWeekly[i];
  }
  if (dom.employeeForm.elements.validFrom) {
    dom.employeeForm.elements.validFrom.value = startDate;
    dom.employeeForm.elements.validFrom.min = addDaysKey(lastClosedDay(), 1) || "";
    dom.employeeForm.elements.scheduleReason.value = "";
  }
  if (dom.scheduleVigencyRow) dom.scheduleVigencyRow.classList.remove("hidden");
  renderScheduleHistory(employee);
  showSection("employeesSection");
}

// 1º dia do mês atual, ou o dia seguinte ao último mês fechado, o que vier depois.
function defaultScheduleStart() {
  const monthStart = monthKeyOf(todayKey());
  const afterClosed = addDaysKey(lastClosedDay(), 1);
  return afterClosed && afterClosed > monthStart ? afterClosed : monthStart;
}

function addDaysKey(dateKey, amount) {
  return dateKey ? toDateKeyLocal(addDays(parseDateKey(dateKey), amount)) : null;
}

function formatHoursValue(value) {
  return String(Number(value)).replace(".", ",");
}

function renderScheduleHistory(employee) {
  if (!dom.scheduleHistory) return;
  const versions = schedulesOf(employee.id).slice().reverse();
  if (!versions.length) {
    dom.scheduleHistory.classList.add("hidden");
    dom.scheduleHistory.innerHTML = "";
    return;
  }
  const days = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];
  const today = todayKey();
  dom.scheduleHistory.classList.remove("hidden");
  dom.scheduleHistory.innerHTML = `
    <strong>Histórico de jornada</strong>
    <ul class="schedule-history">
      ${versions.map((version) => {
        const status = version.validFrom > today ? "agendada" : (scheduleFor(employee, today) === version ? "vigente" : "anterior");
        const start = version.validFrom === SCHEDULE_ORIGIN ? "Jornada inicial" : `A partir de ${formatDate(version.validFrom)}`;
        const hours = version.expectedHoursWeekly.map((value, index) => (value ? `${days[index]} ${formatHoursValue(value)}h` : "")).filter(Boolean).join(", ");
        const author = version.createdBy ? ` por ${escapeHtml(describeUser(version.createdBy))}` : "";
        return `<li><span class="tag">${status}</span> <strong>${start}</strong>: ${escapeHtml(hours || "sem horas previstas")} (${formatMinutesClock(weeklyMinutes(version.expectedHoursWeekly))} semanais)`
          + `${version.reason ? `. Motivo: ${escapeHtml(version.reason)}` : ""}${version.createdAt && version.validFrom !== SCHEDULE_ORIGIN ? `. Registrada em ${escapeHtml(formatDateTime(version.createdAt))}${author}` : ""}.</li>`;
      }).join("")}
    </ul>
  `;
}

function resetEmployeeForm() {
  dom.employeeForm.reset();
  dom.employeeForm.elements.employeeId.value = "";
  dom.employeeForm.elements.journeyType.value = "integral";
  dom.employeeForm.elements.companies.value = "";
  if (dom.employeeForm.elements.workSchedule) dom.employeeForm.elements.workSchedule.value = "";
  for (let i = 0; i < 7; i++) {
    if (dom.employeeForm.elements[`expectedHours${i}`]) {
      dom.employeeForm.elements[`expectedHours${i}`].value = (i === 0 || i === 6) ? 0 : 8;
    }
  }
  state.employeeFormBaseline = null;
  if (dom.scheduleVigencyRow) dom.scheduleVigencyRow.classList.add("hidden");
  if (dom.scheduleHistory) {
    dom.scheduleHistory.classList.add("hidden");
    dom.scheduleHistory.innerHTML = "";
  }
}

async function onManualPunch(event) {
  event.preventDefault();

  try {
    const formData = new FormData(dom.manualPunchForm);
    const employeeId = String(formData.get("employeeId") || "");
    const date = String(formData.get("date") || "");
    const time = String(formData.get("time") || "");
    const punchType = String(formData.get("punchType") || "");
    const company = String(formData.get("company") || "").trim();
    const employee = findUserById(employeeId);

    if (!employee || employee.role !== "employee") throw new Error("Colaborador não encontrado.");
    if (!date || !time) throw new Error("Informe data e hora do apontamento.");

    if (!employee.companies.includes(company)) throw new Error("Selecione uma empresa autorizada para o colaborador.");

    const synced = await addPunch(
      {
        employeeId,
        punchType,
        company,
        timestamp: localDateTimeToIso(date, time),
        source: "admin",
      },
      { enforceSequence: false },
    );

    dom.manualPunchForm.elements.time.value = "";
    dom.manualPunchForm.elements.company.value = "";
    refreshUi();
    toast(withSyncNote("Apontamento manual inserido.", synced));
  } catch (error) {
    toast(error.message);
  }
}

async function onExtraPunch(event) {
  event.preventDefault();
  const submit = dom.extraPunchForm.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    const formData = new FormData(dom.extraPunchForm);
    const synced = await addExtraPeriod({
      employeeId: String(formData.get("employeeId") || ""),
      date: String(formData.get("date") || ""),
      startTime: String(formData.get("startTime") || ""),
      endTime: String(formData.get("endTime") || ""),
      company: String(formData.get("company") || "").trim(),
      notes: String(formData.get("notes") || "").trim(),
    });
    dom.extraPunchForm.elements.startTime.value = "";
    dom.extraPunchForm.elements.endTime.value = "";
    dom.extraPunchForm.elements.notes.value = "";
    refreshUi();
    toast(withSyncNote("Período de hora extra lançado.", synced));
  } catch (error) {
    toast(error.message);
  } finally {
    renderExtraDayPreview();
  }
}

function withSyncNote(message, synced) {
  return synced ? message : `${message} Sem confirmação da nuvem: salvo neste navegador e será sincronizado automaticamente.`;
}

function onLoadAdjustments(event) {
  event.preventDefault();
  const formData = new FormData(dom.adjustmentFilterForm);
  state.adjustmentFilters = {
    employeeId: String(formData.get("employeeId") || ""),
    date: String(formData.get("date") || ""),
  };
  renderAdjustmentsFromState();
}

async function onAdjustmentClick(event) {
  const button = event.target.closest("[data-delete-punch]");
  if (!button) return;
  const punch = state.db.punches.find((item) => item.id === button.dataset.deletePunch);
  if (!punch || !isActivePunch(punch)) {
    toast("Apontamento não encontrado ou já revertido.");
    return;
  }
  const scope = isExtraPunch(punch) ? "o período de hora extra inteiro (início e fim)" : "este apontamento";
  const reason = window.prompt(`Informe o motivo para reverter ${scope}. O registro original é mantido para auditoria.`);
  if (reason === null) return;

  try {
    const result = await revertPunch(punch.id, reason, state.me.id);
    refreshUi();
    toast(withSyncNote(result.count > 1 ? "Período de hora extra revertido." : "Apontamento revertido.", result.synced));
  } catch (error) {
    toast(error.message);
  }
}

function onPunchDaySubmit(event) {
  event.preventDefault();
  const date = String(new FormData(dom.punchDayForm).get("date") || "");
  if (!date) {
    toast("Informe a data para consulta.");
    return;
  }
  state.selectedPunchDay = date;
  renderPunchSection();
}

async function onSelfPunch(type) {
  if (!state.me) return;
  if (state.selectedPunchDay !== todayKey()) {
    toast("As batidas automáticas só podem ser feitas na data de hoje.");
    return;
  }

  try {
    const notes = String(dom.punchObservationInput.value || "").trim();
    const punchesToday = getPunchesForDay(state.me.id, todayKey()).filter(isRegularPunch);
    const requiresChoice = ["clock_in", "lunch_in"].includes(type);
    const company = requiresChoice
      ? String(dom.punchCompanySelect.value || "").trim()
      : getCompanyForNextPunch(punchesToday, type);

    if (!state.me.companies.length) throw new Error("Nenhuma empresa foi cadastrada para o seu usuário. Procure o administrador.");
    if (!company || !state.me.companies.includes(company)) throw new Error("Selecione uma empresa autorizada antes de registrar o ponto.");

    const synced = await addPunch(
      {
        employeeId: state.me.id,
        punchType: type,
        company,
        timestamp: nowIso(),
        source: "self",
        notes,
      },
      { enforceSequence: true },
    );

    dom.punchObservationInput.value = "";
    refreshUi();
    showSection("punchSection");
    toast(withSyncNote("Ponto registrado.", synced));
  } catch (error) {
    toast(error.message);
  }
}

async function onUpdateCredentials(event) {
  event.preventDefault();
  const submit = dom.profileForm.querySelector('button[type="submit"]');

  try {
    const formData = new FormData(dom.profileForm);
    const currentPassword = String(formData.get("currentPassword") || "");
    const newPassword = String(formData.get("newPassword") || "");
    const confirmPassword = String(formData.get("confirmPassword") || "");

    if (!currentPassword) throw new Error("Informe a senha atual.");
    if (newPassword.length < 8) throw new Error("A nova senha deve ter pelo menos 8 caracteres.");
    if (newPassword.length > 72) throw new Error("A nova senha deve ter no máximo 72 caracteres.");
    if (newPassword !== confirmPassword) throw new Error("A confirmação não confere com a nova senha.");
    if (newPassword === currentPassword) throw new Error("A nova senha precisa ser diferente da atual.");

    submit.disabled = true;
    try {
      await changeOwnPassword(currentPassword, newPassword);
    } catch (error) {
      if (error instanceof ApiError) {
        const text = `${error.code} ${error.message}`.toLowerCase();
        throw new Error(text.includes("invalid") && text.includes("credential") ? "Senha atual inválida." : authErrorMessage(error));
      }
      throw error;
    }
    const wasForced = state.mustChangePassword;
    state.mustChangePassword = false;
    dom.profileForm.reset();
    refreshUi();
    if (wasForced) showSection("dashboardSection");
    toast("Senha alterada. Use a nova senha nos próximos acessos.");
  } catch (error) {
    toast(error.message);
  } finally {
    submit.disabled = false;
  }
}

function onGenerateReport(event) {
  event.preventDefault();

  try {
    const formData = new FormData(dom.reportForm);
    const employeeId = String(formData.get("employeeId") || "");
    const company = String(formData.get("company") || "").trim();
    const startDate = String(formData.get("startDate") || "");
    const endDate = String(formData.get("endDate") || "");

    if (!employeeId) throw new Error("Selecione um colaborador.");
    if (!startDate || !endDate) throw new Error("Informe o período do relatório.");
    if (startDate > endDate) throw new Error("A data inicial não pode ser maior que a final.");

    const availableCompanies = getReportCompanies(employeeId);
    if (company && !availableCompanies.includes(company)) throw new Error("Selecione uma empresa válida para o colaborador.");

    state.reportFilters = { employeeId, company, startDate, endDate };
    renderReportFromState();
  } catch (error) {
    toast(error.message);
  }
}

function exportBackup() {
  const backup = { ...state.db, exportedAt: nowIso() };
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json;charset=utf-8" });
  downloadBlob(blob, `backup-cartao-ponto-${todayKey()}.json`);
  toast("Backup exportado.");
}

function importBackup(event) {
  const [file] = event.target.files || [];
  if (!file) return;
  if (!state.me || state.me.role !== "admin") {
    event.target.value = "";
    toast("Somente o administrador importa backups.");
    return;
  }
  if (!window.confirm("A importação envia para a nuvem as batidas do arquivo que ainda não existem. Registros existentes não são alterados. Deseja continuar?")) {
    event.target.value = "";
    return;
  }

  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const parsed = JSON.parse(String(reader.result || "{}"));
      const imported = normalizeDatabase(parsed);
      const knownUsers = new Set(state.db.users.map((user) => user.id));
      const existing = new Set(state.db.punches.map((punch) => punch.id));
      const candidates = imported.punches.filter((punch) => !existing.has(punch.id) && knownUsers.has(punch.employeeId));
      const fresh = candidates.filter((punch) => !isDateClosed(toDateKeyLocal(new Date(punch.timestamp))));
      const inClosed = candidates.length - fresh.length;
      const orphans = imported.punches.filter((punch) => !knownUsers.has(punch.employeeId)).length;
      state.db.punches.push(...fresh);
      const synced = await persistPunches(fresh);
      refreshUi();
      const notes = [`${fresh.length} batida(s) nova(s) importada(s).`];
      if (orphans) notes.push(`${orphans} ignorada(s) por pertencer a usuário inexistente.`);
      if (inClosed) notes.push(`${inClosed} ignorada(s) por cair em mês fechado.`);
      if (imported.users.length) notes.push("Cadastros de usuários do arquivo não são importados.");
      toast(withSyncNote(notes.join(" "), synced));
    } catch (error) {
      logEvent("error", "backup_import_failed", { message: error.message });
      toast(`Não foi possível importar o backup. ${error.message || ""}`.trim());
    } finally {
      event.target.value = "";
    }
  };
  reader.readAsText(file, "utf-8");
}

// Conteúdo do CSV do espelho geral (separado do download para ser testável).
function reportCsvText() {
  const netInfo = describeNetBalance(state.report.netBalanceMinutes);
  const rows = [
    ["Relatório de Cartão Ponto (Espelho de Ponto)"],
    [],
    ["Colaborador", state.report.employee.name],
    ["Setor", state.report.employee.department || "Não informado"],
    ["Período", `${formatDate(state.report.startDate)} a ${formatDate(state.report.endDate)}`],
    ["Jornada", JOURNEY_TYPES[state.report.employee.journeyType] ? JOURNEY_TYPES[state.report.employee.journeyType].label : "N/A"],
    ["Situação do período", state.report.closureNote || "Aberto"],
    [],
    ["FECHAMENTO DO PERÍODO"],
    ["Total de Horas Previstas", formatMinutesClock(state.report.expectedMinutes)],
    ["Total de Horas Trabalhadas", formatMinutesClock(state.report.totalWorkedMinutes)],
    ["Total de Horas Extras - Dia Útil (enquadramento padrão, ex.: 50%)", formatMinutesClock(state.report.totalOvertimeWeekdayMinutes)],
    ["Total de Horas Extras - Domingo/Feriado (enquadramento conforme CCT; CLT: 100%)", formatMinutesClock(state.report.totalOvertimeSundayHolidayMinutes)],
    ["Total de Horas Extras (geral)", formatMinutesClock(state.report.totalOvertimeMinutes)],
    ["Total de Horas em Déficit (atrasos, faltas e saídas antecipadas)", formatMinutesClock(state.report.totalMissingMinutes)],
    ["Saldo Líquido (Banco de Horas) = Extras - Déficit", csvSignedClock(state.report.netBalanceMinutes), netInfo.label],
    [],
    [`Tolerância Art. 58, §1º da CLT aplicada em ${state.report.toleranceDays} dia(s): variações diárias de até ${CLT_TOLERANCE_DAILY_MINUTES} minutos na jornada regular não computadas como extra nem déficit.`],
    [`Extras lançadas pelo administrador no período: ${formatMinutesClock(state.report.totalExtraLaunchedMinutes)} (computadas integralmente, sem tolerância).`],
    [],
    ["Data", "Dia", "Tipo", "Empresa", "Entrada", "Saída almoço", "Retorno almoço", "Saída", "Extras lançadas", "Previsto", "Trabalhado", "Extras Dia Útil", "Extras Dom/Feriado", "Déficit", "Tolerância CLT"],
    ...state.report.days.map((day) => [
      formatDate(day.date),
      day.weekDay,
      dayTypeLabel(day),
      day.company || "-",
      day.times.clock_in || "-",
      day.times.lunch_out || "-",
      day.times.lunch_in || "-",
      day.times.clock_out || "-",
      formatExtraSegmentsText(day.extraSegments) || "-",
      formatMinutesClock(day.expectedMinutes),
      formatMinutesClock(day.workedMinutes),
      formatMinutesClock(day.overtimeWeekdayMinutes),
      formatMinutesClock(day.overtimeSundayHolidayMinutes),
      formatMinutesClock(day.missingMinutes),
      day.toleranceApplied ? "Sim" : "-",
    ]),
    ["TOTAIS", "", "", "", "", "", "", "",
      formatMinutesClock(state.report.totalExtraLaunchedMinutes),
      formatMinutesClock(state.report.expectedMinutes),
      formatMinutesClock(state.report.totalWorkedMinutes),
      formatMinutesClock(state.report.totalOvertimeWeekdayMinutes),
      formatMinutesClock(state.report.totalOvertimeSundayHolidayMinutes),
      formatMinutesClock(state.report.totalMissingMinutes),
      "",
    ],
  ];

  return rowsToCsv(rows);
}

function downloadReportCsv() {
  if (!state.report) {
    toast("Gere um relatório antes de exportar.");
    return;
  }
  if (state.report.companyFilter) {
    downloadCompanyReportCsv();
    return;
  }
  const csv = reportCsvText();
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const fileName = `relatorio-${slugify(state.report.employee.name)}-${state.report.startDate}-${state.report.endDate}.csv`;
  downloadBlob(blob, fileName);
  toast("Relatório exportado em CSV.");
}

function companyReportCsvText() {
  const report = state.report;
  const activeDays = report.days.filter((day) => day.companyWorkedMinutes > 0);
  const rows = [
    ["Relatório de Horas por Empresa"],
    [],
    ["Colaborador", report.employee.name],
    ["Setor", report.employee.department || "Não informado"],
    ["Empresa", report.companyFilter],
    ["Período", `${formatDate(report.startDate)} a ${formatDate(report.endDate)}`],
    ["Situação do período", report.closureNote || "Aberto"],
    ["Total de horas trabalhadas", formatMinutesClock(report.totalCompanyWorkedMinutes)],
    [],
    ["Data", "Dia", "Tipo", "Empresa", "Períodos trabalhados", "Horas trabalhadas"],
    ...activeDays.map((day) => [
      formatDate(day.date),
      day.weekDay,
      dayTypeLabel(day),
      report.companyFilter,
      formatCompanySegmentsText(day.companySegments),
      formatMinutesClock(day.companyWorkedMinutes),
    ]),
    ["TOTAL", "", "", report.companyFilter, "", formatMinutesClock(report.totalCompanyWorkedMinutes)],
  ];
  return rowsToCsv(rows);
}

function downloadCompanyReportCsv() {
  const report = state.report;
  const csv = companyReportCsvText();
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const fileName = `relatorio-${slugify(report.employee.name)}-${slugify(report.companyFilter)}-${report.startDate}-${report.endDate}.csv`;
  downloadBlob(blob, fileName);
  toast("Relatório por empresa exportado em CSV.");
}

function buildReport(employee, startDate, endDate, companyFilter = "") {
  const punches = getPunchesForRange(employee.id, startDate, endDate);
  const grouped = groupPunchesByDay(punches);
  // Dias de mês fechado vêm do retrato do fechamento: nem mudança de jornada,
  // feriado ou regra de cálculo posterior altera um espelho já fechado.
  const frozenDays = new Map();
  const closedPeriods = new Set();
  for (let period = monthKeyOf(startDate); period <= monthKeyOf(endDate); ) {
    const closing = activeClosingFor(period);
    const snapshot = snapshotFor(employee.id, closing);
    if (closing) closedPeriods.add(period);
    if (snapshot) snapshot.days.forEach((day) => frozenDays.set(day.date, day));
    const date = parseDateKey(period);
    period = toDateKeyLocal(new Date(date.getFullYear(), date.getMonth() + 1, 1, 12));
  }
  const days = enumerateDates(startDate, endDate).map((dateKey) => (frozenDays.has(dateKey)
    ? { ...frozenDays.get(dateKey), frozen: true }
    : summarizeDay(employee, dateKey, grouped.get(dateKey) || [])));

  const totalOvertimeWeekdayMinutes = days.reduce((total, day) => total + day.overtimeWeekdayMinutes, 0);
  const totalOvertimeSundayHolidayMinutes = days.reduce((total, day) => total + day.overtimeSundayHolidayMinutes, 0);
  const totalOvertimeMinutes = totalOvertimeWeekdayMinutes + totalOvertimeSundayHolidayMinutes;
  const totalMissingMinutes = days.reduce((total, day) => total + day.missingMinutes, 0);
  days.forEach((day) => {
    day.companySegments = companyFilter
      ? day.workSegments.filter((segment) => segment.company === companyFilter)
      : [];
    day.companyWorkedMinutes = day.companySegments.reduce((total, segment) => total + segment.minutes, 0);
  });

  return {
    employee,
    companyFilter,
    startDate,
    endDate,
    expectedMinutes: days.reduce((total, day) => total + day.expectedMinutes, 0),
    totalWorkedMinutes: days.reduce((total, day) => total + day.workedMinutes, 0),
    totalOvertimeMinutes,
    totalOvertimeWeekdayMinutes,
    totalOvertimeSundayHolidayMinutes,
    totalMissingMinutes,
    totalCompanyWorkedMinutes: days.reduce((total, day) => total + day.companyWorkedMinutes, 0),
    totalExtraLaunchedMinutes: days.reduce((total, day) => total + day.extraMinutes, 0),
    // Saldo Líquido (Banco de Horas): Extras - Déficit. Positivo = credor.
    netBalanceMinutes: totalOvertimeMinutes - totalMissingMinutes,
    toleranceDays: days.filter((day) => day.toleranceApplied).length,
    closedPeriods: Array.from(closedPeriods),
    closureNote: closedPeriods.size ? describeReportClosure(startDate, endDate) : "",
    days,
  };
}

function summarizeDay(employee, dateKey, punches) {
  const holiday = holidayName(dateKey);
  // Férias coletivas: dia sem carga prevista (feriado prevalece no rótulo e na classificação).
  const leave = holiday ? null : leaveFor(dateKey);
  const leaveName = leave ? `Férias coletivas${leave.description ? ` (${leave.description})` : ""}` : "";
  const date = parseDateKey(dateKey);
  const dayOfWeek = date.getDay(); // 0 = Domingo, 6 = Sábado
  const schedule = scheduleFor(employee, dateKey);
  const expectedHoursForDay = Number(schedule.expectedHoursWeekly[dayOfWeek]) || 0;
  const baseExpectedMinutes = Math.round(expectedHoursForDay * 60);
  const isWorkDay = !holiday && !leave && baseExpectedMinutes > 0;
  const journey = JOURNEY_TYPES[employee.journeyType];
  const expectedMinutes = holiday || leave ? 0 : baseExpectedMinutes;

  const sortedPunches = punches.filter(isActivePunch).sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  const regularPunches = sortedPunches.filter(isRegularPunch);
  const byType = {};
  regularPunches.forEach((punch) => {
    byType[punch.punchType] = punch;
  });

  let regularWorkedMinutes = 0;
  if (byType.clock_in && byType.clock_out) {
    regularWorkedMinutes = diffMinutes(new Date(byType.clock_in.timestamp), new Date(byType.clock_out.timestamp));
    if (byType.lunch_out && byType.lunch_in) {
      regularWorkedMinutes -= diffMinutes(new Date(byType.lunch_out.timestamp), new Date(byType.lunch_in.timestamp));
    }
    regularWorkedMinutes = Math.max(0, regularWorkedMinutes);
  }
  const extraSegments = buildExtraSegments(sortedPunches);
  const extraMinutes = extraSegments.reduce((total, segment) => total + segment.minutes, 0);
  const workedMinutes = regularWorkedMinutes + extraMinutes;
  const workSegments = [...buildWorkSegments(byType, employee.journeyType), ...extraSegments]
    .sort((a, b) => new Date(a.start) - new Date(b.start));
  const companies = Array.from(new Set(sortedPunches.map((punch) => punch.company).filter(Boolean)));

  const isSunday = dayOfWeek === 0;
  const isFuture = dateKey > todayKey();

  // Saldo bruto do dia (trabalhado total - previsto).
  const rawBalanceMinutes = workedMinutes - expectedMinutes;

  // Tolerância legal (Art. 58, §1º da CLT): variação diária de até 10 minutos
  // na jornada REGULAR não gera hora extra nem déficit. Acima do limite,
  // computa-se a totalidade da variação (Súmula 366 do TST).
  // Extras lançadas pelo administrador são períodos deliberados, não variação
  // de marcação: entram integralmente no saldo, sem tolerância.
  const rawRegularBalanceMinutes = regularWorkedMinutes - expectedMinutes;
  let toleranceApplied = false;
  let effectiveRegularBalanceMinutes = rawRegularBalanceMinutes;
  if (isWorkDay && regularWorkedMinutes > 0 && rawRegularBalanceMinutes !== 0 && Math.abs(rawRegularBalanceMinutes) <= CLT_TOLERANCE_DAILY_MINUTES) {
    effectiveRegularBalanceMinutes = 0;
    toleranceApplied = true;
  }
  const effectiveBalanceMinutes = effectiveRegularBalanceMinutes + extraMinutes;

  // Classificação das horas excedentes — apenas volume de tempo (HH:MM).
  // O enquadramento percentual/financeiro é da contabilidade, conforme CCT:
  // - Dia útil (inclui sábado): enquadramento padrão (ex.: 50%).
  // - Domingo e feriado: coluna separada (CLT prevê 100% ou folga
  //   compensatória; convenção coletiva pode dispor de forma diversa).
  let overtimeWeekdayMinutes = 0;
  let overtimeSundayHolidayMinutes = 0;
  let missingMinutes = 0;

  if (isWorkDay) {
    if (effectiveBalanceMinutes > 0) {
      if (isSunday) overtimeSundayHolidayMinutes = effectiveBalanceMinutes;
      else overtimeWeekdayMinutes = effectiveBalanceMinutes;
    } else if (effectiveBalanceMinutes < 0 && !isFuture) {
      // Dias futuros não geram déficit antecipado em fechamentos parciais.
      missingMinutes = Math.abs(effectiveBalanceMinutes);
    }
  } else if (workedMinutes > 0) {
    if (holiday || isSunday) overtimeSundayHolidayMinutes = workedMinutes;
    else overtimeWeekdayMinutes = workedMinutes;
  }

  const overtimeMinutes = overtimeWeekdayMinutes + overtimeSundayHolidayMinutes;
  const times = {};
  regularPunches.forEach((punch) => {
    times[punch.punchType] = formatTime(new Date(punch.timestamp));
  });

  let status = "default";
  if (isWorkDay) {
    if (effectiveBalanceMinutes >= 0 && workedMinutes > 0) status = "complete";
    else if (workedMinutes > 0) status = "incomplete";
    else if (dateKey < todayKey()) status = "missing";
  }

  return {
    date: dateKey,
    weekDay: WEEKDAY_NAMES[date.getDay()],
    holidayName: holiday,
    leaveName,
    isWorkDay,
    isSunday,
    journeyDescription: journey ? (schedule.workSchedule ? `${journey.label} (${schedule.workSchedule})` : journey.label) : "Jornada não definida",
    scheduleValidFrom: schedule.validFrom,
    expectedMinutes,
    workedMinutes,
    regularWorkedMinutes,
    extraMinutes,
    extraSegments,
    status,
    rawBalanceMinutes,
    balanceMinutes: effectiveBalanceMinutes,
    toleranceApplied,
    overtimeMinutes,
    overtimeWeekdayMinutes,
    overtimeSundayHolidayMinutes,
    missingMinutes,
    company: companies.join(" / "),
    workSegments,
    times,
  };
}

function buildWorkSegments(byType, journeyType) {
  const segments = [];
  if (journeyType === "meio-periodo") {
    addWorkSegment(segments, byType.clock_in, byType.clock_out);
    return segments;
  }

  if (byType.lunch_out && byType.lunch_in) {
    addWorkSegment(segments, byType.clock_in, byType.lunch_out);
    addWorkSegment(segments, byType.lunch_in, byType.clock_out);
  } else {
    addWorkSegment(segments, byType.clock_in, byType.clock_out);
  }
  return segments;
}

function addWorkSegment(segments, startPunch, endPunch) {
  if (!startPunch || !endPunch) return;
  const minutes = diffMinutes(new Date(startPunch.timestamp), new Date(endPunch.timestamp));
  if (minutes <= 0) return;
  segments.push({
    company: startPunch.company || endPunch.company || "",
    start: startPunch.timestamp,
    end: endPunch.timestamp,
    minutes,
    isExtra: false,
    companyMismatch: Boolean(startPunch.company && endPunch.company && startPunch.company !== endPunch.company),
  });
}

// Pareia extra_in/extra_out pelo pairId. Pares incompletos são ignorados no
// cálculo (não há como inferir a duração) e registrados em log.
function buildExtraSegments(dayPunches) {
  const pairs = new Map();
  dayPunches.filter((punch) => isActivePunch(punch) && isExtraPunch(punch)).forEach((punch) => {
    const key = punch.pairId || `orphan-${punch.id}`;
    if (!pairs.has(key)) pairs.set(key, {});
    pairs.get(key)[punch.punchType] = punch;
  });
  const segments = [];
  pairs.forEach((pair, pairId) => {
    if (!pair.extra_in || !pair.extra_out) {
      logEvent("warn", "extra_pair_incomplete", { pairId });
      return;
    }
    const minutes = diffMinutes(new Date(pair.extra_in.timestamp), new Date(pair.extra_out.timestamp));
    if (minutes <= 0) return;
    segments.push({
      company: pair.extra_in.company || pair.extra_out.company || "",
      start: pair.extra_in.timestamp,
      end: pair.extra_out.timestamp,
      minutes,
      isExtra: true,
      pairId,
      notes: pair.extra_in.notes || "",
      companyMismatch: false,
    });
  });
  return segments.sort((a, b) => new Date(a.start) - new Date(b.start));
}

async function addPunch(payload, options = { enforceSequence: false }) {
  const employee = findUserById(payload.employeeId);
  if (!employee) throw new Error("Usuário não encontrado.");
  if (!payload.company || !employee.companies.includes(payload.company)) {
    throw new Error("Empresa ausente ou não autorizada para o colaborador.");
  }
  if (!REGULAR_PUNCH_VALUES.has(payload.punchType)) throw new Error("Tipo de batida inválido.");

  const dateKey = toDateKeyLocal(new Date(payload.timestamp));
  assertDateOpen(dateKey);
  await refreshDayFromCloud(payload.employeeId, dateKey);
  const punches = getPunchesForDay(payload.employeeId, dateKey).filter(isRegularPunch);
  const expectedPunchesList = getExpectedPunches(employee.journeyType);

  if (punches.length >= expectedPunchesList.length) {
    throw new Error(`Este dia já possui o limite de batidas registradas (${expectedPunchesList.length}).`);
  }
  if (punches.some((item) => item.punchType === payload.punchType)) {
    throw new Error(`Já existe uma batida do tipo ${PUNCH_LABELS[payload.punchType]} nesta data.`);
  }

  if (options.enforceSequence) {
    const expected = expectedPunchesList[punches.length]?.value;
    if (payload.punchType !== expected) {
      const nextLabel = expectedPunchesList[punches.length]?.label || "nenhuma";
      throw new Error(`Sequência inválida. Próxima batida esperada: ${nextLabel}.`);
    }
  }

  const newPunch = buildPunchRecord(payload);
  state.db.punches.push(newPunch);
  return persistPunches([newPunch]);
}

function buildPunchRecord(payload) {
  return {
    id: makeId(),
    employeeId: payload.employeeId,
    punchType: payload.punchType,
    company: payload.company || "",
    timestamp: payload.timestamp,
    source: payload.source || "self",
    notes: payload.notes || "",
    createdAt: nowIso(),
    pairId: payload.pairId || null,
    revertedAt: null,
    revertedBy: null,
    revertReason: null,
  };
}

function isRegularJourneyClosed(dayPunches) {
  return dayPunches.some((punch) => isActivePunch(punch) && punch.punchType === "clock_out");
}

// Valida um período de hora extra sem alterar o estado. Retorna os instantes ISO.
function validateExtraPeriod({ employeeId, date, startTime, endTime, company, notes }, now = new Date()) {
  const employee = findUserById(employeeId);
  if (!employee || employee.role !== "employee") throw new Error("Colaborador não encontrado.");
  if (!date || !startTime || !endTime) throw new Error("Informe data, horário de início e horário de fim das extras.");
  assertDateOpen(date);
  if (!company || !employee.companies.includes(company)) throw new Error("Selecione uma empresa autorizada para o colaborador.");
  if (!notes) throw new Error("Informe a justificativa do lançamento de horas extras.");

  const startIso = localDateTimeToIso(date, startTime);
  const endIso = localDateTimeToIso(date, endTime);
  const start = new Date(startIso);
  const end = new Date(endIso);
  if (!(end > start)) throw new Error("O horário de fim deve ser posterior ao de início, no mesmo dia. Períodos que cruzam a meia-noite devem ser lançados em dois dias.");
  if (end > now) throw new Error("Não é possível lançar horas extras em horário futuro.");

  const dayPunches = getPunchesForDay(employeeId, date);
  if (!isRegularJourneyClosed(dayPunches)) {
    throw new Error("A jornada regular deste dia ainda não foi fechada (saída não registrada). Lance as batidas regulares antes das extras.");
  }

  const occupied = summarizeDay(employee, date, dayPunches).workSegments;
  const conflict = occupied.find((segment) => start < new Date(segment.end) && end > new Date(segment.start));
  if (conflict) {
    const label = conflict.isExtra ? "outra hora extra já lançada" : "a jornada regular";
    throw new Error(`O período sobrepõe ${label} (${formatTime(new Date(conflict.start))}-${formatTime(new Date(conflict.end))}).`);
  }
  return { employee, startIso, endIso };
}

async function addExtraPeriod(input) {
  if (state.me && state.me.role !== "admin") throw new Error("Somente o administrador pode lançar horas extras.");
  await refreshDayFromCloud(input.employeeId, input.date);
  const { startIso, endIso } = validateExtraPeriod(input);
  const pairId = makeId();
  const base = { employeeId: input.employeeId, company: input.company, source: "admin", notes: input.notes, pairId };
  const records = [
    buildPunchRecord({ ...base, punchType: "extra_in", timestamp: startIso }),
    buildPunchRecord({ ...base, punchType: "extra_out", timestamp: endIso }),
  ];
  state.db.punches.push(...records);
  logEvent("info", "extra_period_added", { employeeId: input.employeeId, date: input.date, pairId, minutes: diffMinutes(new Date(startIso), new Date(endIso)) });
  return persistPunches(records);
}

// Reversão com trilha de auditoria (Portaria MTP 671/2021): o registro original
// é preservado e marcado como revertido. Extras revertem o par inteiro.
async function revertPunch(punchId, reason, actorId) {
  const cleanReason = String(reason || "").trim();
  if (!cleanReason) throw new Error("Informe o motivo da reversão.");
  const punch = state.db.punches.find((item) => item.id === punchId);
  if (!punch || !isActivePunch(punch)) throw new Error("Apontamento não encontrado ou já revertido.");
  assertDateOpen(toDateKeyLocal(new Date(punch.timestamp)));

  const targets = isExtraPunch(punch) && punch.pairId
    ? state.db.punches.filter((item) => item.pairId === punch.pairId && isActivePunch(item))
    : [punch];
  const revertedAt = nowIso();
  targets.forEach((item) => {
    item.revertedAt = revertedAt;
    item.revertedBy = actorId || null;
    item.revertReason = cleanReason;
  });
  logEvent("info", "punch_reverted", { punchIds: targets.map((item) => item.id), actorId });
  const synced = await persistRevert(targets);
  return { count: targets.length, synced };
}

function getEmployees() {
  return state.db.users
    .filter((user) => user.role === "employee" && user.isActive)
    .sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
}

function getPunchesForDay(employeeId, dateKey, { includeReverted = false } = {}) {
  return state.db.punches
    .filter((punch) => (includeReverted || isActivePunch(punch))
      && punch.employeeId === employeeId && toDateKeyLocal(new Date(punch.timestamp)) === dateKey)
    .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
}

function getPunchesForRange(employeeId, startDate, endDate) {
  return activePunches()
    .filter((punch) => {
      const dateKey = toDateKeyLocal(new Date(punch.timestamp));
      return punch.employeeId === employeeId && dateKey >= startDate && dateKey <= endDate;
    })
    .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
}

function groupPunchesByDay(punches) {
  const grouped = new Map();
  punches.forEach((punch) => {
    const dateKey = toDateKeyLocal(new Date(punch.timestamp));
    if (!grouped.has(dateKey)) grouped.set(dateKey, []);
    grouped.get(dateKey).push(punch);
  });
  return grouped;
}

function ensureUniqueUsername(username, currentUserId = null) {
  const exists = state.db.users.some((user) => user.username === username && user.id !== currentUserId);
  if (exists) throw new Error("Este login já está em uso.");
}

function normalizeCompanies(value) {
  const entries = Array.isArray(value) ? value : String(value || "").split(",");
  return Array.from(new Set(entries.map((company) => String(company).trim()).filter(Boolean)));
}

function syncSessionUser() {
  if (!state.me) return;
  const freshUser = findUserById(state.me.id);
  if (freshUser) state.me = freshUser;
}

function renderStorageBadge() {
  if (!dom.storageBadge) return;
  const pending = pendingCount();
  const cloud = state.cloudStatus === "online" ? "nuvem conectada" : state.cloudStatus === "offline" ? "nuvem indisponível" : "verificando nuvem";
  dom.storageBadge.textContent = `${state.db.users.length} usuário(s) • ${activePunches().length} registro(s) • ${cloud}${pending ? ` • ${pending} pendente(s) de sincronização` : ""}`;
  const rejected = outbox.rejected.length;
  if (rejected) dom.storageBadge.textContent += ` • ${rejected} recusado(s) pelo servidor`;
  dom.storageBadge.title = [
    outbox.lastError ? `Última falha de sincronização: ${outbox.lastError}` : "",
    rejected ? `Recusados: ${outbox.rejected.slice(-3).map((item) => item.message).join(" | ")}` : "",
  ].filter(Boolean).join("\n");
  if (dom.storageBadge.dataset) {
    dom.storageBadge.dataset.status = state.cloudStatus;
    dom.storageBadge.dataset.pending = String(pending > 0);
  }
}

function updateClock() {
  const now = new Date();
  dom.clockBadge.textContent = now.toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "medium" });
  if (dom.authClock) {
    dom.authClock.textContent = now.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    dom.authClock.setAttribute("datetime", now.toISOString());
  }
  if (dom.authDate) {
    dom.authDate.textContent = now.toLocaleDateString("pt-BR", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  }
}

// Carrega o que a sessão pode ver: o RLS do banco entrega tudo ao admin e
// apenas o próprio perfil e as próprias batidas ao colaborador.
async function loadDatabase(profile) {
  const correlationId = makeId();
  const startedAt = Date.now();
  const key = `${CACHE_KEY_PREFIX}${profile.id}`;
  try {
    // Tabelas da v8.2: se o banco ainda não tiver a migração (404), o app segue
    // com a jornada do cadastro e sem fechamentos, em vez de cair para offline.
    const optionalTable = (table, options) => apiFetchAll(table, { ...options, correlationId }).catch((error) => {
      if (error.status !== 404) throw error;
      logEvent("warn", "optional_table_missing", { correlationId, table });
      return [];
    });
    // Leituras independentes em paralelo; cada uma pagina internamente.
    const [users, punches, schedules, closings, snapshots, leaves] = await Promise.all([
      apiFetchAll("users", { select: USER_COLUMNS.join(","), order: "id.asc", correlationId }),
      apiFetchAll("punches", { select: PUNCH_COLUMNS.join(","), order: "timestamp.asc,id.asc", correlationId }),
      optionalTable("work_schedules", { select: SCHEDULE_COLUMNS.join(","), order: "validFrom.asc,createdAt.asc,id.asc" }),
      optionalTable("period_closings", { select: CLOSING_COLUMNS.join(","), order: "period.asc,closedAt.asc,id.asc" }),
      optionalTable("period_snapshots", { select: SNAPSHOT_COLUMNS.join(","), order: "closingId.asc,employeeId.asc" }),
      optionalTable("collective_leaves", { select: LEAVE_COLUMNS.join(","), order: "startDate.asc,createdAt.asc,id.asc" }),
    ]);
    state.cloudStatus = "online";
    logEvent("info", "database_loaded", { correlationId, users: users.length, punches: punches.length, schedules: schedules.length, closings: closings.length, elapsedMs: Date.now() - startedAt });
    const database = mergePendingInto(normalizeDatabase({ users, punches, schedules, closings, snapshots, leaves }));
    writeCache(key, profile, database);
    return database;
  } catch (error) {
    if (error.code === "session_expired") throw error;
    state.cloudStatus = "offline";
    logEvent("error", "database_load_failed", { correlationId, message: error.message, elapsedMs: Date.now() - startedAt });
    toast("Nuvem indisponível. Exibindo a última cópia salva neste navegador; novas batidas serão sincronizadas depois.");
    const cached = readJson(key);
    const database = cached && cached.db ? normalizeDatabase(cached.db) : createEmptyDatabase();
    if (!database.users.some((user) => user.id === profile.id)) database.users.push(profile);
    return mergePendingInto(database);
  }
}

function writeCache(key, profile, database) {
  try {
    localStorage.setItem(key, JSON.stringify({ me: profile, db: database }));
  } catch (error) {
    logEvent("warn", "local_cache_write_failed", { message: error.message }); // cota cheia não derruba o app
  }
}

function normalizeDatabase(data) {
  const database = createEmptyDatabase();
  if (!data || typeof data !== "object") return database;

  database.users = Array.isArray(data.users) ? data.users.map(normalizeUser).filter(Boolean) : [];
  database.punches = Array.isArray(data.punches) ? data.punches.map(normalizePunch).filter(Boolean) : [];
  database.schedules = Array.isArray(data.schedules) ? data.schedules.map(normalizeSchedule).filter(Boolean) : [];
  database.closings = Array.isArray(data.closings) ? data.closings.map(normalizeClosing).filter(Boolean) : [];
  database.leaves = Array.isArray(data.leaves) ? data.leaves.map(normalizeLeave).filter(Boolean) : [];
  database.snapshots = Array.isArray(data.snapshots) ? data.snapshots.filter((item) => item && item.closingId && item.employeeId && item.report) : [];
  database.updatedAt = typeof data.updatedAt === "string" ? data.updatedAt : nowIso();
  return database;
}

function normalizeUser(user) {
  if (!user || typeof user !== "object") return null;
  const username = normalizeUsername(user.username || user.login || "");
  if (!username) return null;

  return {
    id: String(user.id || makeId()),
    name: String(user.name || "Usuário"),
    username,
    role: ["admin", "employee"].includes(user.role) ? user.role : "employee",
    journeyType: ["integral", "meio-periodo"].includes(user.journeyType) ? user.journeyType : "integral",
    department: String(user.department || ""),
    companies: normalizeCompanies(user.companies),
    workSchedule: String(user.workSchedule || ""),
    expectedHoursWeekly: Array.isArray(user.expectedHoursWeekly) ? user.expectedHoursWeekly.map(Number) : 
      (user.expectedHours !== undefined 
        ? [0, Number(user.expectedHours), Number(user.expectedHours), Number(user.expectedHours), Number(user.expectedHours), Number(user.expectedHours), 0] 
        : (user.journeyType === "meio-periodo" ? [0, 4, 4, 4, 4, 4, 0] : [0, 8, 8, 8, 8, 8, 0])
      ),
    isActive: typeof user.isActive === "boolean" ? user.isActive : true,
    createdAt: String(user.createdAt || user.created_at || nowIso()),
    updatedAt: String(user.updatedAt || user.updated_at || nowIso()),
    authId: user.authId ? String(user.authId) : null,
  };
}

function normalizePunch(punch) {
  if (!punch || typeof punch !== "object") return null;
  if (!punch.employeeId && !punch.employee_id) return null;

  return {
    id: String(punch.id || makeId()),
    employeeId: String(punch.employeeId || punch.employee_id),
    punchType: String(punch.punchType || punch.punch_type || ""),
    company: String(punch.company || ""),
    timestamp: String(punch.timestamp || nowIso()),
    source: String(punch.source || "self"),
    notes: String(punch.notes || ""),
    createdAt: String(punch.createdAt || punch.created_at || nowIso()),
    pairId: punch.pairId ? String(punch.pairId) : null,
    revertedAt: punch.revertedAt ? String(punch.revertedAt) : null,
    revertedBy: punch.revertedBy ? String(punch.revertedBy) : null,
    revertReason: punch.revertReason ? String(punch.revertReason) : null,
  };
}

function normalizeSchedule(row) {
  if (!row || !row.employeeId || !row.validFrom) return null;
  const hours = Array.isArray(row.expectedHoursWeekly) ? row.expectedHoursWeekly.map(Number) : [];
  if (hours.length !== 7 || hours.some((value) => !Number.isFinite(value) || value < 0 || value > 24)) return null;
  return {
    id: String(row.id || makeId()),
    employeeId: String(row.employeeId),
    validFrom: String(row.validFrom).slice(0, 10),
    expectedHoursWeekly: hours,
    workSchedule: String(row.workSchedule || ""),
    reason: String(row.reason || ""),
    createdAt: String(row.createdAt || nowIso()),
    createdBy: row.createdBy ? String(row.createdBy) : null,
  };
}

function normalizeLeave(row) {
  if (!row || !row.id || !row.startDate || !row.endDate) return null;
  return {
    id: String(row.id),
    startDate: String(row.startDate).slice(0, 10),
    endDate: String(row.endDate).slice(0, 10),
    description: String(row.description || ""),
    createdAt: String(row.createdAt || ""),
    createdBy: row.createdBy ? String(row.createdBy) : null,
    revokedAt: row.revokedAt ? String(row.revokedAt) : null,
    revokedBy: row.revokedBy ? String(row.revokedBy) : null,
    revokeReason: row.revokeReason ? String(row.revokeReason) : null,
  };
}

function normalizeClosing(row) {
  if (!row || !row.id || !row.period) return null;
  return {
    id: String(row.id),
    period: String(row.period).slice(0, 10),
    mode: row.mode === "auto" ? "auto" : "manual",
    closedAt: String(row.closedAt || ""),
    closedBy: row.closedBy ? String(row.closedBy) : null,
    reopenedAt: row.reopenedAt ? String(row.reopenedAt) : null,
    reopenedBy: row.reopenedBy ? String(row.reopenedBy) : null,
    reopenReason: row.reopenReason ? String(row.reopenReason) : null,
  };
}

function createEmptyDatabase() {
  return { version: 3, users: [], punches: [], schedules: [], closings: [], snapshots: [], leaves: [], updatedAt: nowIso() };
}

function persistDatabase() {
  state.db.updatedAt = nowIso();
  if (state.me) writeCache(cacheKey(), state.me, state.db);
  renderStorageBadge();
}

function findUserById(userId) {
  return state.db.users.find((user) => user.id === userId) || null;
}

function upcomingHolidays(limit = 6) {
  const today = todayKey();
  const currentYear = parseDateKey(today).getFullYear();
  const items = [...brazilianHolidays(currentYear), ...brazilianHolidays(currentYear + 1)];
  return items.filter((holiday) => holiday.date >= today).slice(0, limit);
}

function brazilianHolidays(year) {
  const easter = calculateEaster(year);
  return [
    { date: toDateKeyLocal(new Date(year, 0, 1, 12)), name: "Confraternização Universal" },
    { date: toDateKeyLocal(addDays(easter, -47)), name: "Carnaval" },
    { date: toDateKeyLocal(addDays(easter, -2)), name: "Sexta-feira Santa" },
    { date: toDateKeyLocal(new Date(year, 3, 21, 12)), name: "Tiradentes" },
    { date: toDateKeyLocal(new Date(year, 4, 1, 12)), name: "Dia do Trabalho" },
    { date: toDateKeyLocal(addDays(easter, 60)), name: "Corpus Christi" },
    { date: toDateKeyLocal(new Date(year, 7, 4, 12)), name: "Aniversário de Brusque" },
    { date: toDateKeyLocal(new Date(year, 8, 7, 12)), name: "Independência do Brasil" },
    { date: toDateKeyLocal(new Date(year, 9, 12, 12)), name: "Nossa Senhora Aparecida" },
    { date: toDateKeyLocal(new Date(year, 10, 2, 12)), name: "Finados" },
    { date: toDateKeyLocal(new Date(year, 10, 15, 12)), name: "Proclamação da República" },
    { date: toDateKeyLocal(new Date(year, 10, 20, 12)), name: "Dia da Consciência Negra" },
    { date: toDateKeyLocal(new Date(year, 11, 25, 12)), name: "Natal" },
  ].sort((a, b) => a.date.localeCompare(b.date));
}

function holidayName(dateKey) {
  const year = parseDateKey(dateKey).getFullYear();
  const holiday = brazilianHolidays(year).find((holiday) => holiday.date === dateKey);
  return holiday ? holiday.name : "";
}

function calculateEaster(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31) - 1;
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(year, month, day, 12);
}

function enumerateDates(startDate, endDate) {
  const dates = [];
  let current = parseDateKey(startDate);
  const end = parseDateKey(endDate);

  while (current <= end) {
    dates.push(toDateKeyLocal(current));
    current = addDays(current, 1);
  }

  return dates;
}

function currentWeekRange() {
  const today = parseDateKey(todayKey());
  const day = today.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  const start = addDays(today, diff);
  const end = addDays(start, 6);
  return { start: toDateKeyLocal(start), end: toDateKeyLocal(end) };
}

function diffMinutes(start, end) {
  return Math.max(0, Math.round((end.getTime() - start.getTime()) / 60000));
}

function localDateTimeToIso(dateKey, timeValue) {
  const [hours, minutes] = timeValue.split(":").map(Number);
  const date = parseDateKey(dateKey);
  date.setHours(hours, minutes, 0, 0);
  return date.toISOString();
}

function timeToMinutes(value) {
  const [hours, minutes] = String(value).split(":").map(Number);
  return hours * 60 + minutes;
}

function currentMonthRange() {
  const today = parseDateKey(todayKey());
  const start = new Date(today.getFullYear(), today.getMonth(), 1, 12);
  const end = new Date(today.getFullYear(), today.getMonth() + 1, 0, 12);
  return { start: toDateKeyLocal(start), end: toDateKeyLocal(end) };
}

function monthLabel(dateKey) {
  return parseDateKey(dateKey).toLocaleDateString("pt-BR", {
    month: "long",
    year: "numeric",
  });
}

function formatDate(dateKey) {
  return parseDateKey(dateKey).toLocaleDateString("pt-BR", { timeZone: "UTC" });
}

function formatDateTime(isoString) {
  return new Date(isoString).toLocaleString("pt-BR");
}

function formatTime(date) {
  return date.toLocaleTimeString("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatMinutesClock(totalMinutes) {
  const safe = Math.max(0, Math.round(totalMinutes || 0));
  const hours = Math.floor(safe / 60);
  const minutes = safe % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

function formatPunchSource(source) {
  return source === "admin" ? "Ajuste manual" : "Registro próprio";
}

// Formata minutos com sinal (ex.: +02:30 / -01:15). Usado para saldos.
function formatMinutesSigned(totalMinutes) {
  const value = Math.round(totalMinutes || 0);
  const sign = value < 0 ? "-" : "+";
  return `${sign}${formatMinutesClock(Math.abs(value))}`;
}

// Classifica o saldo líquido do banco de horas (somente tempo).
function describeNetBalance(netMinutes) {
  const value = Math.round(netMinutes || 0);
  if (value > 0) return { key: "credor", label: "Colaborador CREDOR (saldo positivo)" };
  if (value < 0) return { key: "devedor", label: "Colaborador DEVEDOR (saldo negativo)" };
  return { key: "zerado", label: "Saldo zerado no período" };
}

// Gera o Espelho de Ponto para impressão (fechamento para contabilidade).
function printReport() {
  if (!state.report) {
    toast("Gere um relatório antes de imprimir.");
    return;
  }
  if (state.report.companyFilter) {
    printCompanyReport();
    return;
  }

  const report = state.report;
  const netInfo = describeNetBalance(report.netBalanceMinutes);
  const journeyLabel = JOURNEY_TYPES[report.employee.journeyType]
    ? JOURNEY_TYPES[report.employee.journeyType].label
    : "N/A";

  const dayRows = report.days.map((day) => `
    <tr>
      <td>${formatDate(day.date)}${day.toleranceApplied ? " §" : ""}</td>
      <td>${day.weekDay}</td>
      <td>${escapeHtml(dayTypeLabel(day, "Trabalho"))}</td>
      <td>${escapeHtml(day.company || "-")}</td>
      <td>${day.times.clock_in || "-"}</td>
      <td>${day.times.lunch_out || "-"}</td>
      <td>${day.times.lunch_in || "-"}</td>
      <td>${day.times.clock_out || "-"}</td>
      <td>${escapeHtml(formatExtraSegmentsText(day.extraSegments) || "-")}</td>
      <td>${formatMinutesClock(day.expectedMinutes)}</td>
      <td>${formatMinutesClock(day.workedMinutes)}</td>
      <td>${formatMinutesClock(day.overtimeWeekdayMinutes)}</td>
      <td>${formatMinutesClock(day.overtimeSundayHolidayMinutes)}</td>
      <td>${formatMinutesClock(day.missingMinutes)}</td>
    </tr>
  `).join("");

  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<title>Espelho de Ponto - ${escapeHtml(report.employee.name)}</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 11px; color: #111; margin: 24px; }
  h1 { font-size: 16px; margin: 0 0 2px; color: #14234b; }
  h2 { font-size: 11px; margin: 0; font-weight: normal; color: #444; }
  .doc-head { display: flex; align-items: center; gap: 18px; padding-bottom: 12px; margin-bottom: 14px; border-bottom: 2px solid #14234b; }
  .doc-logo { height: 46px; width: auto; }
  .header-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 4px 24px; margin-bottom: 14px; }
  .header-grid span { display: block; }
  .header-grid strong { font-size: 12px; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 14px; }
  th, td { border: 1px solid #999; padding: 3px 5px; text-align: center; }
  th { background: #eee; font-size: 10px; }
  tfoot td { background: #f4f4f4; font-weight: bold; }
  .closing { border: 1px solid #999; padding: 10px 12px; margin-bottom: 18px; }
  .closing h3 { margin: 0 0 8px; font-size: 12px; text-transform: uppercase; }
  .closing-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px 18px; }
  .closing-grid div span { display: block; color: #555; font-size: 10px; }
  .closing-grid div strong { font-size: 13px; }
  .net { margin-top: 10px; padding-top: 8px; border-top: 1px dashed #999; font-size: 13px; }
  .legal-note { font-size: 9px; color: #555; margin-bottom: 24px; }
  .signatures { display: grid; grid-template-columns: 1fr 1fr; gap: 48px; margin-top: 48px; }
  .signatures div { border-top: 1px solid #111; text-align: center; padding-top: 4px; font-size: 10px; }
  @media print { body { margin: 8mm; } }
</style>
</head>
<body>
  <header class="doc-head">
    <img src="${brandLogoUrl()}" alt="Inova Soluções" class="doc-logo">
    <div>
      <h1>Espelho de Cartão Ponto</h1>
      <h2>Fechamento de período para conferência e contabilidade. Apuração exclusivamente em carga horária (HH:MM).</h2>
    </div>
  </header>

  <div class="header-grid">
    <span><strong>Colaborador:</strong> ${escapeHtml(report.employee.name)}</span>
    <span><strong>Setor:</strong> ${escapeHtml(report.employee.department || "Não informado")}</span>
    <span><strong>Jornada:</strong> ${journeyLabel}${report.employee.workSchedule ? ` (${escapeHtml(report.employee.workSchedule)})` : ""}</span>
    <span><strong>Período:</strong> ${formatDate(report.startDate)} a ${formatDate(report.endDate)}</span>
    <span><strong>Emissão:</strong> ${new Date().toLocaleString("pt-BR")}</span>
    <span><strong>Situação:</strong> ${escapeHtml(report.closureNote || "Período aberto")}</span>
  </div>

  <table>
    <thead>
      <tr>
        <th>Data</th><th>Dia</th><th>Tipo</th><th>Empresa</th>
        <th>Entrada</th><th>Saída almoço</th><th>Retorno almoço</th><th>Saída</th><th>Extras lançadas</th>
        <th>Previsto</th><th>Trabalhado</th><th>Extras Dia Útil</th><th>Extras Dom/Fer</th><th>Déficit</th>
      </tr>
    </thead>
    <tbody>${dayRows}</tbody>
    <tfoot>
      <tr>
        <td colspan="8">TOTAIS DO PERÍODO</td>
        <td>${formatMinutesClock(report.totalExtraLaunchedMinutes)}</td>
        <td>${formatMinutesClock(report.expectedMinutes)}</td>
        <td>${formatMinutesClock(report.totalWorkedMinutes)}</td>
        <td>${formatMinutesClock(report.totalOvertimeWeekdayMinutes)}</td>
        <td>${formatMinutesClock(report.totalOvertimeSundayHolidayMinutes)}</td>
        <td>${formatMinutesClock(report.totalMissingMinutes)}</td>
      </tr>
    </tfoot>
  </table>

  <div class="closing">
    <h3>Rodapé de Fechamento</h3>
    <div class="closing-grid">
      <div><span>Total de Horas Previstas</span><strong>${formatMinutesClock(report.expectedMinutes)}</strong></div>
      <div><span>Total de Horas Trabalhadas</span><strong>${formatMinutesClock(report.totalWorkedMinutes)}</strong></div>
      <div><span>Total de Horas em Déficit</span><strong>${formatMinutesClock(report.totalMissingMinutes)}</strong></div>
      <div><span>Extras em dia útil (enquadramento padrão, ex.: 50%)</span><strong>${formatMinutesClock(report.totalOvertimeWeekdayMinutes)}</strong></div>
      <div><span>Extras em domingo e feriado (conforme CCT; CLT: 100%)</span><strong>${formatMinutesClock(report.totalOvertimeSundayHolidayMinutes)}</strong></div>
      <div><span>Total de Horas Extras (geral)</span><strong>${formatMinutesClock(report.totalOvertimeMinutes)}</strong></div>
    </div>
    <div class="net">
      <strong>Saldo líquido (banco de horas):</strong> ${formatMinutesSigned(report.netBalanceMinutes)} (${netInfo.label})
    </div>
  </div>

  <p class="legal-note">
    § Tolerância legal (Art. 58, §1º da CLT) aplicada em ${report.toleranceDays} dia(s): variações de até
    ${CLT_TOLERANCE_PER_PUNCH_MINUTES} minutos por marcação, limitadas a ${CLT_TOLERANCE_DAILY_MINUTES} minutos diários,
    não foram computadas como hora extra nem como déficit. Ultrapassado o limite diário, a totalidade da variação foi
    computada (Súmula 366 do TST). A tolerância incide apenas sobre a jornada regular; períodos de hora extra lançados
    pelo administrador (${formatMinutesClock(report.totalExtraLaunchedMinutes)} no período) foram computados integralmente. As colunas de horas extras estão segregadas por natureza do dia para aplicação do
    adicional previsto na convenção coletiva pela contabilidade. Este documento não contém valores financeiros.
  </p>

  <div class="signatures">
    <div>Assinatura do Colaborador</div>
    <div>Assinatura do Empregador / Responsável</div>
  </div>

  <script>window.addEventListener("load", () => window.print());<\/script>
</body>
</html>`;

  const printWindow = window.open("", "_blank");
  if (!printWindow) {
    toast("Permita pop-ups para imprimir o espelho de ponto.");
    return;
  }
  printWindow.document.open();
  printWindow.document.write(html);
  printWindow.document.close();
}

function printCompanyReport() {
  const report = state.report;
  const activeDays = report.days.filter((day) => day.companyWorkedMinutes > 0);
  const rows = activeDays.map((day) => `
    <tr>
      <td>${formatDate(day.date)}</td>
      <td>${day.weekDay}</td>
      <td>${escapeHtml(dayTypeLabel(day))}</td>
      <td>${escapeHtml(report.companyFilter)}</td>
      <td>${formatCompanySegments(day.companySegments)}</td>
      <td>${formatMinutesClock(day.companyWorkedMinutes)}</td>
    </tr>
  `).join("");
  const html = `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8"><title>Horas por Empresa - ${escapeHtml(report.employee.name)}</title>
<style>
*{box-sizing:border-box}body{font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#111;margin:24px}h1{font-size:16px;margin:0 0 3px;color:#14234b}h2{font-size:11px;margin:0;font-weight:normal;color:#444}.doc-head{display:flex;align-items:center;gap:18px;padding-bottom:12px;margin-bottom:14px;border-bottom:2px solid #14234b}.doc-logo{height:46px;width:auto}.header{display:grid;grid-template-columns:1fr 1fr;gap:5px 24px;margin-bottom:14px}table{width:100%;border-collapse:collapse}th,td{border:1px solid #999;padding:5px;text-align:center}th,tfoot td{background:#eee;font-weight:bold}.signatures{display:grid;grid-template-columns:1fr 1fr;gap:48px;margin-top:48px}.signatures div{border-top:1px solid #111;text-align:center;padding-top:4px}@media print{body{margin:8mm}}
</style></head><body>
<header class="doc-head"><img src="${brandLogoUrl()}" alt="Inova Soluções" class="doc-logo"><div><h1>Relatório de Horas por Empresa</h1><h2>Tempo efetivamente trabalhado na empresa selecionada</h2></div></header>
<div class="header"><span><strong>Colaborador:</strong> ${escapeHtml(report.employee.name)}</span><span><strong>Setor:</strong> ${escapeHtml(report.employee.department || "Não informado")}</span><span><strong>Empresa:</strong> ${escapeHtml(report.companyFilter)}</span><span><strong>Período:</strong> ${formatDate(report.startDate)} a ${formatDate(report.endDate)}</span><span><strong>Emissão:</strong> ${new Date().toLocaleString("pt-BR")}</span><span><strong>Situação:</strong> ${escapeHtml(report.closureNote || "Período aberto")}</span></div>
<table><thead><tr><th>Data</th><th>Dia</th><th>Tipo</th><th>Empresa</th><th>Períodos trabalhados</th><th>Horas</th></tr></thead><tbody>${rows || '<tr><td colspan="6">Nenhuma hora encontrada.</td></tr>'}</tbody><tfoot><tr><td colspan="5">TOTAL NA EMPRESA</td><td>${formatMinutesClock(report.totalCompanyWorkedMinutes)}</td></tr></tfoot></table>
<div class="signatures"><div>Assinatura do Colaborador</div><div>Assinatura do Empregador / Responsável</div></div>
<script>window.addEventListener("load",()=>window.print());<\/script></body></html>`;
  const printWindow = window.open("", "_blank");
  if (!printWindow) {
    toast("Permita pop-ups para imprimir o relatório.");
    return;
  }
  printWindow.document.open();
  printWindow.document.write(html);
  printWindow.document.close();
}

// A janela de impressão é um documento em branco: a logo vai embutida (data URL)
// a partir da imagem já carregada na barra lateral, sem depender de rede.
let cachedBrandLogo = "";
function brandLogoUrl() {
  if (cachedBrandLogo) return cachedBrandLogo;
  const source = document.querySelector(".sidebar-logo");
  try {
    if (source && source.complete && source.naturalWidth) {
      const canvas = document.createElement("canvas");
      canvas.width = source.naturalWidth;
      canvas.height = source.naturalHeight;
      canvas.getContext("2d").drawImage(source, 0, 0);
      cachedBrandLogo = canvas.toDataURL("image/png");
      return cachedBrandLogo;
    }
  } catch (error) {
    logEvent("warn", "brand_logo_embed_failed", { message: error.message });
  }
  return new URL("brand/inova-logo.png", window.location.href).href;
}

function describePunchActivity(punch, includeEmployee) {
  const employee = findUserById(punch.employeeId);
  const prefix = includeEmployee && employee ? `${employee.name} • ` : "";
  return `${prefix}${PUNCH_LABELS[punch.punchType] || punch.punchType}`;
}

function slugify(value) {
  return String(value)
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

// BOM UTF-8 para o Excel abrir acentos corretamente (gerado em tempo de execução).
const CSV_BOM = String.fromCharCode(0xfeff);
// Sinal de menos tipográfico: o Excel o trata como texto, então o saldo negativo
// aparece como "−05:29" em vez de virar fórmula (#NOME?).
const CSV_MINUS = String.fromCharCode(0x2212);

function csvSignedClock(totalMinutes) {
  const value = Math.round(totalMinutes || 0);
  return `${value < 0 ? CSV_MINUS : ""}${formatMinutesClock(Math.abs(value))}`;
}

function rowsToCsv(rows) {
  return `${CSV_BOM}${rows.map((row) => row.map(escapeCsvCell).join(";")).join("\r\n")}`;
}

// Proteção contra injeção de fórmula: célula que começa com = + - @ tab ou
// quebra de linha é gravada como texto (apóstrofo na frente). O traço isolado
// das células vazias ("-") continua igual.
function escapeCsvCell(value) {
  let text = String(value !== null && value !== undefined ? value : "");
  if (text !== "-" && /^[=+\-@\t\r\n]/.test(text)) text = `'${text}`;
  return /[;"\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function escapeHtml(value) {
  return String(value !== null && value !== undefined ? value : "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function formatCompanySegmentsText(segments) {
  return segments.map((segment) => {
    const period = `${formatTime(new Date(segment.start))} - ${formatTime(new Date(segment.end))}`;
    if (segment.isExtra) return `${period} (hora extra)`;
    return segment.companyMismatch ? `${period} (empresa divergente no fechamento)` : period;
  }).join(" / ");
}

// Ex.: "18:00-20:00 Empresa B / 21:00-22:00 Empresa A"
function formatExtraSegmentsText(segments) {
  return (segments || [])
    .map((segment) => `${formatTime(new Date(segment.start))}-${formatTime(new Date(segment.end))} ${segment.company}`.trim())
    .join(" / ");
}

function describeUser(userId) {
  const user = userId ? findUserById(userId) : null;
  return user ? user.name : (userId || "usuário não identificado");
}

function formatCompanySegments(segments) {
  return escapeHtml(formatCompanySegmentsText(segments)) || "-";
}

function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function todayKey() {
  return toDateKeyLocal(new Date());
}

function nowIso() {
  return new Date().toISOString();
}

function parseDateKey(dateKey) {
  const [year, month, day] = String(dateKey).split("-").map(Number);
  return new Date(year, month - 1, day, 12);
}

function toDateKeyLocal(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function addDays(date, amount) {
  const next = new Date(date);
  next.setDate(next.getDate() + amount);
  next.setHours(12, 0, 0, 0);
  return next;
}

function normalizeUsername(value) {
  return String(value || "").trim().toLowerCase();
}

function makeId() {
  if (window.crypto && typeof window.crypto.randomUUID === "function") {
    return window.crypto.randomUUID();
  }
  return `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function toast(message) {
  if (!dom.toast) {
    console.log("TOAST:", message);
    return;
  }
  dom.toast.textContent = message;
  dom.toast.classList.remove("hidden");
  clearTimeout(toast.timer);
  toast.timer = window.setTimeout(() => dom.toast.classList.add("hidden"), 3200);
}
