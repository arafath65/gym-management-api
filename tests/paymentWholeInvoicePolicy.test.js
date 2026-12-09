"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { assertWholeDailyInvoices } = require("../src/controllers/memberMembershipPaymentController");
const { loadSettings } = require("../src/controllers/admissionFeeSettingsController");

test("Daily dues accept the first complete invoice or a consecutive set of whole invoices", () => {
  const daily = [120000n, 80000n, 120000n];
  assert.doesNotThrow(() => assertWholeDailyInvoices("attendance", 120000n, daily));
  assert.doesNotThrow(() => assertWholeDailyInvoices("attendance", 200000n, daily));
  assert.doesNotThrow(() => assertWholeDailyInvoices("attendance", 320000n, daily));
  assert.doesNotThrow(() => assertWholeDailyInvoices("attendance", 40000n, [40000n, 120000n]));
});

test("Daily dues reject partial single and later invoices before payment writes", () => {
  for (const [amount, balances] of [[50000n, [120000n]], [160000n, [120000n, 80000n]]]) {
    assert.throws(() => assertWholeDailyInvoices("attendance", amount, balances), {
      statusCode: 409,
      code: "DAILY_INVOICE_PARTIAL_PAYMENT_DISABLED",
    });
  }
});

test("standard recurring membership dues still allow FIFO installments", () => {
  assert.doesNotThrow(() => assertWholeDailyInvoices("standard", 600000n, [250000n, 250000n, 300000n]));
});

test("admission settings advertise full-only for new and legacy configurations", async () => {
  const current = { is_enabled: 1, default_amount: "1500.00", currency_code: "LKR", allow_partial_payments: 1 };
  for (const rows of [[], [current]]) {
    const settings = await loadSettings({ query: async () => [rows] }, 1);
    assert.equal(settings.allow_partial_payments, false);
  }
});

const { executeMembershipPayment, receiveMemberInvoicePayment } = require("../src/controllers/memberMembershipPaymentController");
const db = require("../src/config/db");
const dailyRequest = (amount) => ({
  params: { memberId: "4", membershipId: "20", invoiceId: "21" },
  gymStaff: { organizationId: 1, branchId: 2, userId: 3,
    permissions: ["member_billing.payments.receive"] },
  body: { amount, payment_method: "cash",
    idempotency_key: "9fc49d78-0844-47ac-b4fd-2abfc8a88161" },
});

function dailyConnection(balances, calls) {
  return {
    async beginTransaction() { calls.push("begin"); },
    async rollback() { calls.push("rollback"); },
    release() { calls.push("release"); },
    async query(sql, args) {
      assert.match(sql.trim(), /^SELECT\b/, "no payment or receipt number can be written");
      if (sql.includes("FROM member_memberships m")) {
        assert.match(sql, /billing_mode_snapshot/);
        return [[{ id: 20, organization_id: 1, primary_member_id: 4, billing_mode_snapshot: "attendance" }]];
      }
      if (sql.includes("FROM member_membership_invoices i") && sql.includes("AS waived_amount")) {
        calls.push(`balance-${args[1]}`);
        return [[{ total_amount: balances.get(args[1]), allocated_amount: "0.00",
          refunded_amount: "0.00", waived_amount: "0.00" }]];
      }
      if (sql.includes("FROM member_membership_invoices")) {
        return [[...balances.keys()].map(id => ({ id, primary_member_id: 4, status: "issued", currency_code: "LKR" }))];
      }
      if (sql.includes("FROM member_membership_payments") && sql.includes("idempotency_key")) return [[]];
      throw new Error("Unexpected mocked payment query");
    },
  };
}

test("FIFO Daily payment refuses an amount that would leave the second invoice partial", async () => {
  const calls = [];
  const connection = dailyConnection(new Map([[21, "1200.00"], [22, "800.00"]]), calls);
  await assert.rejects(executeMembershipPayment(connection, dailyRequest("1600.00")), {
    code: "DAILY_INVOICE_PARTIAL_PAYMENT_DISABLED",
  });
  assert.deepEqual(calls, ["balance-21", "balance-22"]);
});

test("invoice-specific Daily payment rejects partial receipt and rolls back", async (t) => {
  const calls = [];
  const connection = dailyConnection(new Map([[21, "1200.00"]]), calls);
  t.mock.method(db, "getConnection", async () => connection);
  const res = { status(code) { this.statusCode = code; return this; }, json(body) { return body; } };
  const result = await receiveMemberInvoicePayment(dailyRequest("500.00"), res);
  assert.equal(res.statusCode, 409);
  assert.equal(result.code, "DAILY_INVOICE_PARTIAL_PAYMENT_DISABLED");
  assert.deepEqual(calls, ["begin", "balance-21", "rollback", "release"]);
});
