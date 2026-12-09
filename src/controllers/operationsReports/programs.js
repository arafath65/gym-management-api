"use strict";

const { buildSource } = require("../financialReportsController");

const LIMIT = 10000;
const programView = "member_programs.view";
const financeView = "member_billing.reports.view";
const paymentView = "member_program_billing.payments.view";
const invoiceView = "member_program_billing.invoices.view";

const clockDate = (column) => "DATE_FORMAT(" + column + ", '%Y-%m-%d')";
const authorizedBranches = (ids) => ids.map(() => "?").join(", ");
const mayView = (ctx, key) => ctx.permissions.includes(key);
const memberFields = (ctx) => mayView(ctx, "members.view")
  ? ", m.full_name AS member_name, m.member_code"
  : "";
const memberJoin = (ctx) => mayView(ctx, "members.view")
  ? "LEFT JOIN members m ON m.organization_id = a.organization_id AND m.id = a.member_id"
  : "";
const memberColumns = (ctx) => mayView(ctx, "members.view")
  ? { member_name: "Member Name", member_code: "Member Code" }
  : {};

const programBranch = "JOIN branches b ON b.organization_id = a.organization_id AND b.id = a.branch_id";
const readLimited = async (queryDb, sql, args) => {
  const [rows] = await queryDb(sql, [...args, LIMIT + 1]);
  if (rows.length > LIMIT) {
    throw Object.assign(new Error("This report has more than 10,000 records. Choose a shorter period or one branch."), { statusCode: 422 });
  }
  return rows;
};
const statusLabels = new Map([
  ["active", "Active"], ["paused", "Paused"], ["completed", "Completed"], ["cancelled", "Cancelled"],
]);
const pauseLabels = new Map([
  ["extended", "Extended"], ["not_extended", "Not Extended"],
]);

function expiryWindow(row, today, cutoff) {
  if (!["active", "paused"].includes(row.status)) return "Closed";
  const date = row.expected_end_date;
  if (!date) return "No End Date";
  if (date < today) return "Overdue";
  if (date === today) return "Due Today";
  return date <= cutoff ? "Due in 1–30 Days" : "Due in 31+ Days";
}

async function overview(ctx, queryDb) {
  const { organizationId, ids, from, to, today } = ctx;
  const cutoff = new Date(Date.parse(today + "T00:00:00Z") + 30 * 86400000).toISOString().slice(0, 10);
  const sql = [
    "SELECT a.program_name_snapshot AS program, a.program_code_snapshot AS program_code,",
    "b.name AS branch, a.status,",
    clockDate("a.start_date") + " AS started_on,",
    clockDate("a.expected_end_date") + " AS expected_end_date,",
    clockDate("a.completed_on") + " AS completed_on,",
    clockDate("a.cancelled_on") + " AS cancelled_on" + memberFields(ctx),
    "FROM member_program_assignments a", programBranch, memberJoin(ctx),
    "WHERE a.organization_id = ? AND a.branch_id IN (" + authorizedBranches(ids) + ")",
    "AND a.start_date <= ? AND (COALESCE(a.completed_on, a.cancelled_on) IS NULL",
    "OR COALESCE(a.completed_on, a.cancelled_on) >= ?)",
    "ORDER BY a.expected_end_date, a.id LIMIT ?",
  ].join("\n");
  const rows = await readLimited(queryDb, sql, [organizationId, ...ids, to, from]);
  const hadEvent = (date) => typeof date === "string" && date >= from && date <= to;
  const completed = rows.filter((r) => r.status === "completed" && hadEvent(r.completed_on)).length;
  const cancelled = rows.filter((r) => r.status === "cancelled" && hadEvent(r.cancelled_on)).length;
  const closed = completed + cancelled;
  const detail = rows.map((r) => ({
    ...r,
    expiry_window: expiryWindow(r, today, cutoff),
    status: statusLabels.get(r.status) || "Not Recorded",
  }));
  return {
    rows: detail,
    columns: {
      program: "Program", program_code: "Program Code", ...memberColumns(ctx), branch: "Assignment Branch",
      started_on: "Start Date", expected_end_date: "Expected End", completed_on: "Completed",
      cancelled_on: "Cancelled", status: "Current Status", expiry_window: "Expiry Window",
    },
    groupings: { status: "Current Status", program: "Program Popularity", expiry_window: "Expiry Window", branch: "Assignment Branch" },
    totals: {
      "Assignments": rows.length,
      "Active Now": rows.filter((r) => r.status === "active" && r.started_on <= today && (!r.expected_end_date || r.expected_end_date >= today)).length,
      "Paused Now": rows.filter((r) => r.status === "paused").length,
      "Completed in Period": completed,
      "Cancelled in Period": cancelled,
      "Completion Rate (Closed in Period)": closed ? ((completed / closed) * 100).toFixed(1) + "%" : "—",
    },
    note: "Assignments are included if they started by the period end and did not close before the period start. Status and expiry windows are current, not historical. Popularity counts assignments, not unique members. Completion rate = completions ÷ (completions + cancellations) recorded in the selected period.",
  };
}

