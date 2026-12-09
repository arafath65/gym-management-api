"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { reports } = require("../src/controllers/operationsReports/staff");

const ctx = {
  organizationId: 4, ids: [5, 6], activeBranchId: 5, from: "2026-12-01",
  to: "2026-12-09", today: "2026-12-09", permissions: [],
};
const capture = (rows = []) => {
  const calls = [];
  return { calls, db: async (sql, params) => {
    assert.equal((sql.match(/\?/g) || []).length, params.length);
    calls.push({sql, params});
    return [rows];
  }};
};

test("staff audit uses active branch for non-admin, no private log payload", async () => {
  const {calls, db} = capture();
  const definition = reports["staff-activity"];
  assert.deepEqual(definition.permissions, ["users.view", "audit_logs.view"]);
  await definition.load(ctx, db);
  assert.deepEqual(calls[0].params, [4, 5, ctx.from, ctx.to, 10001]);
  assert.doesNotMatch(calls[0].sql, /al?\.(?:old_values|new_values|description|metadata|entity_id)/);
  await definition.load({...ctx, isSystemGymAdmin: true}, db);
  assert.deepEqual(calls[1].params, [4, 5, 6, ctx.from, ctx.to, 10001]);
  await assert.rejects(definition.load({...ctx, ids: [6]}, db), {statusCode: 403});
});

test("registrations use the recorded creator and member registration branch", async () => {
  const {calls, db} = capture();
  await reports["staff-registrations"].load(ctx, db);
  assert.match(calls[0].sql, /m\.registration_branch_id IN \(\?, \?\)/);
  assert.match(calls[0].sql, /u\.organization_id = m\.organization_id AND u\.id = m\.created_by_user_id/);
  assert.doesNotMatch(calls[0].sql, /phone|email|date_of_birth/);
  assert.deepEqual(calls[0].params, [4, 5, 6, ctx.from, ctx.to, 10001]);
});

test("receipts query only eligible categories and preserve exact totals by currency", async () => {
  const {calls, db} = capture([
    {currency: "LKR", amount: "0.10"}, {currency: "LKR", amount: "0.20"},
    {currency: "USD", amount: "1.50"},
  ]);
  const definition = reports["staff-collections"];
  assert.equal(definition.canAccess({...ctx, permissions: ["admission_fees.view"]}), false);
  assert.equal(definition.canAccess({...ctx, permissions: ["admission_fees.view", "admission_fees.reports.view"]}), true);
  await assert.rejects(definition.load({...ctx, permissions: ["admission_fees.view"]}, db), {statusCode: 403});
  const result = await definition.load({...ctx, permissions: ["member_billing.payments.view"]}, db);
  assert.match(calls[0].sql, /FROM member_membership_payments p/);
  assert.match(calls[0].sql, /p\.status = 'posted'/);
  assert.match(calls[0].sql, /p\.received_by_user_id/);
  assert.doesNotMatch(calls[0].sql, /member_program_payments|member_admission_payments|refund|phone/);
  assert.deepEqual(result.totals, {"Gross collected (LKR)": "0.30", "Gross collected (USD)": "1.50"});
  assert.deepEqual(result.numericColumns, ["amount"]);
});

test("trainer report is limited to real branch assignments; large reports fail closed", async () => {
  const {calls, db} = capture(Array(10001).fill({}));
  const definition = reports["trainer-workload"];
  assert.ok(definition.permissions.includes("trainers.view"));
  await assert.rejects(definition.load(ctx, db), {statusCode: 422});
  assert.match(calls[0].sql, /FROM trainer_branch_access a/);
  assert.match(calls[0].sql, /a\.organization_id = \? AND a\.branch_id IN/);
  assert.deepEqual(calls[0].params, [4, 5, 6, 10001]);
  assert.doesNotMatch(calls[0].sql, /member_program|phone|email/);
});
