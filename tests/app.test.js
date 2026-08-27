const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const appPath = path.join(__dirname, "..", "app.js");
const source = fs.readFileSync(appPath, "utf8")
  .replace(/^bootstrap\(\);$/m, "")
  .concat("\n;globalThis.__appTest = { state, buildReport, brazilianHolidays, getReportCompanies };\n");
const context = {
  console,
  document: {
    getElementById: () => ({}),
    querySelectorAll: () => [],
  },
  window: {},
  localStorage: {},
  setInterval: () => 0,
  clearTimeout: () => {},
  URL,
};
vm.createContext(context);
vm.runInContext(source, context, { filename: appPath });

const { state, buildReport, brazilianHolidays, getReportCompanies } = context.__appTest;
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
const punch = (id, punchType, company, timestamp) => ({
  id,
  employeeId: employee.id,
  punchType,
  company,
  timestamp,
  source: "self",
  notes: "",
  createdAt: timestamp,
});

state.db = {
  version: 2,
  users: [employee],
  punches: [
    punch("1", "clock_in", "Empresa A", "2026-08-03T08:00:00-03:00"),
    punch("2", "lunch_out", "Empresa A", "2026-08-03T12:00:00-03:00"),
    punch("3", "lunch_in", "Empresa B", "2026-08-03T13:00:00-03:00"),
    punch("4", "clock_out", "Empresa B", "2026-08-03T17:00:00-03:00"),
  ],
};

const general = buildReport(employee, "2026-08-03", "2026-08-03");
const companyA = buildReport(employee, "2026-08-03", "2026-08-03", "Empresa A");
const companyB = buildReport(employee, "2026-08-03", "2026-08-03", "Empresa B");

assert.equal(general.totalWorkedMinutes, 480, "o relatório geral deve permanecer com 8 horas");
assert.equal(companyA.totalCompanyWorkedMinutes, 240, "a manhã deve pertencer à Empresa A");
assert.equal(companyB.totalCompanyWorkedMinutes, 240, "a tarde deve pertencer à Empresa B");
assert.equal(
  companyA.totalCompanyWorkedMinutes + companyB.totalCompanyWorkedMinutes,
  general.totalWorkedMinutes,
  "a soma por empresa deve fechar com o total geral",
);
const holidayReport = buildReport(employee, "2026-08-04", "2026-08-04");
assert.equal(holidayReport.expectedMinutes, 0, "o aniversário de Brusque não deve gerar carga prevista");

state.db.punches = [
  punch("t1", "clock_in", "Empresa A", "2026-08-05T08:00:00-03:00"),
  punch("t2", "lunch_out", "Empresa A", "2026-08-05T12:00:00-03:00"),
  punch("t3", "lunch_in", "Empresa A", "2026-08-05T13:00:00-03:00"),
  punch("t4", "clock_out", "Empresa A", "2026-08-05T17:10:00-03:00"),
];
const withinTolerance = buildReport(employee, "2026-08-05", "2026-08-05");
assert.equal(withinTolerance.totalOvertimeMinutes, 0, "dez minutos devem permanecer dentro da tolerância consolidada");

state.db.punches[3].timestamp = "2026-08-05T17:11:00-03:00";
const aboveTolerance = buildReport(employee, "2026-08-05", "2026-08-05");
assert.equal(aboveTolerance.totalOvertimeMinutes, 11, "acima do limite, todo o período deve ser computado");

state.db.punches.push(punch("5", "clock_in", "Empresa Histórica", "2026-08-05T08:00:00-03:00"));
assert.deepEqual(
  Array.from(getReportCompanies(employee.id)),
  ["Empresa A", "Empresa B", "Empresa Histórica"],
  "o filtro deve preservar empresas encontradas no histórico",
);
assert.ok(
  brazilianHolidays(2026).some((holiday) => holiday.date === "2026-08-04" && holiday.name === "Aniversário de Brusque"),
  "o calendário deve conter o aniversário de Brusque",
);

console.log("Testes de calendário e relatório por empresa concluídos com sucesso.");
