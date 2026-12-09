"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { reports } = require("../src/controllers/operationsReports/programs");

const context = {
  organizationId: 9, ids: [3, 5], from: "2026-11-01", to: "2026-11-30",
  today: "2026-12-10", permissions: ["member_programs.view"],
};

const run = (report, rows, permissions = context.permissions) => {
  const calls = [];
  const result = reports[report].load({ ...context, permissions }, async (sql, args) => {
    calls.push({ sql, args });
    return [rows];
  });
  return { calls, result };
};

test("program directory declares the existing access grants", () => {
  assert.deepEqual(Object.keys(reports), ["program-overview", "program-pauses", "program-finance"]);
  assert.deepEqual(reports["program-overview"].permissions, ["member_programs.view"]);
  assert.ok(reports["program-pauses"].permissions.includes("member_programs.pause_history.view"));
  assert.ok(reports["program-finance"].permissions.includes("member_billing.reports.view"));
  assert.ok(reports["program-finance"].permissions.includes("member_program_billing.payments.view"));
});

test("overview scopes assignments, distinguishes overdue, and uses only closed assignments in the period for its rate", async () => {
  const { result, calls } = run("program-overview", [
    { status: "completed", completed_on: "2026-11-20" },
    { status: "cancelled", cancelled_on: "2026-11-25" },
    { status: "cancelled", cancelled_on: "2026-12-01" },
    { status: "active", started_on: "2026-11-06", expected_end_date: "2026-12-09" },
    { status: "active", started_on: "2026-11-17", expected_end_date: "2027-01-09" },
  ]);
  const report = await result;
  assert.deepEqual(calls[0].args, [9, 3, 5, "2026-11-30", "2026-11-01", 10001]);
  assert.match(calls[0].sql, /a\.organization_id = \? AND a\.branch_id IN \(\?, \?\)/);
  assert.match(calls[0].sql, /b\.organization_id = a\.organization_id/);
  assert.doesNotMatch(calls[0].sql, /JOIN members|fee_snapshot/);
  assert.deepEqual(report.rows.slice(3).map((r) => r.expiry_window), ["Overdue", "Due in 1–30 Days"]);
  assert.equal(report.totals["Completion Rate (Closed in Period)"], "50.0%");
});

test("pause report uses recorded decisions and org-scoped member join only if allowed", async () => {
  const { result, calls } = run("program-pauses", [
    { resumed_on: "2026-11-30", extension_decision: "extended", frozen_days: "2" },
    { closed_on: "2026-11-19", extension_decision: "closed_without_extension", frozen_days: 7 },
    { resumed_on: null, closed_on: null, extension_decision: null, frozen_days: null },
  ], [...context.permissions, "members.view", "member_programs.pause_history.view"]);
  const report = await result;
  assert.deepEqual(calls[0].args, [9, 3, 5, "2026-11-30", "2026-11-01", 10001]);
  assert.match(calls[0].sql, /a\.organization_id = p\.organization_id AND a\.id = p\.assignment_id/);
  assert.match(calls[0].sql, /m\.organization_id = a\.organization_id AND m\.id = a\.member_id/);
  assert.equal(report.columns.member_name, "Member Name");
  assert.deepEqual(report.rows.map((r) => r.pause_status), ["Resumed", "Closed", "Open"]);
  assert.deepEqual(report.rows.map((r) => r.extension_decision), ["Extended", "No Extension Recorded", "Pending"]);
  assert.deepEqual(report.rows.map((r) => r.frozen_days), [2, 7, null]);
});

test("program finance does not query invoices without permission and keeps exact separate currency totals", async () => {
  const permissions = [...context.permissions, "member_billing.reports.view", "member_program_billing.payments.view"];
  const posted = [
    { event_type: "payment", amount: "3.01", currency_code: "LKR", detail: "cash" },
    { event_type: "payment", amount: "0.04", currency_code: "LKR", detail: "card" },
    { event_type: "payment", amount: "5", currency_code: "USD", detail: "online" },
  ];
  const paymentOnly = run("program-finance", posted, permissions);
  const paymentReport = await paymentOnly.result;
  assert.doesNotMatch(paymentOnly.calls[0].sql, /member_program_invoices|JOIN members/);
  assert.equal(paymentReport.totals["Collected (LKR)"], "3.05");
  assert.equal(paymentReport.totals["Collected (USD)"], "5.00");
  assert.equal(paymentReport.rows[0].detail, "Cash");

  const combined = run("program-finance", [...posted,
    { event_type: "outstanding", amount: "100.3", currency_code: "LKR", detail: "Mobility", member_contact: "do not return" },
  ], [...permissions, "member_program_billing.invoices.view", "members.view"]);
  const report = await combined.result;
  assert.match(combined.calls[0].sql, /FROM member_program_invoices i/);
  assert.match(combined.calls[0].sql, /i\.organization_id = \?[\s\S]+i\.branch_id IN \(\?, \?\)/);
  assert.deepEqual(combined.calls[0].args, [
    9, 3, 5, "2026-11-01", "2026-11-30",
    9, 3, 5, 10001,
  ]);
  assert.equal(report.totals["Outstanding (LKR)"], "100.30");
  assert.equal(report.totals["Collections in period"], 3);
  assert.equal(report.totals["Current outstanding invoices"], 1);
  assert.match(report.note, /independent of the selected dates/);
  assert.ok(report.rows.every((row) => !Object.hasOwn(row, "member_contact")));
});

test("program reports reject a truncated result rather than exporting incomplete records", async () => {
  await assert.rejects(run("program-overview", Array(10001).fill({})).result, { statusCode: 422 });
});
