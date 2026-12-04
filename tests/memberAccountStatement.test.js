"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  BASE_PERMISSIONS,
  CATEGORY_PERMISSIONS,
  parseStatementConfig,
  buildStatementQueries,
  calculateStatement,
} = require(
  "../src/services/memberAccountStatementService"
);

class ReportError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const permissions = new Set([
  ...BASE_PERMISSIONS,

  ...Object.values(
    CATEGORY_PERMISSIONS
  ).flat(),

  "member_billing.reports.export",
]);

const scope = {
  organizationId: 3,
  ids: [3],
};

const period = {
  from: "2026-12-01",
  to: "2026-12-31",
};

const branches = new Set([
  3,
  4,
]);

function event(
  id,
  type,
  date,
  amount,
  overrides = {}
) {
  return {
    record_id: String(id),
    invoice_id: "1",
    invoice_number: "INV-1",

    category_key: "membership",

    event_type: type,

    event_date:
      `${date} 10:00:00`,

    currency_code: "LKR",
    invoice_currency: "LKR",

    amount,

    branch_id: "3",
    invoice_branch_id: "3",

    branch_name: "Colombo",

    reference_number: `REF-${id}`,

    ...overrides,
  };
}

function calculate(events) {
  return calculateStatement(
    events,
    period,
    branches,
    ReportError
  );
}

test("all billing categories are included", () => {
  const config =
    parseStatementConfig(
      {
        member_id: "8",
      },
      permissions,
      ReportError
    );

  assert.deepEqual(
    config.coverage,
    [
      "admission",
      "membership",
      "program",
    ]
  );
});

test("single category permission is sufficient", () => {
  const config =
    parseStatementConfig(
      {
        member_id: "8",
        category: "admission",
      },
      new Set([
        ...BASE_PERMISSIONS,
        ...CATEGORY_PERMISSIONS.admission,
      ]),
      ReportError
    );

  assert.deepEqual(
    config.coverage,
    ["admission"]
  );
});

test("combined statement does not expose unauthorized categories", () => {
  assert.throws(
    () => parseStatementConfig(
      {
        member_id: "8",
      },
      new Set([
        ...BASE_PERMISSIONS,
        ...CATEGORY_PERMISSIONS.admission,
      ]),
      ReportError
    ),
    { status: 403 }
  );
});

test("statement exports require export permission", () => {
  const restricted = new Set(
    permissions
  );

  restricted.delete(
    "member_billing.reports.export"
  );

  assert.throws(
    () => parseStatementConfig(
      {
        member_id: "8",
        export_all: "1",
      },
      restricted,
      ReportError
    ),
    { status: 403 }
  );
});

test("invalid member IDs and filters are rejected", () => {
  for (const query of [
    { member_id: "0" },
    { member_id: "-1" },
    { member_id: "1 OR 1=1" },
    { member_id: ["1", "2"] },
    { member_id: "9007199254740992" },
    { member_id: "1", category: "unknown" },
    { member_id: "1", export_all: "yes" },
    { member_id: "1", export_all: "1", page: "2" },
    { member_id: "1", page: ["1"] },
    { member_id: "1", group_by: "staff" },
  ]) {
    assert.throws(
      () => parseStatementConfig(
        query,
        permissions,
        ReportError
      ),
      { status: 400 }
    );
  }
});

test("membership payment credits use allocated amounts", () => {
  const queries =
    buildStatementQueries(
      "membership",
      scope,
      8,
      period.to
    );

  const payment = queries.find(
    query => query.type === "payment"
  );

  assert.match(
    payment.sql,
    /member_membership_payment_allocations/
  );

  assert.match(
    payment.sql,
    /CAST\(a\.allocated_amount AS CHAR\)/
  );

  assert.match(
    payment.sql,
    /i\.primary_member_id = \?/
  );

  assert.match(
    payment.sql,
    /p\.status = 'posted'/
  );

  assert.doesNotMatch(
    payment.sql,
    /CAST\(p\.amount AS CHAR\)/
  );
});

test("membership refunds reference original allocations", () => {
  const query =
    buildStatementQueries(
      "membership",
      scope,
      8,
      period.to
    ).find(
      query => query.type === "refund"
    );

  assert.match(
    query.sql,
    /r\.payment_allocation_id = a\.id/
  );

  assert.match(
    query.sql,
    /r\.status = 'posted'/
  );
});

test("program ledger excludes unsupported adjustments", () => {
  const queries =
    buildStatementQueries(
      "program",
      scope,
      8,
      period.to
    );

  assert.deepEqual(
    queries.map(query => query.type),
    [
      "invoice",
      "payment",
    ]
  );
});

test("admission ledger includes all supported entry types", () => {
  const queries =
    buildStatementQueries(
      "admission",
      scope,
      8,
      period.to
    );

  assert.deepEqual(
    queries.map(query => query.type),
    [
      "invoice",
      "payment",
      "refund",
      "waiver",
    ]
  );
});

test("queries preserve tenant, invoice branch and end date scope", () => {
  for (const category of [
    "admission",
    "membership",
    "program",
  ]) {
    const queries =
      buildStatementQueries(
        category,
        {
          ...scope,
          ids: [3, 4],
        },
        8,
        period.to
      );

    for (const query of queries) {
      assert.match(
        query.sql,
        /i\.organization_id = \?/
      );

      assert.match(
        query.sql,
        /i\.branch_id IN \(\?, \?\)/
      );

      assert.match(
        query.sql,
        /i\.status = 'issued'/
      );

      assert.deepEqual(
        query.params,
        [
          3,
          8,
          3,
          4,
          period.to,

          ...(query.type === "invoice"
            ? []
            : [period.to]),
        ]
      );
    }
  }
});

