"use strict";

const { buildSource, getRevenueConfig, getDuesConfig } = require("../financialReportsController");
const { billingReady } = require("../../services/admissionBillingRollout");
const LIMIT = 10000;

function mobilityQueries(ctx) {
  const { organizationId, ids, from, to, today, permissions } = ctx;
  const marks = ids.map(() => "?").join(", ");
  const sql = ["b.name AS branch"];
  const args = [];
  const columns = { branch: "Branch" };
  const metrics = {};
  const add = (key, label, statement, params) => {
    columns[key] = label;
    metrics[key] = label;
    sql.push(`(${statement}) AS ${key}`);
    args.push(...params);
  };
  if (permissions.includes("members.view")) {
    add("registrations", "New Registrations", `SELECT COUNT(*) FROM members m
      WHERE m.organization_id = b.organization_id AND m.registration_branch_id = b.id
        AND m.created_at >= ? AND m.created_at < DATE_ADD(?, INTERVAL 1 DAY)`, [from, to]);
  }
  if (permissions.includes("attendance.view")) {
    add("visits", "Recorded Visits", `SELECT COUNT(*) FROM member_attendance a
      WHERE a.organization_id = b.organization_id AND a.branch_id = b.id
        AND a.attendance_date >= ? AND a.attendance_date <= ?`, [from, to]);
  }
  if (permissions.includes("member_memberships.view")) {
    add("memberships", "Current Membership Assignments", `SELECT COUNT(*) FROM member_memberships p
      WHERE p.organization_id = b.organization_id AND p.branch_id = b.id
        AND p.status IN ('active', 'paused') AND p.start_date <= ?
        AND (p.status = 'paused' OR p.end_date IS NULL OR p.end_date > ?)`, [today, today]);
  }
  return {
    sql: `SELECT ${sql.join(",\n")} FROM branches b
      WHERE b.organization_id = ? AND b.id IN (${marks}) ORDER BY b.name, b.id LIMIT ?`,
    args: [...args, organizationId, ...ids, LIMIT + 1], columns, metrics,
  };
}

const setHas = (set, keys) => keys.every(key => set.includes(key));

function branchFinanceSources(permissions) {
  const sources = [];
  for (const category of ["admission", "membership", "program"]) {
    if (category === "admission" && !billingReady) continue;
    const revenue = getRevenueConfig({ category });
    const dues = getDuesConfig({ category, view: "invoice" });
    if (setHas(permissions, revenue.permissions)) {
      for (const source of revenue.sources) sources.push({ source, kind: "Net Collections", snapshot: false });
    }
    if (setHas(permissions, dues.permissions)) {
      for (const source of dues.sources) sources.push({ source, kind: "Current Outstanding", snapshot: true });
    }
  }
  return sources;
}

function financeQuery(ctx) {
  const sources = branchFinanceSources(ctx.permissions);
  if (!sources.length) return null;
  const parts = sources.map(config => {
    const data = buildSource(config.source, ctx, config.snapshot ? {} : { from: ctx.from, to: ctx.to },
      config.snapshot ? "dues" : "revenue", false, false);
    return {
      sql: `SELECT branch_id, branch_name, category, currency_code, amount, ? AS measure
        FROM (${data.sql}) AS source_row ${config.snapshot ? "WHERE amount > 0" : ""}`,
      params: [config.kind, ...data.params],
    };
  });
  return {
    sql: `SELECT branch_name AS branch, category, currency_code AS currency, measure,
        SUM(amount) AS amount, COUNT(*) AS entries
      FROM (${parts.map(part => part.sql).join(" UNION ALL ")}) AS events
      GROUP BY branch_id, branch_name, category, currency_code, measure
      ORDER BY branch_name, branch_id, measure, category, currency_code LIMIT ?`,
    args: [...parts.flatMap(part => part.params), LIMIT + 1],
  };
}

function enforceLimit(rows) {
  if (rows.length > LIMIT) {
    throw Object.assign(new Error("Choose fewer branches or a shorter reporting period."), { statusCode: 422 });
  }
}

const reports = {
  "branch-overview": {
    permissions: ["branches.view"],
    anyPermissions: ["members.view", "attendance.view", "member_memberships.view"],
    async load(ctx, queryDb) {
      const query = mobilityQueries(ctx);
      const [rows] = await queryDb(query.sql, query.args);
      enforceLimit(rows);
      const totals = Object.fromEntries(Object.entries(query.metrics).map(([key, title]) => {
        return [title, rows.reduce((sum, row) => sum + Number(row[key] || 0), 0)];
      }));
      return {
        rows, columns: query.columns, groupings: {}, totals,
        chartMode: "by-label", chartDate: "branch", chartMetrics: query.metrics,
        numericColumns: Object.keys(query.metrics),
        note: "Registrations use the registration branch; visits use the check-in branch. Membership assignments use the assignment branch and, when visible, show today's count, not the selected-period total. Only metrics you have permission to view appear.",
      };
    },
  },
  "branch-finance": {
    permissions: ["branches.view", "member_billing.reports.view"],
    canAccess: ctx => branchFinanceSources(ctx.permissions).length > 0,
    async load(ctx, queryDb) {
      const query = financeQuery(ctx);
      if (!query) throw Object.assign(new Error("No branch financial categories are available to your role."), { statusCode: 403 });
      const [rows] = await queryDb(query.sql, query.args);
      enforceLimit(rows);
      return {
        rows,
        columns: { branch: "Branch", category: "Billing Category", measure: "Measure", currency: "Currency", amount: "Amount", entries: "Ledger Entries" },
        groupings: { branch: "Branch", category: "Billing Category", measure: "Measure", currency: "Currency" },
        filterField: "measure",
        numericColumns: ["amount", "entries"],
        note: "Net collections use the selected period, after posted refunds where supported. Current outstanding is today's balance, not historical. Each currency and measure is kept separate; unavailable categories are not counted as zero.",
      };
    },
  },
};

module.exports = { reports, mobilityQueries, branchFinanceSources, financeQuery };
