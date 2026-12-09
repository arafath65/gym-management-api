"use strict";

const db = require("../config/db");
const { resolveScope } = require("./financialReportsController");

const MAX_ROWS = 10000;
const modules = [
  require("./operationsReports/membership"),
  require("./operationsReports/programs"),
  require("./operationsReports/fitness"),
  require("./operationsReports/branch"),
  require("./operationsReports/staff"),
];
const definitions = new Map();
for (const { reports } of modules) {
  for (const [id, definition] of Object.entries(reports)) {
    if (definitions.has(id)) throw new Error("Duplicate operational report ID.");
    definitions.set(id, definition);
  }
}

const sriLankaToday = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
const invalid = message => Object.assign(new Error(message), { statusCode: 400 });
const dateOnly = value => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw invalid("Choose valid report dates.");
  const time = Date.parse(value + "T00:00:00Z");
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) {
    throw invalid("Choose valid report dates.");
  }
  return value;
};

function resolvePeriod(query, today) {
  const from = dateOnly(query.from === undefined ? today.slice(0, 7) + "-01" : query.from);
  const to = dateOnly(query.to === undefined ? today : query.to);
  if (from > to || to > today || Date.parse(to) - Date.parse(from) >= 366 * 86400000) {
    throw invalid("Choose an ordered period of up to 366 days ending today or earlier.");
  }
  return { from, to };
}

function createOperationsReportHandler({ queryDb = (sql, args) => db.query(sql, args), now = sriLankaToday, reportDefinitions = definitions } = {}) {
  return async function getOperationsReport(req, res) {
    try {
      const report = req.params.report;
      const definition = reportDefinitions.get(report);
      if (!definition) throw invalid("Unknown operational report.");
      const permissions = req.gymStaff?.permissions || [];
      if (!definition.permissions.every(key => permissions.includes(key)) ||
          (definition.anyPermissions?.length && !definition.anyPermissions.some(key => permissions.includes(key)))) {
        return res.status(403).json({ success: false, message: "You do not have permission for this report." });
      }
      const scope = resolveScope(req);
      const today = now();
      const period = resolvePeriod(req.query, today);
      const context = {
        ...scope, ...period, today, permissions,
        isSystemGymAdmin: (req.gymStaff?.roles || []).some(
          role => role.name === "Gym Admin" && role.is_system_role === true
        ),
      };
      if (definition.canAccess && !definition.canAccess(context)) {
        return res.status(403).json({ success: false, message: "You do not have permission for this report." });
      }
      const data = await definition.load(context, queryDb);
      if (!Array.isArray(data.rows) || !data.columns || !Object.keys(data.columns).length) {
        throw new Error("Invalid report data.");
      }
      if (data.rows.length > MAX_ROWS) {
        return res.status(422).json({ success: false, message: "Too many report rows. Choose a shorter period or a single branch." });
      }
      const keys = new Set([
        ...Object.keys(data.columns),
        ...Object.keys(data.groupings || {}),
        ...Object.keys(data.chartMetrics || {}),
        ...[data.chartDate, data.chartIdentity, data.filterField].filter(Boolean),
      ]);
      const scalar = value => ["string", "number", "boolean"].includes(typeof value);
      const rows = data.rows.map(row => Object.fromEntries(
        [...keys].filter(key => Object.hasOwn(row, key) && (row[key] === null || scalar(row[key])))
          .map(key => [key, row[key]])
      ));
      return res.json({
        success: true, report, as_of: today, period,
        branch_scope: { type: scope.type, branch_id: scope.branchId, ids: scope.ids },
        rows, columns: data.columns, groupings: data.groupings || {}, totals: data.totals || {},
        note: data.note || "", numeric_columns: data.numericColumns || [],
        filter_field: data.filterField || null, chart_metrics: data.chartMetrics || {},
        chart_date: data.chartDate || null, chart_identity: data.chartIdentity || null,
        chart_mode: data.chartMode || null,
      });
    } catch (error) {
      const status = error.statusCode || error.status;
      if ([400, 401, 403, 422].includes(status)) {
        return res.status(status).json({ success: false, message: error.message });
      }
      console.error("OPERATIONS_REPORT_FAILED", error.code || error.name);
      return res.status(500).json({ success: false, message: "Unable to load the report." });
    }
  };
}

module.exports = { getOperationsReport: createOperationsReportHandler(), createOperationsReportHandler, resolvePeriod };
