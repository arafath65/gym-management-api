"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  canViewAdmissionDashboard,
  loadAdmissionDashboardMetrics,
} = require("../src/services/admissionDashboardService");

const context = {
  organizationId: 3,
};

const scope = {
  branchIds: [3],
};

const period = {
  month: "2026-12",
  year: 2026,
  monthStart: "2026-12-01",
  monthEnd: "2027-01-01",
  yearStart: "2026-01-01",
  yearEnd: "2027-01-01",
};

const outstanding = (
  amount,
  count,
  currency = "LKR"
) => ({
  currency_code: currency,
  invalid_count: 0,
  due_members: count,
  outstanding_amount: amount,
});

const collection = (
  monthGross,
  monthRefunds,
  yearGross,
  yearRefunds,
  currency = "LKR"
) => ({
  currency_code: currency,
  month_gross: monthGross,
  month_refunds: monthRefunds,
  year_gross: yearGross,
  year_refunds: yearRefunds,
});

function mockConnection(responses) {
  const calls = [];

  return {
    calls,

    async query(sql, params) {
      calls.push({ sql, params });

      const index = calls.length - 1;

      assert.ok(
        index < responses.length,
        "Unexpected database query"
      );

      return [responses[index]];
    },
  };
}

test("admission dashboard requires both permissions", () => {
  assert.equal(
    canViewAdmissionDashboard([
      "admission_fees.view",
      "admission_fees.reports.view",
    ]),
    true
  );

  for (const permissions of [
    null,
    [],
    ["admission_fees.view"],
    ["admission_fees.reports.view"],
    ["member_billing.dashboard.collected_collection.view"],
  ]) {
    assert.equal(
      canViewAdmissionDashboard(permissions),
      false
    );
  }
});

test("single branch outstanding and collection totals", async () => {
  const connection = mockConnection([
    [
      outstanding("8500.00", 4),
    ],
    [
      collection(
        "2500.00",
        "500.00",
        "10000.00",
        "1000.00"
      ),
    ],
  ]);

  const result =
    await loadAdmissionDashboardMetrics(
      connection,
      context,
      scope,
      period
    );

  assert.equal(result.status, "available");
  assert.equal(result.due_members, 4);

  assert.equal(
    result.outstanding.by_currency[0]
      .outstanding_amount,
    "8500.00"
  );

  assert.equal(
    result.monthly.by_currency[0].net_collected,
    "2000.00"
  );

  assert.equal(
    result.yearly.by_currency[0].net_collected,
    "9000.00"
  );
});

test("all authorized branches aggregate exact cents", async () => {
  const connection = mockConnection([
    [
      outstanding("8500.11", 4),
      outstanding("50.00", 1, "USD"),
    ],
    [
      outstanding("1500.22", 1),
    ],
    [],
  ]);

  const result =
    await loadAdmissionDashboardMetrics(
      connection,
      context,
      { branchIds: [3, 5] },
      period
    );

  assert.equal(result.due_members, 6);

  assert.deepEqual(
    result.outstanding.by_currency,
    [
      {
        currency_code: "LKR",
        due_members: 5,
        outstanding_amount: "10000.33",
      },
      {
        currency_code: "USD",
        due_members: 1,
        outstanding_amount: "50.00",
      },
    ]
  );

  assert.deepEqual(
    connection.calls[0].params,
    [3, 3]
  );

  assert.deepEqual(
    connection.calls[1].params,
    [3, 5]
  );
});

test("refund-only month may have negative revenue", async () => {
  const connection = mockConnection([
    [],
    [
      collection(
        "0.00",
        "300.00",
        "1000.00",
        "300.00"
      ),
    ],
  ]);

  const result =
    await loadAdmissionDashboardMetrics(
      connection,
      context,
      scope,
      period
    );

  assert.equal(
    result.monthly.by_currency[0].net_collected,
    "-300.00"
  );

  assert.equal(
    result.yearly.by_currency[0].net_collected,
    "700.00"
  );
});

test("payment and refund queries are tenant and branch scoped", async () => {
  const connection = mockConnection([
    [],
    [],
  ]);

  await loadAdmissionDashboardMetrics(
    connection,
    context,
    scope,
    period
  );

  const query = connection.calls[1];

  assert.match(
    query.sql,
    /p\.organization_id = \?/
  );

  assert.match(
    query.sql,
    /r\.organization_id = \?/
  );

  assert.match(
    query.sql,
    /p\.branch_id IN \(\?\)/
  );

  assert.match(
    query.sql,
    /r\.branch_id IN \(\?\)/
  );

  assert.match(
    query.sql,
    /p\.status = 'posted'/
  );

  assert.match(
    query.sql,
    /r\.status = 'posted'/
  );

  assert.doesNotMatch(
    query.sql,
    /member_admission_invoice_waivers/
  );

  assert.deepEqual(query.params, [
    3, 3,
    "2026-01-01", "2027-01-01",
    3, 3,
    "2026-01-01", "2027-01-01",
    "2026-12-01", "2027-01-01",
    "2026-12-01", "2027-01-01",
  ]);
});

test("empty ledger produces empty currency groups", async () => {
  const connection = mockConnection([
    [],
    [],
  ]);

  const result =
    await loadAdmissionDashboardMetrics(
      connection,
      context,
      scope,
      period
    );

  assert.equal(result.due_members, 0);

  assert.deepEqual(
    result.outstanding.by_currency,
    []
  );

  assert.deepEqual(
    result.monthly.by_currency,
    []
  );

  assert.deepEqual(
    result.yearly.by_currency,
    []
  );
});

test("inconsistent ledger does not produce dashboard totals", async () => {
  const connection = mockConnection([
    [{
      ...outstanding("0.00", 0),
      invalid_count: 1,
    }],
  ]);

  await assert.rejects(
    loadAdmissionDashboardMetrics(
      connection,
      context,
      scope,
      period
    ),
    /reconciliation failed/
  );

  assert.equal(connection.calls.length, 1);
});

test("invalid or duplicate branch scope is rejected before SQL", async () => {
  for (const branchIds of [
    [],
    [0],
    [-1],
    ["3"],
    [3, 3],
  ]) {
    const connection = mockConnection([]);

    await assert.rejects(
      loadAdmissionDashboardMetrics(
        connection,
        context,
        { branchIds },
        period
      ),
      /Invalid admission dashboard scope/
    );

    assert.equal(connection.calls.length, 0);
  }
});

test("invalid collection amounts fail validation", async () => {
  const connection = mockConnection([
    [],
    [
      collection(
        "500.00",
        "0.00",
        "100.00",
        "0.00"
      ),
    ],
  ]);

  await assert.rejects(
    loadAdmissionDashboardMetrics(
      connection,
      context,
      scope,
      period
    ),
    /Invalid admission collection totals/
  );
});