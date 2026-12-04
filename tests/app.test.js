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
  pendingCount, renderPunchTable, summarizeDay, authState, loadOutbox, signIn, refreshSession,
  getAccessToken, mustChangePassword, loginToEmail, purgeLegacyStorage, adoptLegacyOutbox, persistRevert,
  mergePendingInto, normalizeDatabase, normalizeUser, persistPunches, reportCsvText, companyReportCsvText, escapeCsvCell,
  scheduleFor, buildPeriodSnapshot, isDateClosed, ensureClosingSnapshots, describeCurrentSchedule, employeesForPeriod, dayTypeLabel,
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
const okResponse = (body = []) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
const errorResponse = (status, body = null) => ({ ok: false, status, json: async () => body || {}, text: async () => (body ? JSON.stringify(body) : `erro ${status}`) });
let fetchCalls = [];
function setFetch(handler) {
  fetchCalls = [];
  context.fetch = async (url, init = {}) => {
    fetchCalls.push({ url, method: init.method || "GET", headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null });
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
  const farFuture = Math.floor(Date.now() / 1000) + 3600;
  app.authState.session = { accessToken: "tok-admin", refreshToken: "ref-admin", expiresAt: farFuture, user: { id: "auth-admin" } };
  app.loadOutbox(admin.id);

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
  assert.ok(JSON.parse(storage.get("inova-ponto-outbox-v3:admin-1")).inserts[state.db.punches[0].id], "pendência persistida na fila do próprio usuário");
  clearTimeout(app.outbox.retryTimer);
  app.outbox.retryTimer = null;
  setFetch(() => okResponse([]));
  assert.equal(await app.flushOutbox(), true, "reenvio ao voltar a rede");
  assert.equal(app.pendingCount(), 0);
  const posted = fetchCalls.find((call) => call.method === "POST");
  assert.ok(posted, "inserção enviada ao Supabase");
  assert.equal(posted.headers.Prefer, "resolution=ignore-duplicates,return=minimal", "inserção idempotente sem exigir UPDATE (RLS do colaborador)");
  assert.equal(posted.headers.Authorization, "Bearer tok-admin", "requisição autenticada com o token da sessão");
  assert.ok(!("receivedAt" in posted.body[0]), "carimbo do servidor não é enviado pelo cliente");

  // ===== CSV: saldo legível no Excel e proteção contra injeção de fórmula =====
  const csvCells = (csv) => csv.replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), "").split("\r\n").map((line) => line.split(";"));
  const formulaStart = /^"?[=+\-@\t\r\n]/;
  state.db.punches = [
    ...regularDay("2026-08-17", "=HYPERLINK(\"http://x\")", "16:00").map((p) => ({ ...p, notes: "+cmd|' /C calc'!A0" })),
  ];
  employee.companies.push("=HYPERLINK(\"http://x\")");
  state.report = buildReport(employee, "2026-08-17", "2026-08-17");
  let cells = csvCells(app.reportCsvText());
  const saldo = cells.find((row) => row[0].startsWith("Saldo Líquido"));
  assert.equal(saldo[1], `${String.fromCharCode(0x2212)}01:00`, "saldo negativo com sinal tipográfico, sem virar fórmula");
  assert.equal(saldo[2], "Colaborador DEVEDOR (saldo negativo)", "situação em coluna própria");
  const risky = cells.flat().filter((cell) => cell !== "-" && formulaStart.test(cell));
  assert.deepEqual(risky, [], "nenhuma célula começa com caractere de fórmula");
  assert.ok(cells.flat().includes(`"'=HYPERLINK(""http://x"")"`), "empresa iniciada por = vira texto");

  state.db.punches = regularDay("2026-08-17", "Empresa A", "18:30");
  state.report = buildReport(employee, "2026-08-17", "2026-08-17");
  cells = csvCells(app.reportCsvText());
  const saldoPositivo = cells.find((row) => row[0].startsWith("Saldo Líquido"));
  assert.equal(saldoPositivo[1], "01:30", "saldo positivo sem sinal");
  assert.equal(saldoPositivo[2], "Colaborador CREDOR (saldo positivo)");

  state.db.punches = regularDay("2026-08-17", "=HYPERLINK(\"http://x\")");
  state.report = buildReport(employee, "2026-08-17", "2026-08-17", "=HYPERLINK(\"http://x\")");
  assert.deepEqual(csvCells(app.companyReportCsvText()).flat().filter((cell) => cell !== "-" && formulaStart.test(cell)), [], "relatório por empresa também protegido");
  assert.equal(app.escapeCsvCell("-"), "-", "traço das células vazias continua igual");
  assert.equal(app.escapeCsvCell("@SUM(A1)"), "'@SUM(A1)");
  employee.companies.pop();
  state.report = null;

  // ===== v8.2: jornada com vigência =====
  const willian = { ...employee, id: "wl", name: "Willian", companies: ["Empresa A"], expectedHoursWeekly: [0, 9, 9, 9, 9, 8, 0] };
  const sched = (id, validFrom, hours, createdAt = "2026-12-04T10:00:00.000Z") => ({ id, employeeId: "wl", validFrom, expectedHoursWeekly: hours, workSchedule: "", reason: "", createdAt, createdBy: "admin-1" });
  const wlDay = (date, close) => regularDay(date, "Empresa A", close).map((p) => ({ ...p, id: `wl-${p.id}`, employeeId: "wl" }));
  state.db = { version: 3, users: [admin, employee, willian], punches: [], schedules: [], closings: [], snapshots: [] };
  state.db.punches = [...wlDay("2026-11-30", "18:00"), ...wlDay("2026-12-01", "18:00")];
  assert.equal(buildReport(willian, "2026-11-30", "2026-11-30").expectedMinutes, 540, "sem histórico usa a carga do cadastro");
  state.db.schedules = [
    sched("s0", "2000-01-01", [0, 9, 9, 9, 9, 8, 0], "2026-12-01T00:00:00.000Z"),
    sched("s1", "2026-12-01", [0, 8.5, 8.5, 8.5, 8.5, 8, 0]),
  ];
  report = buildReport(willian, "2026-11-30", "2026-12-04");
  assert.equal(report.days[0].expectedMinutes, 540, "30/11 segue a jornada antiga (9h)");
  assert.equal(report.days[1].expectedMinutes, 510, "01/12 usa a nova jornada (8h30)");
  assert.equal(report.days[4].expectedMinutes, 480, "sexta com 8h");
  assert.equal(report.expectedMinutes, 540 + 510 * 3 + 480, "relatório que cruza vigências usa a jornada de cada dia");
  assert.equal(report.days[0].overtimeMinutes, 0, "9h trabalhadas em novembro: sem extra");
  assert.equal(report.days[1].overtimeMinutes, 30, "9h trabalhadas em dezembro: 30 min de extra");
  state.db.schedules.push(sched("s2", "2026-12-01", [0, 8.4, 8.4, 8.4, 8.4, 8.4, 0], "2026-12-04T11:00:00.000Z"));
  assert.equal(app.scheduleFor(willian, "2026-12-02").id, "s2", "na mesma data, a versão mais recente prevalece");
  assert.equal(buildReport(willian, "2026-12-02", "2026-12-02").expectedMinutes, 504, "8,4h = 8h24 sem erro de arredondamento");
  state.db.schedules.pop();
  state.db.schedules.push(sched("s3", "2027-12-16", [0, 8, 8, 8, 8, 8, 0]));
  assert.match(app.describeCurrentSchedule(willian), /Nova jornada a partir de 16\/12\/2027/, "mudança futura agendada aparece no cadastro");
  state.db.schedules.pop();

  // ===== v8.2: férias coletivas =====
  state.db.leaves = [{ id: "lv1", startDate: "2026-12-19", endDate: "2027-01-04", description: "Recesso", createdAt: "x", revokedAt: null }];
  state.db.punches.push(...wlDay("2026-12-21", "17:00"));
  report = buildReport(willian, "2026-12-18", "2026-12-25");
  assert.equal(report.days[0].expectedMinutes, 480, "18/12 (sexta) segue a jornada");
  assert.equal(report.days[0].leaveName, "", "18/12 fora das férias");
  assert.equal(report.days[3].expectedMinutes, 0, "21/12 sem carga prevista nas férias");
  assert.equal(report.days[3].isWorkDay, false);
  assert.equal(report.days[3].leaveName, "Férias coletivas (Recesso)");
  assert.equal(report.days[3].overtimeWeekdayMinutes, 480, "trabalho durante as férias entra como extra");
  assert.equal(report.days[4].missingMinutes, 0, "férias não geram déficit");
  assert.equal(app.dayTypeLabel(report.days[4]), "Férias coletivas (Recesso)");
  assert.equal(app.dayTypeLabel(report.days[7]), "Natal", "feriado prevalece no rótulo");
  assert.equal(report.expectedMinutes, 480, "semana com férias: só 18/12 previsto");
  state.db.leaves[0].revokedAt = "2026-12-05T10:00:00.000Z";
  assert.equal(buildReport(willian, "2026-12-22", "2026-12-22").expectedMinutes, 510, "férias revogadas: dia volta a ter carga");
  state.db.leaves = [];
  state.db.punches = state.db.punches.filter((p) => !p.id.startsWith("wl-2026-12-21"));

  // ===== v8.2: fechamento de período =====
  state.db.closings = [{ id: "c-nov", period: "2026-11-01", mode: "manual", closedAt: "2026-12-04T12:00:00.000Z", closedBy: "admin-1", reopenedAt: null }];
  assert.equal(app.isDateClosed("2026-11-30"), true);
  assert.equal(app.isDateClosed("2026-12-01"), false);
  const novLive = buildReport(willian, "2026-11-01", "2026-11-30");
  assert.ok(novLive.closureNote.includes("11/2026") && novLive.closureNote.includes("Administrador"), "relatório informa o fechamento");
  assert.deepEqual(Array.from(app.employeesForPeriod("2026-11-01").map((u) => u.id)).sort(), ["employee-1", "wl"], "retrato cobre colaboradores ativos");
  state.db.snapshots = [{ closingId: "c-nov", employeeId: "wl", report: JSON.parse(JSON.stringify(app.buildPeriodSnapshot(willian, "2026-11-01"))) }];
  // Depois do fechamento, registros e jornada mudam (ex.: dado antigo em cache): o espelho não muda.
  state.db.punches.push(punch("wl-tarde", "extra_in", "Empresa A", "2026-11-30T19:00:00-03:00", { employeeId: "wl", pairId: "px", source: "admin" }),
    punch("wl-tarde2", "extra_out", "Empresa A", "2026-11-30T21:00:00-03:00", { employeeId: "wl", pairId: "px", source: "admin" }));
  state.db.schedules.push(sched("s-retro", "2026-11-01", [0, 6, 6, 6, 6, 6, 0]));
  const novFrozen = buildReport(willian, "2026-11-01", "2026-11-30");
  assert.equal(novFrozen.totalWorkedMinutes, novLive.totalWorkedMinutes, "trabalhado do mês fechado congelado");
  assert.equal(novFrozen.expectedMinutes, novLive.expectedMinutes, "previsto do mês fechado congelado");
  assert.equal(novFrozen.netBalanceMinutes, novLive.netBalanceMinutes, "saldo do mês fechado congelado");
  assert.ok(novFrozen.days.every((day) => day.frozen), "dias vêm do retrato");
  const crossing = buildReport(willian, "2026-11-30", "2026-12-01");
  assert.equal(crossing.days[0].frozen, true, "novembro do retrato");
  assert.equal(crossing.days[1].frozen, undefined, "dezembro calculado ao vivo");
  state.db.schedules.pop();
  state.db.punches = state.db.punches.filter((p) => p.pairId !== "px");

  state.report = buildReport(willian, "2026-11-01", "2026-11-30");
  assert.ok(app.reportCsvText().includes("Situação do período;11/2026: Fechado em"), "CSV registra o fechamento");
  state.report = null;

  await assert.rejects(app.addPunch({ employeeId: "wl", punchType: "clock_in", company: "Empresa A", timestamp: new Date("2026-11-27T08:00:00-03:00").toISOString(), source: "admin" }), /11\/2026 está fechado/);
  await assert.rejects(app.revertPunch("wl-2026-11-30-1", "Teste", admin.id), /está fechado/);
  await assert.rejects(app.addExtraPeriod({ employeeId: "wl", date: "2026-11-30", startTime: "19:00", endTime: "20:00", company: "Empresa A", notes: "x" }), /está fechado/);

  // Fechamento automático sem retrato: o admin completa ao entrar.
  state.db.closings.push({ id: "c-out", period: "2026-10-01", mode: "auto", closedAt: "2026-11-02T06:00:00.000Z", closedBy: null, reopenedAt: null });
  setFetch((url, init) => okResponse({ closingId: "c-out", snapshots: JSON.parse(init.body).p_snapshots.length }));
  assert.equal(await app.ensureClosingSnapshots(), 3, "retratos pendentes gravados (out: 2, nov: 1 faltante)");
  const rpcCalls = fetchCalls.filter((call) => call.url.includes("/rpc/save_period_snapshots"));
  assert.equal(rpcCalls.length, 2);
  assert.ok(rpcCalls.every((call) => call.body.p_snapshots.every((s) => s.report.version === 1 && s.report.days.length >= 30)), "retrato com todos os dias do mês");
  assert.equal(await app.ensureClosingSnapshots(), 0, "nada a refazer");
  assert.ok(buildReport(willian, "2026-10-01", "2026-10-31").closureNote.includes("automaticamente"));
  state.db.closings[0].reopenedAt = "2026-12-04T13:00:00.000Z";
  assert.equal(app.isDateClosed("2026-11-30"), false, "mês reaberto volta a aceitar ajustes");
  assert.equal(buildReport(willian, "2026-11-30", "2026-11-30").days[0].frozen, undefined, "mês reaberto é recalculado");
  state.db = { version: 3, users: [admin, employee], punches: [], schedules: [], closings: [], snapshots: [] };

  // ===== Fase 2: autenticação =====
  assert.equal(app.loginToEmail("  WLange "), "wlange@ponto.inovasolucoes.app", "login vira e-mail técnico");
  setFetch((url, init) => {
    if (url.includes("/auth/v1/token?grant_type=password")) {
      const body = JSON.parse(init.body);
      return body.password === "certa"
        ? okResponse({ access_token: "tok-novo", refresh_token: "ref-novo", expires_in: 3600, user: { id: "auth-x", app_metadata: { must_change_password: true } } })
        : errorResponse(400, { error_code: "invalid_credentials", msg: "Invalid login credentials" });
    }
    return okResponse([]);
  });
  await assert.rejects(app.signIn("wlange", "errada"), (error) => error.status === 400 && error.code === "invalid_credentials");
  const session = await app.signIn("wlange", "certa");
  assert.equal(session.accessToken, "tok-novo");
  assert.ok(storage.get("inova-ponto-auth-v3").includes("ref-novo"), "sessão persistida");
  assert.equal(fetchCalls[1].headers.Authorization, undefined, "login não envia token antigo");
  assert.equal(app.mustChangePassword(session.user), true, "troca obrigatória detectada");
  assert.equal(app.mustChangePassword({ app_metadata: { must_change_password: true }, user_metadata: { password_changed_at: "2026-11-30" } }), false);

  // Token expirado é renovado antes da chamada; 401 do servidor renova uma vez e repete.
  app.authState.session = { accessToken: "tok-velho", refreshToken: "ref-1", expiresAt: Math.floor(Date.now() / 1000) + 10, user: { id: "auth-admin" } };
  let rest401 = 0;
  setFetch((url, init) => {
    if (url.includes("grant_type=refresh_token")) return okResponse({ access_token: `tok-r${fetchCalls.length}`, refresh_token: "ref-2", expires_in: 3600 });
    if (url.includes("/rest/v1/") && ++rest401 === 2) return errorResponse(401, { message: "JWT expired" });
    return okResponse([{ ok: 1 }]);
  });
  await Promise.all([app.getAccessToken(), app.getAccessToken(), app.getAccessToken()]);
  assert.equal(fetchCalls.filter((call) => call.url.includes("refresh_token")).length, 1, "renovação única para chamadas simultâneas");
  await app.apiRequest("punches?select=id");
  await app.apiRequest("punches?select=id");
  assert.equal(fetchCalls.filter((call) => call.url.includes("refresh_token")).length, 2, "401 do servidor provoca nova renovação");
  assert.ok(fetchCalls.at(-1).headers.Authorization.startsWith("Bearer tok-r"), "repetição usa o token renovado");

  // Refresh recusado: sessão encerrada sem retry infinito.
  app.authState.session = { accessToken: "a", refreshToken: "revogado", expiresAt: 0, user: { id: "auth-admin" } };
  setFetch(() => errorResponse(400, { error_code: "refresh_token_not_found" }));
  await assert.rejects(app.apiRequest("punches?select=id"), (error) => error.code === "session_expired");
  assert.equal(app.authState.session, null, "sessão local apagada");
  assert.equal(state.me, null, "usuário volta para a tela de login");
  state.db = { version: 2, users: [admin, employee], punches: [] };
  state.me = admin;
  state.cloudStatus = "online";
  app.authState.session = { accessToken: "tok-admin", refreshToken: "ref-admin", expiresAt: farFuture, user: { id: "auth-admin" } };

  // ===== Fase 2: fila por usuário, reversão e recusa definitiva =====
  state.db.punches = regularDay("2026-08-18");
  app.loadOutbox(admin.id);
  setFetch((url, init) => {
    if (init.method === "PATCH") return okResponse([{ id: "2026-08-18-4", revertedAt: "2026-11-30T10:00:00.000Z", revertedBy: "admin-1" }]);
    return okResponse([]);
  });
  await app.revertPunch("2026-08-18-4", "Saída errada", admin.id);
  const patch = fetchCalls.find((call) => call.method === "PATCH");
  assert.ok(patch.url.includes("id=eq.2026-08-18-4") && patch.url.includes("revertedAt=is.null"), "reversão só atinge registro ativo");
  assert.deepEqual(Object.keys(patch.body).sort(), ["revertReason", "revertedAt"], "reversão envia só os campos de auditoria");
  assert.equal(state.db.punches.find((p) => p.id === "2026-08-18-4").revertedAt, "2026-11-30T10:00:00.000Z", "horário do servidor prevalece");

  // Reversão de batida ainda não enviada viaja junto com a inserção.
  setFetch(() => { throw new TypeError("Failed to fetch"); });
  await app.addPunch({ employeeId: employee.id, punchType: "clock_in", company: "Empresa A", timestamp: new Date("2026-08-19T08:00:00-03:00").toISOString(), source: "admin" });
  const offlinePunch = state.db.punches.at(-1);
  await app.revertPunch(offlinePunch.id, "Duplicada", admin.id);
  assert.equal(Object.keys(app.outbox.pending.reverts).length, 0);
  assert.equal(app.outbox.pending.inserts[offlinePunch.id].revertReason, "Duplicada");
  clearTimeout(app.outbox.retryTimer); app.outbox.retryTimer = null;

  // Recusa definitiva (403/400) isola o registro e não trava os demais.
  app.loadOutbox(admin.id);
  app.outbox.pending.inserts = {};
  const good = punch("bom", "clock_in", "Empresa A", "2026-08-20T08:00:00-03:00");
  const bad = punch("ruim", "clock_in", "Empresa A", "2026-08-21T08:00:00-03:00");
  state.db.punches.push(good, bad);
  setFetch((url, init) => {
    const body = init.body ? JSON.parse(init.body) : [];
    return body.some((row) => row.id === "ruim") ? errorResponse(403, { message: "Colaborador só registra o próprio ponto." }) : okResponse([]);
  });
  context.toast = () => {};
  assert.equal(await app.persistPunches([good, bad]), true, "fila esvaziada");
  assert.equal(app.outbox.rejected.length, 1);
  assert.equal(app.outbox.rejected[0].id, "ruim");
  assert.ok(fetchCalls.some((call) => call.method === "POST" && call.body.length === 1 && call.body[0].id === "bom"), "registro válido enviado isoladamente");

  // ===== Fase 2: armazenamento legado da v7 =====
  storage.set("inova-ponto-browser-db-v2", JSON.stringify({ users: [{ username: "x", password: "segredo" }] }));
  storage.set("inova-ponto-browser-session-v2", "admin-1");
  app.purgeLegacyStorage();
  assert.ok(!storage.has("inova-ponto-browser-db-v2"), "cache antigo com senhas apagado");
  assert.ok(!storage.has("inova-ponto-browser-session-v2"));
  assert.equal("password" in app.normalizeUser({ id: "u", username: "u", password: "segredo" }), false, "perfil normalizado nunca carrega senha");

  storage.set("inova-ponto-outbox-v1", JSON.stringify({ users: {}, punches: { legado: punch("legado", "clock_in", "Empresa A", "2026-08-22T08:00:00-03:00") } }));
  app.loadOutbox(employee.id);
  app.adoptLegacyOutbox(employee);
  assert.ok(app.outbox.pending.inserts.legado, "batida offline da v7 entra na fila do dono");
  assert.ok(!storage.has("inova-ponto-outbox-v1"), "fila antiga removida após adoção");
  clearTimeout(app.outbox.retryTimer);

  console.log("Testes concluídos com sucesso: regressão, horas extras, reversão auditável, XSS, paginação, retry, outbox, autenticação, fila por usuário, jornada com vigência e fechamento.");
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