test("opening balance includes transactions before selected period", () => {
  const result = calculate([
    event(
      1,
      "invoice",
      "2026-11-01",
      "10000.00"
    ),

    event(
      2,
      "payment",
      "2026-11-20",
      "3000.00"
    ),

    event(
      3,
      "payment",
      "2026-12-01",
      "2000.00"
    ),
  ]);

  assert.equal(
    result.summary[0].opening_balance,
    "7000.00"
  );

  assert.equal(
    result.summary[0].closing_balance,
    "5000.00"
  );

  assert.equal(
    result.rows.length,
    1
  );

  assert.equal(
    result.rows[0].running_balance,
    "5000.00"
  );
});

test("refunds and waivers move balances in opposite directions", () => {
  const result = calculate([
    event(
      1,
      "invoice",
      "2026-11-01",
      "10000.00"
    ),

    event(
      2,
      "payment",
      "2026-11-20",
      "3000.00"
    ),

    event(
      3,
      "payment",
      "2026-12-01",
      "2000.00"
    ),

    event(
      4,
      "refund",
      "2026-12-02",
      "500.00"
    ),

    event(
      5,
      "waiver",
      "2026-12-03",
      "1000.00"
    ),
  ]);

  assert.equal(
    result.summary[0].opening_balance,
    "7000.00"
  );

  assert.equal(
    result.summary[0].total_debits,
    "500.00"
  );

  assert.equal(
    result.summary[0].total_credits,
    "3000.00"
  );

  assert.equal(
    result.summary[0].closing_balance,
    "4500.00"
  );

  assert.deepEqual(
    result.rows.map(
      row => row.running_balance
    ),
    [
      "5000.00",
      "5500.00",
      "4500.00",
    ]
  );
});

test("different currencies never share a running balance", () => {
  const result = calculate([
    event(
      1,
      "invoice",
      "2026-12-01",
      "1500.00"
    ),

    event(
      2,
      "invoice",
      "2026-12-01",
      "50.00",
      {
        invoice_id: "2",
        currency_code: "USD",
        invoice_currency: "USD",
      }
    ),
  ]);

  assert.equal(
    result.summary.find(
      row => row.currency_code === "LKR"
    ).closing_balance,
    "1500.00"
  );

  assert.equal(
    result.summary.find(
      row => row.currency_code === "USD"
    ).closing_balance,
    "50.00"
  );
});

test("decimal arithmetic is exact", () => {
  const result = calculate([
    event(
      1,
      "invoice",
      "2026-12-01",
      "0.30"
    ),

    event(
      2,
      "payment",
      "2026-12-02",
      "0.10"
    ),

    event(
      3,
      "payment",
      "2026-12-03",
      "0.20"
    ),
  ]);

  assert.equal(
    result.summary[0].closing_balance,
    "0.00"
  );
});

test("authorized cross-branch payment reduces invoice balance", () => {
  const result = calculate([
    event(
      1,
      "invoice",
      "2026-12-01",
      "1000.00"
    ),

    event(
      2,
      "payment",
      "2026-12-02",
      "300.00",
      {
        branch_id: "4",
      }
    ),
  ]);

  assert.equal(
    result.summary[0].closing_balance,
    "700.00"
  );
});

test("unauthorized linked transaction fails rather than hiding credits", () => {
  assert.throws(
    () => calculate([
      event(
        1,
        "invoice",
        "2026-12-01",
        "1000.00"
      ),

      event(
        2,
        "payment",
        "2026-12-02",
        "300.00",
        {
          branch_id: "99",
        }
      ),
    ]),
    { status: 403 }
  );
});

test("duplicate allocation records are rejected", () => {
  const invoice = event(
    1,
    "invoice",
    "2026-12-01",
    "1000.00"
  );

  const payment = event(
    2,
    "payment",
    "2026-12-02",
    "300.00"
  );

  assert.throws(
    () => calculate([
      invoice,
      payment,
      payment,
    ]),
    /Duplicate/
  );
});

test("currency mismatch is rejected", () => {
  assert.throws(
    () => calculate([
      event(
        1,
        "invoice",
        "2026-12-01",
        "1000.00"
      ),

      event(
        2,
        "payment",
        "2026-12-02",
        "300.00",
        {
          currency_code: "USD",
        }
      ),
    ]),
    /Invalid statement ledger/
  );
});

test("opening-only account remains visible", () => {
  const result = calculate([
    event(
      1,
      "invoice",
      "2026-11-01",
      "1000.00"
    ),
  ]);

  assert.equal(
    result.rows.length,
    0
  );

  assert.equal(
    result.summary[0].opening_balance,
    "1000.00"
  );

  assert.equal(
    result.summary[0].closing_balance,
    "1000.00"
  );
});

test("empty account produces no fabricated currencies", () => {
  const result = calculate([]);

  assert.deepEqual(
    result.summary,
    []
  );

  assert.deepEqual(
    result.rows,
    []
  );

  assert.deepEqual(
    result.chart,
    []
  );
});