async function pauses(ctx, queryDb) {
  const { organizationId, ids, from, to } = ctx;
  const sql = [
    "SELECT a.program_name_snapshot AS program, b.name AS branch,",
    clockDate("p.paused_on") + " AS paused_on,",
    clockDate("p.resumed_on") + " AS resumed_on,",
    clockDate("p.closed_on") + " AS closed_on,",
    "p.frozen_days, p.extension_decision,",
    clockDate("p.original_expected_end_date") + " AS original_end_date,",
    clockDate("p.proposed_expected_end_date") + " AS proposed_end_date,",
    clockDate("p.final_expected_end_date") + " AS final_end_date" + memberFields(ctx),
    "FROM member_program_assignment_pauses p",
    "JOIN member_program_assignments a ON a.organization_id = p.organization_id AND a.id = p.assignment_id",
    programBranch, memberJoin(ctx),
    "WHERE a.organization_id = ? AND a.branch_id IN (" + authorizedBranches(ids) + ")",
    "AND p.paused_on <= ? AND (COALESCE(p.resumed_on, p.closed_on) IS NULL",
    "OR COALESCE(p.resumed_on, p.closed_on) >= ?)",
    "ORDER BY p.paused_on DESC, p.id DESC LIMIT ?",
  ].join("\n");
  const rows = await readLimited(queryDb, sql, [organizationId, ...ids, to, from]);
  const detail = rows.map((r) => ({
    ...r,
    pause_status: r.resumed_on ? "Resumed" : r.closed_on ? "Closed" : "Open",
    extension_decision: pauseLabels.get(r.extension_decision)
      || (r.resumed_on || r.closed_on ? "No Extension Recorded" : "Pending"),
    frozen_days: r.frozen_days == null ? null : Number(r.frozen_days),
  }));
  return {
    rows: detail,
    columns: {
      program: "Program", ...memberColumns(ctx), branch: "Assignment Branch", paused_on: "Paused",
      resumed_on: "Resumed", closed_on: "Closed", frozen_days: "Recorded Frozen Days",
      original_end_date: "Original End", proposed_end_date: "Proposed End",
      final_end_date: "Final End", pause_status: "Pause Status", extension_decision: "Extension",
    },
    groupings: { pause_status: "Pause Status", extension_decision: "Extension Decision", program: "Program", branch: "Assignment Branch" },
    numericColumns: ["frozen_days"],
    totals: {
      "Pause Records": detail.length,
      "Open Pauses": detail.filter((r) => r.pause_status === "Open").length,
      "Extensions Approved": detail.filter((r) => r.extension_decision === "Extended").length,
    },
    note: "Includes pause periods that overlap the selected dates. Frozen days and final end dates appear only as recorded by staff; proposed dates are never treated as approved.",
  };
}

const paymentMethods = new Map([
  ["cash", "Cash"], ["card", "Card"], ["bank_transfer", "Bank Transfer"], ["cheque", "Cheque"],
  ["mobile_wallet", "Mobile Wallet"], ["online", "Online"], ["other", "Other"], ["split", "Split"],
]);

const cents = (value) => {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!match) throw new Error("Invalid program-report amount");
  return BigInt(match[1]) * 100n + BigInt((match[2] || "").padEnd(2, "0"));
};
const formatMoney = (n) => n / 100n + "." + String(n % 100n).padStart(2, "0");

async function finance(ctx, queryDb) {
  const scope = { organizationId: ctx.organizationId, ids: ctx.ids };
  const period = { from: ctx.from, to: ctx.to };
  const names = mayView(ctx, "members.view");
  const invoiceAccess = mayView(ctx, invoiceView);
  const sources = [buildSource("program", scope, period, "operations", names, false)];
  if (invoiceAccess) sources.push(buildSource("program_due", scope, {}, "operations", names, false));
  const note = "Collections are posted payments by payment date."
    + (invoiceAccess ? " Outstanding rows show current unpaid balances of issued invoices, independent of the selected dates. Their date is the invoice date, not a balance snapshot date." : "");
  // project specific output fields only; buildSource conditionally includes contact
  // in its internal dataset, but no report response returns it.
  const selected = names ? ", member_name, member_code" : "";
  const sql = [
    "SELECT LEFT(event_date, 10) AS record_date, reference_number, event_type, branch_name,",
    "currency_code, amount, detail" + selected,
    "FROM (" + sources.map((s) => s.sql).join("\nUNION ALL\n") + ") report_rows",
    "WHERE event_type = 'payment' OR amount > 0",
    "ORDER BY event_date DESC, event_type, record_id DESC LIMIT ?",
  ].join("\n");
  const rows = await readLimited(queryDb, sql, sources.flatMap((s) => s.params));
  const totals = { "Collections in period": rows.filter(r => r.event_type === "payment").length, ...(invoiceAccess ? { "Current outstanding invoices": rows.filter(r => r.event_type === "outstanding").length } : {}) };
  const sums = new Map();
  const detail = rows.map((r) => {
    const payment = r.event_type === "payment";
    const prefix = payment ? "Collected" : "Outstanding";
    const currency = String(r.currency_code || "Unspecified");
    const key = prefix + " (" + currency + ")";
    sums.set(key, (sums.get(key) || 0n) + cents(r.amount));
    return {
      record_date: r.record_date, reference_number: r.reference_number,
      ...names && { member_name: r.member_name, member_code: r.member_code },
      branch_name: r.branch_name, currency_code: r.currency_code,
      amount: formatMoney(cents(r.amount)), event_type: payment ? "Collection" : "Outstanding",
      detail: payment ? paymentMethods.get(r.detail) || "Not Recorded" : r.detail,
    };
  });
  for (const [key, value] of sums) totals[key] = formatMoney(value);
  return {
    rows: detail,
    columns: {
      record_date: "Date", event_type: "Record Type", reference_number: "Reference", ...memberColumns(ctx),
      branch_name: "Branch", detail: "Method / Program", currency_code: "Currency", amount: "Amount",
    },
    groupings: { event_type: "Record Type", branch_name: "Branch" },
    numericColumns: ["amount"],
    totals,
    note,
  };
}

const reports = {
  "program-overview": { permissions: [programView], load: overview },
  "program-pauses": { permissions: [programView, "member_programs.pause_history.view"], load: pauses },
  "program-finance": { permissions: [programView, financeView, paymentView], load: finance },
};

module.exports = { reports };
