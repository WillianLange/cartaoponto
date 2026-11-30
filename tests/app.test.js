process.env.TZ = "America/Sao_Paulo";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const appPath = path.join(__dirname, "..", "app.js");
const source = fs.readFileSync(appPath, "utf8")
  .replace(/^bootstrap\(\);$/m, "")
  .concat(`
;globalThis.__appTest = {
  state, outbox, buildReport, brazilianHolidays, getReportCompanies, addPunch, addExtraPeriod,
  revertPunch, getNextExpectedPunch, getPunchesForDay, apiFetchAll, apiRequest, flushOutbox,
  pendingCount, renderPunchTable, summarizeDay,
};
`);

function fakeElement() {
  return {
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {},
    querySelector: () => fakeElement(),
    elements: {},
    style: {},
    innerHTML: "",
    textContent: "",
    value: "",
  };
}

const storage = new Map();
const context = {
  console: { ...console, info() {}, warn() {} }, // logs estruturados silenciados no teste
  document: {
    getElementById: () => fakeElement(),
    querySelectorAll: () => [],
    createElement: () => fakeElement(),
    head: { appendChild() {} },
  },
  window: { setTimeout, addEventListener() {} },
  localStorage: {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  },
  setInterval: () => 0,
  setTimeout,
  clearTimeout,
  AbortController,
  URL,
  fetch: null,
};
vm.createContext(context);
vm.runInContext(source, context, { filename: appPath });

const app = context.__appTest;
const { state, buildReport, brazilianHolidays, getReportCompanies } = app;

// --- stubs de rede ---
const okResponse = (body = []) => ({ ok: true, status: 200, json: async () => body, text: async () => "" });
const errorResponse = (status) => ({ ok: false, status, json: async () => ({}), text: async () => `erro ${status}` });
let fetchCalls = [];
function setFetch(handler) {
  fetchCalls = [];
  context.fetch = async (url, init = {}) => {
    fetchCalls.push({ url, method: init.method || "GET" });
    return handler(url, init);
  };
}
setFetch(() => okResponse([]));

const admin = { id: "admin-1", name: "Administrador", role: "admin", companies: [], isActive: true, journeyType: "integral" };
const employee = {
  id: "employee-1",
  name: "Colaborador Teste",
  role: "employee",
  journeyType: "integral",
  department: "Operação",
  companies: ["Empresa A", "Empresa B"],
  expectedHoursWeekly: [0, 8, 8, 8, 8, 8, 0],
  isActive: true,
};
const punch = (id, punchType, company, timestamp, extra = {}) => ({
  id,
  employeeId: employee.id,
  punchType,
  company,
  timestamp: new Date(timestamp).toISOString(),
  source: "self",
  notes: "",
  createdAt: timestamp,
  pairId: null,
  revertedAt: null,
  revertedBy: null,
  revertReason: null,
  ...extra,
});
const regularDay = (date, company = "Empresa A", close = "17:00") => [
  punch(`${date}-1`, "clock_in", company, `${date}T08:00:00-03:00`),
  punch(`${date}-2`, "lunch_out", company, `${date}T12:00:00-03:00`),
  punch(`${date}-3`, "lunch_in", company, `${date}T13:00:00-03:00`),
  punch(`${date}-4`, "clock_out", company, `${date}T${close}:00-03:00`),
];
const extraInput = (date, startTime, endTime, company = "Empresa B") => ({
  employeeId: employee.id, date, startTime, endTime, company, notes: "Parada de máquina",
});

