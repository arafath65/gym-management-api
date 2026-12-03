"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getCombinedVisibility,
  combineCurrencyTotals,
  loadAdmissionFinancialTotals,
  loadProgramFinancialTotals,
  loadCombinedCollectionsSummary,
  loadAdmissionPaymentMethods,
} = require("../src/services/combinedCollectionsService");

const context = {
  organizationId: 3,
  branchId: 3,
};

const permissions = [
  "member_billing.reports.view",
  "member_programs.view",
  "member_program_billing.invoices.view",
  "member_program_billing.payments.view",
  "admission_fees.view",
  "admission_fees.reports.view",
  "member_billing.dashboard.expected_collection.view",
  "member_billing.dashboard.collected_collection.view",
  "member_billing.dashboard.outstanding_collection.view",
];

const visibility = {
  total_billed: true,
  total_collected: true,
  outstanding: true,
};

const money = (
  billed,
  collected,
  outstanding,
  currency = "LKR"
) => ({
  currency_code: currency,
  total_billed: billed,
  total_collected: collected,
  outstanding,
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

test("all required permissions enable combined totals", () => {
  const access = getCombinedVisibility(
    permissions
  );

  assert.equal(access.programs, true);
  assert.equal(access.admission, true);

  assert.deepEqual(
    access.metric_visibility,
    visibility
  );
});

test("missing category permission hides combined totals", () => {
  for (const key of [
    "admission_fees.view",
    "admission_fees.reports.view",
    "member_program_billing.invoices.view",
    "member_program_billing.payments.view",
  ]) {
    const access = getCombinedVisibility(
      permissions.filter(p => p !== key)
    );

    assert.equal(
      Object.values(
        access.metric_visibility
      ).some(Boolean),
      false
    );
  }
});

test("individual financial permissions remain enforced", () => {
  const access = getCombinedVisibility(
    permissions.filter(
      p => p !==
        "member_billing.dashboard.outstanding_collection.view"
    )
  );

  assert.equal(
    access.metric_visibility.total_billed,
    true
  );

  assert.equal(
    access.metric_visibility.total_collected,
    true
  );

  assert.equal(
    access.metric_visibility.outstanding,
    false
  );
});

test("combined totals preserve exact cents and currencies", () => {
  const result = combineCurrencyTotals(
    [
      [
        money(
          "20000.11",
          "5000.01",
          "15000.10"
        ),
      ],
      [
        money(
          "8500.22",
          "0.00",
          "8500.22"
        ),
        money(
          "50.00",
          "10.00",
          "40.00",
          "USD"
        ),
      ],
      [
        money(
          "10000.33",
          "3000.03",
          "7000.30"
        ),
      ],
    ],
    visibility
  );

  assert.deepEqual(result, [
    money(
      "38500.66",
      "8000.04",
      "30500.62"
    ),
    money(
      "50.00",
      "10.00",
      "40.00",
      "USD"
    ),
  ]);
});

test("restricted metric is null rather than zero", () => {
  const result = combineCurrencyTotals(
    [
      [money("100.00", "50.00", "50.00")],
      [],
      [],
    ],
    {
      ...visibility,
      outstanding: false,
    }
  );

  assert.equal(
    result[0].outstanding,
    null
  );

  assert.equal(
    result[0].total_billed,
    "100.00"
  );
});

test("negative net collections are supported", () => {
  const result = combineCurrencyTotals(
    [
      [money("0.00", "10.00", "0.00")],
      [money("0.00", "-20.00", "0.00")],
      [],
    ],
    visibility
  );

  assert.equal(
    result[0].total_collected,
    "-10.00"
  );
});

test("duplicate currency groups are rejected", () => {
  assert.throws(
    () => combineCurrencyTotals(
      [
        [
          money("1.00", "0.00", "1.00"),
          money("2.00", "0.00", "2.00"),
        ],
        [],
        [],
      ],
      visibility
    ),
    /duplicate currency/
  );
});

test("empty financial categories are valid", () => {
  assert.deepEqual(
    combineCurrencyTotals(
      [[], [], []],
      visibility
    ),
    []
  );
});

test("restricted combined summary performs no queries", async () => {
  const connection = mockConnection([]);

  const result =
    await loadCombinedCollectionsSummary(
      connection,
      context,
      [],
      []
    );

  assert.equal(
    result.status,
    "restricted"
  );

  assert.equal(
    result.financial_totals,
    null
  );

  assert.equal(
    connection.calls.length,
    0
  );
});

test("admission totals include refunds in net collections", async () => {
  const connection = mockConnection([
    [{
      currency_code: "LKR",
      invalid_count: 0,
      total_billed: "8500.00",
      outstanding: "6500.00",
    }],
    [{
      currency_code: "LKR",
      total_collected: "2000.00",
    }],
  ]);

  const result =
    await loadAdmissionFinancialTotals(
      connection,
      context
    );

  assert.deepEqual(result, [
    money(
      "8500.00",
      "2000.00",
      "6500.00"
    ),
  ]);

  assert.match(
    connection.calls[1].sql,
    /-r\.refund_amount/
  );

  assert.deepEqual(
    connection.calls[1].params,
    [3, 3, 3, 3]
  );
});

test("inconsistent admission ledger rejects summary", async () => {
  const connection = mockConnection([
    [{
      currency_code: "LKR",
      invalid_count: 1,
      total_billed: "100.00",
      outstanding: "-5.00",
    }],
  ]);

  await assert.rejects(
    loadAdmissionFinancialTotals(
      connection,
      context
    ),
    /reconciliation failed/
  );
});

test("program summary uses invoice and transaction branch", async () => {
  const connection = mockConnection([
    [{
      currency_code: "LKR",
      total_billed: "5000.00",
      outstanding: "2000.00",
    }],
    [{
      currency_code: "LKR",
      total_collected: "3000.00",
    }],
  ]);

  const result =
    await loadProgramFinancialTotals(
      connection,
      context
    );

  assert.deepEqual(result, [
    money(
      "5000.00",
      "3000.00",
      "2000.00"
    ),
  ]);

  assert.match(
    connection.calls[0].sql,
    /i\.branch_id = \?/
  );

  assert.deepEqual(
    connection.calls[0].params,
    [3, 3]
  );

  assert.deepEqual(
    connection.calls[1].params,
    [3, 3]
  );
});

test("combined service integrates all three categories", async () => {
  const connection = mockConnection([
    [{
      currency_code: "LKR",
      invalid_count: 0,
      total_billed: "8500.00",
      outstanding: "8500.00",
    }],
    [],
    [{
      currency_code: "LKR",
      total_billed: "5000.00",
      outstanding: "2000.00",
    }],
    [{
      currency_code: "LKR",
      total_collected: "3000.00",
    }],
  ]);

  const result =
    await loadCombinedCollectionsSummary(
      connection,
      context,
      [
        money(
          "10000.00",
          "5000.00",
          "5000.00"
        ),
      ],
      permissions
    );

  assert.equal(
    result.status,
    "available"
  );

  assert.deepEqual(
    result.financial_totals,
    [
      money(
        "23500.00",
        "8000.00",
        "15500.00"
      ),
    ]
  );
});

test("admission split payment methods retain category", async () => {
  const connection = mockConnection([
    [],
    [
      {
        currency_code: "LKR",
        payment_method: "cash",
        card_type: null,
        gross_amount: "1000.00",
        receipt_count: 1,
        method_entry_count: 1,
      },
      {
        currency_code: "LKR",
        payment_method: "card",
        card_type: "visa",
        gross_amount: "1500.00",
        receipt_count: 1,
        method_entry_count: 1,
      },
    ],
  ]);

  const result =
    await loadAdmissionPaymentMethods(
      connection,
      context
    );

  assert.equal(result.length, 2);

  assert.equal(
    result[0].payment_scope,
    "admission"
  );

  assert.equal(
    result[1].card_type,
    "visa"
  );

  assert.equal(
    result[1].gross_amount,
    "1500.00"
  );

  assert.match(
    connection.calls[0].sql,
    /COALESCE\(SUM\(d\.amount\), 0\.00\) <> p\.amount/
  );
});

test("unreconciled payment methods reject breakdown", async () => {
  const connection = mockConnection([
    [{ payment_id: 1 }],
  ]);

  await assert.rejects(
    loadAdmissionPaymentMethods(
      connection,
      context
    ),
    /do not reconcile/
  );

  assert.equal(connection.calls.length, 1);
});

test("no admission payments returns empty method groups", async () => {
  const connection = mockConnection([
    [],
    [],
  ]);

  assert.deepEqual(
    await loadAdmissionPaymentMethods(
      connection,
      context
    ),
    []
  );
});

test("invalid scope is rejected before SQL", async () => {
  const connection = mockConnection([]);

  await assert.rejects(
    loadAdmissionFinancialTotals(
      connection,
      {
        organizationId: 3,
        branchId: 0,
      }
    ),
    /Invalid combined collection scope/
  );

  assert.equal(connection.calls.length, 0);
});