async function run() {
  state.db = { version: 2, users: [admin, employee], punches: [] };
  state.me = admin;
  state.cloudStatus = "online";

  // ===== Regressão: relatório por empresa, feriado e tolerância =====
  state.db.punches = [
    punch("1", "clock_in", "Empresa A", "2026-08-03T08:00:00-03:00"),
    punch("2", "lunch_out", "Empresa A", "2026-08-03T12:00:00-03:00"),
    punch("3", "lunch_in", "Empresa B", "2026-08-03T13:00:00-03:00"),
    punch("4", "clock_out", "Empresa B", "2026-08-03T17:00:00-03:00"),
  ];
  const general = buildReport(employee, "2026-08-03", "2026-08-03");
  const companyA = buildReport(employee, "2026-08-03", "2026-08-03", "Empresa A");
  const companyB = buildReport(employee, "2026-08-03", "2026-08-03", "Empresa B");
  assert.equal(general.totalWorkedMinutes, 480, "o relatório geral deve permanecer com 8 horas");
  assert.equal(companyA.totalCompanyWorkedMinutes, 240, "a manhã deve pertencer à Empresa A");
  assert.equal(companyB.totalCompanyWorkedMinutes, 240, "a tarde deve pertencer à Empresa B");
  assert.equal(companyA.totalCompanyWorkedMinutes + companyB.totalCompanyWorkedMinutes, general.totalWorkedMinutes);
  assert.equal(buildReport(employee, "2026-08-04", "2026-08-04").expectedMinutes, 0, "aniversário de Brusque sem carga prevista");

  state.db.punches = regularDay("2026-08-05", "Empresa A", "17:10");
  assert.equal(buildReport(employee, "2026-08-05", "2026-08-05").totalOvertimeMinutes, 0, "10 min dentro da tolerância");
  state.db.punches[3].timestamp = new Date("2026-08-05T17:11:00-03:00").toISOString();
  assert.equal(buildReport(employee, "2026-08-05", "2026-08-05").totalOvertimeMinutes, 11, "acima do limite computa tudo");

  state.db.punches.push(punch("5", "clock_in", "Empresa Histórica", "2026-08-05T08:00:00-03:00"));
  assert.deepEqual(Array.from(getReportCompanies(employee.id)), ["Empresa A", "Empresa B", "Empresa Histórica"]);
  assert.ok(brazilianHolidays(2026).some((h) => h.date === "2026-08-04" && h.name === "Aniversário de Brusque"));

  // ===== Horas extras lançadas pelo admin =====
  state.db.punches = regularDay("2026-08-10");
  assert.equal(await app.addExtraPeriod(extraInput("2026-08-10", "18:00", "20:00")), true, "sincronização confirmada");
  let report = buildReport(employee, "2026-08-10", "2026-08-10");
  assert.equal(report.totalWorkedMinutes, 600, "8h regulares + 2h extras");
  assert.equal(report.totalOvertimeWeekdayMinutes, 120, "extras em dia útil vão para a coluna Útil");
  assert.equal(report.totalExtraLaunchedMinutes, 120);
  assert.equal(report.days[0].extraSegments[0].company, "Empresa B");
  const extraB = buildReport(employee, "2026-08-10", "2026-08-10", "Empresa B");
  const extraA = buildReport(employee, "2026-08-10", "2026-08-10", "Empresa A");
  assert.equal(extraB.totalCompanyWorkedMinutes, 120, "relatório por empresa inclui a extra");
  assert.equal(extraA.totalCompanyWorkedMinutes + extraB.totalCompanyWorkedMinutes, report.totalWorkedMinutes, "soma por empresa fecha com o geral");
  const pairPunches = state.db.punches.filter((p) => p.punchType.startsWith("extra_"));
  assert.equal(pairPunches.length, 2);
  assert.equal(pairPunches[0].pairId, pairPunches[1].pairId, "início e fim ligados por pairId");
  assert.equal(pairPunches[0].source, "admin");

  assert.equal(app.getNextExpectedPunch(employee, app.getPunchesForDay(employee.id, "2026-08-10")), null, "extras não reabrem a jornada");

  await assert.rejects(app.addExtraPeriod(extraInput("2026-08-10", "16:30", "18:30")), /sobrepõe a jornada regular/);
  await assert.rejects(app.addExtraPeriod(extraInput("2026-08-10", "19:00", "21:00")), /outra hora extra/);
  await assert.rejects(app.addExtraPeriod(extraInput("2026-08-10", "12:30", "12:50", "Empresa X")), /empresa autorizada/);
  await assert.rejects(app.addExtraPeriod({ ...extraInput("2026-08-10", "21:00", "22:00"), notes: "" }), /justificativa/);
  await assert.rejects(app.addExtraPeriod(extraInput("2026-08-10", "22:00", "21:00")), /posterior ao de início/);
  await app.addExtraPeriod(extraInput("2026-08-10", "20:00", "21:00", "Empresa A")); // encostado: permitido
  assert.equal(buildReport(employee, "2026-08-10", "2026-08-10").totalExtraLaunchedMinutes, 180);
  await app.addExtraPeriod(extraInput("2026-08-10", "12:15", "12:45", "Empresa A")); // trabalho no intervalo
  assert.equal(buildReport(employee, "2026-08-10", "2026-08-10").totalWorkedMinutes, 690);

  state.db.punches.push(punch("open-1", "clock_in", "Empresa A", "2026-08-13T08:00:00-03:00"));
  await assert.rejects(app.addExtraPeriod(extraInput("2026-08-13", "18:00", "19:00")), /jornada regular deste dia ainda não foi fechada/);
  state.db.punches.push(
    punch("x-in", "extra_in", "Empresa A", "2026-08-13T06:00:00-03:00", { pairId: "p-x", source: "admin" }),
    punch("x-out", "extra_out", "Empresa A", "2026-08-13T07:00:00-03:00", { pairId: "p-x", source: "admin" }),
  );
  assert.equal(app.getNextExpectedPunch(employee, app.getPunchesForDay(employee.id, "2026-08-13")).value, "lunch_out", "extras não contam na sequência regular");

  state.me = employee;
  await assert.rejects(app.addExtraPeriod(extraInput("2026-08-10", "22:00", "23:00")), /Somente o administrador/);
  state.me = admin;

  // Tolerância incide só na jornada regular; a extra entra integralmente.
  state.db.punches = regularDay("2026-08-11", "Empresa A", "17:08");
  await app.addExtraPeriod(extraInput("2026-08-11", "18:00", "19:00"));
  report = buildReport(employee, "2026-08-11", "2026-08-11");
  assert.equal(report.days[0].toleranceApplied, true);
  assert.equal(report.totalOvertimeMinutes, 60, "8 min tolerados + 60 min de extra = 60 min");

  // Extra compensa déficit no mesmo dia.
  state.db.punches = regularDay("2026-08-12", "Empresa A", "16:00");
  await app.addExtraPeriod(extraInput("2026-08-12", "18:00", "19:00"));
  report = buildReport(employee, "2026-08-12", "2026-08-12");
  assert.equal(report.totalMissingMinutes, 0);
  assert.equal(report.totalOvertimeMinutes, 0);

  // Domingo: tudo vai para Dom/Feriado.
  state.db.punches = [
    punch("s1", "clock_in", "Empresa A", "2026-08-09T08:00:00-03:00", { source: "admin" }),
    punch("s2", "clock_out", "Empresa A", "2026-08-09T12:00:00-03:00", { source: "admin" }),
  ];
  await app.addExtraPeriod(extraInput("2026-08-09", "13:00", "15:00"));
  report = buildReport(employee, "2026-08-09", "2026-08-09");
  assert.equal(report.totalOvertimeSundayHolidayMinutes, 360);
  assert.equal(report.totalOvertimeWeekdayMinutes, 0);

  // ===== Reversão com trilha de auditoria =====
  state.db.punches = regularDay("2026-08-10");
  await app.addExtraPeriod(extraInput("2026-08-10", "18:00", "20:00"));
  const totalBefore = state.db.punches.length;
  const extraIn = state.db.punches.find((p) => p.punchType === "extra_in");
  await assert.rejects(app.revertPunch(extraIn.id, "  ", admin.id), /motivo/);
  const reverted = await app.revertPunch(extraIn.id, "Lançado em duplicidade", admin.id);
  assert.equal(reverted.count, 2, "reverte o par inteiro");
  assert.equal(state.db.punches.length, totalBefore, "nenhum registro é apagado");
  assert.ok(state.db.punches.filter((p) => p.pairId === extraIn.pairId).every((p) => p.revertedAt && p.revertedBy === admin.id));
  assert.equal(buildReport(employee, "2026-08-10", "2026-08-10").totalWorkedMinutes, 480, "revertidos saem do cálculo");
  const regularOut = state.db.punches.find((p) => p.punchType === "clock_out");
  await app.revertPunch(regularOut.id, "Batida errada", admin.id);
  assert.equal(app.getNextExpectedPunch(employee, app.getPunchesForDay(employee.id, "2026-08-10")).value, "clock_out", "batida revertida libera nova marcação");
  assert.equal(app.getPunchesForDay(employee.id, "2026-08-10", { includeReverted: true }).length, 6);

  // ===== Escape de HTML (XSS) =====
  const container = {};
  app.renderPunchTable(container, [punch("xss", "clock_in", "<b>Empresa</b>", "2026-08-10T08:00:00-03:00", { notes: '<img src=x onerror="alert(1)">' })], true);
  assert.ok(!container.innerHTML.includes("<img"), "observação não pode injetar HTML");
  assert.ok(container.innerHTML.includes("&lt;img"));
  assert.ok(!container.innerHTML.includes("<b>Empresa</b>"));

  // ===== Leitura paginada (limite de 1.000 linhas) =====
  const dataset = Array.from({ length: 2500 }, (_, index) => ({ id: `r${index}` }));
  for (const serverCap of [1000, 400]) {
    setFetch((url) => {
      const query = new URL(url).searchParams;
      const offset = Number(query.get("offset"));
      const limit = Math.min(Number(query.get("limit")), serverCap);
      return okResponse(dataset.slice(offset, offset + limit));
    });
    const rows = await app.apiFetchAll("punches", { order: "timestamp.asc,id.asc" });
    assert.equal(rows.length, 2500, `todas as linhas com limite de servidor ${serverCap}`);
    assert.equal(new Set(rows.map((row) => row.id)).size, 2500, "sem repetição entre páginas");
    assert.ok(fetchCalls.every((call) => call.url.includes("order=timestamp.asc,id.asc")), "ordenação estável");
  }

  // ===== Retry, backoff e erros não transitórios =====
  let attempts = 0;
  setFetch(() => (++attempts <= 2 ? errorResponse(503) : okResponse([])));
  await app.apiRequest("punches?select=id");
  assert.equal(attempts, 3, "503 é retentado com backoff");
  setFetch(() => errorResponse(400));
  await assert.rejects(app.apiRequest("punches?select=id"), (error) => error.status === 400 && error.retryable === false);
  assert.equal(fetchCalls.length, 1, "400 não é retentado");

  // ===== Outbox: batida sem rede não se perde =====
  state.db.punches = [];
  state.cloudStatus = "online";
  setFetch(() => { throw new TypeError("Failed to fetch"); });
  const syncedOffline = await app.addPunch({
    employeeId: employee.id, punchType: "clock_in", company: "Empresa A",
    timestamp: new Date("2026-08-14T08:00:00-03:00").toISOString(), source: "admin",
  });
  assert.equal(syncedOffline, false, "sem rede a escrita fica pendente");
  assert.equal(app.pendingCount(), 1);
  assert.equal(state.db.punches.length, 1, "a batida fica registrada localmente");
  assert.ok(JSON.parse(storage.get("inova-ponto-outbox-v1")).punches[state.db.punches[0].id], "pendência persistida");
  clearTimeout(app.outbox.retryTimer);
  app.outbox.retryTimer = null;
  setFetch(() => okResponse([]));
  assert.equal(await app.flushOutbox(), true, "reenvio ao voltar a rede");
  assert.equal(app.pendingCount(), 0);
  const posted = fetchCalls.find((call) => call.method === "POST");
  assert.ok(posted, "upsert enviado ao Supabase");

  clearTimeout(app.outbox.retryTimer);
  console.log("Testes concluídos com sucesso: regressão, horas extras, reversão auditável, XSS, paginação, retry e outbox.");
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
