"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getFinancialReport,
  buildSource,
  buildPaymentMethodBreakdown,
  resolveScope,
  parsePeriod,
} = require("../src/controllers/financialReportsController");

const scope = {
  organizationId: 3,
  activeBranchId: 3,
  userId: 1,
  type: "branch",
  branchId: 3,
  ids: [3],
};

const period = {
  from: "2026-12-01",
  to: "2026-12-31",
};

const mockConnection = (responses) => {
  const calls = [];

  return {
    calls,

    async query(sql, params) {
      const index = calls.length;

      calls.push({ sql, params });

      assert.ok(
        index < responses.length,
        "Unexpected database query"
      );

      return [responses[index]];
    },
  };
};

test("admission payments use posted transactions", () => {
  const source = buildSource(
    "admission",
    scope,
    period,
    "admission",
    true,
    true
  );

  assert.match(
    source.sql,
    /FROM member_admission_payments p/
  );

  assert.match(
    source.sql,
    /p\.status = 'posted'/
  );

  assert.match(
    source.sql,
    /p\.amount AS amount/
  );

  assert.match(
    source.sql,
    /'Admission Fees' AS category/
  );

  assert.match(
    source.sql,
    /p\.organization_id = \?/
  );

  assert.match(
    source.sql,
    /p\.branch_id IN \(\?\)/
  );

  assert.match(
    source.sql,
    /p\.payment_date < DATE_ADD/
  );

  assert.deepEqual(source.params, [
    3,
    3,
    "2026-12-01",
    "2026-12-31",
  ]);
});

test("posted admission refunds reduce net collections", () => {
  const source = buildSource(
    "admission_refund",
    scope,
    period,
    "admission",
    true,
    true
  );

  assert.match(
    source.sql,
    /FROM member_admission_refunds r/
  );

  assert.match(
    source.sql,
    /-r\.refund_amount AS amount/
  );

  assert.match(
    source.sql,
    /r\.status = 'posted'/
  );

  assert.match(
    source.sql,
    /p\.status = 'posted'/
  );

  assert.match(
    source.sql,
    /p\.organization_id = r\.organization_id/
  );

  assert.match(
    source.sql,
    /p\.id = r\.payment_id/
  );

  assert.deepEqual(
    source.params,
    [3, 3, "2026-12-01", "2026-12-31"]
  );
});

test("refund-specific reports use positive refund amounts", () => {
  const source = buildSource(
    "admission_refund",
    scope,
    period,
    "refunds",
    false,
    false
  );

  assert.match(
    source.sql,
    /r\.refund_amount AS amount/
  );

  assert.doesNotMatch(
    source.sql,
    /-r\.refund_amount AS amount/
  );
});

test("member and staff details remain permission protected", () => {
  const source = buildSource(
    "admission",
    scope,
    period,
    "admission",
    false,
    false
  );

  assert.match(
    source.sql,
    /NULL AS member_code/
  );

  assert.match(
    source.sql,
    /NULL AS member_name/
  );

  assert.match(
    source.sql,
    /NULL AS member_contact/
  );

  assert.match(
    source.sql,
    /NULL AS staff_name/
  );

  assert.doesNotMatch(
    source.sql,
    /LEFT JOIN members m/
  );

  assert.doesNotMatch(
    source.sql,
    /LEFT JOIN users u/
  );
});

test("multiple authorized branches use separate SQL parameters", () => {
  const source = buildSource(
    "admission",
    {
      ...scope,
      ids: [3, 5],
    },
    period,
    "admission",
    false,
    false
  );

  assert.match(
    source.sql,
    /p\.branch_id IN \(\?, \?\)/
  );

  assert.deepEqual(source.params, [
    3,
    3,
    5,
    "2026-12-01",
    "2026-12-31",
  ]);
});

test("admission report reconciles split payments", async () => {
  const connection = mockConnection([
    [{ invalid_count: 0 }],
    [
      {
        currency_code: "LKR",
        method_code: "cash",
        gross_amount: "1000.00",
      },
      {
        currency_code: "LKR",
        method_code: "card",
        gross_amount: "1500.00",
      },
    ],
  ]);

  const result =
    await buildPaymentMethodBreakdown(
      connection,
      scope,
      period,
      [
        {
          currency_code: "LKR",
          gross_received: "2500.00",
        },
      ],
      "admission"
    );

  assert.equal(result.error, null);
  assert.equal(result.rows.length, 2);

  assert.equal(
    result.rows.find(
      row => row.method === "cash"
    ).amount,
    "1000.00"
  );

  assert.equal(
    result.rows.find(
      row => row.method === "card"
    ).amount,
    "1500.00"
  );

  assert.equal(
    connection.calls.length,
    2
  );

  for (const call of connection.calls) {
    assert.match(
      call.sql,
      /member_admission_payments/
    );

    assert.match(
      call.sql,
      /member_admission_payment_methods/
    );

    assert.doesNotMatch(
      call.sql,
      /member_membership_payments/
    );

    assert.deepEqual(call.params, [
      3,
      3,
      "2026-12-01",
      "2026-12-31",
    ]);
  }

  assert.match(
    connection.calls[0].sql,
    /COUNT\(d\.payment_id\) = 0 OR/
  );
});

test("incomplete admission payment methods are rejected", async () => {
  const connection = mockConnection([
    [{ invalid_count: 1 }],
  ]);

  await assert.rejects(
    buildPaymentMethodBreakdown(
      connection,
      scope,
      period,
      [],
      "admission"
    ),
    /payment method totals do not reconcile/
  );

  assert.equal(
    connection.calls.length,
    1
  );
});

test("admission method totals must equal gross payments", async () => {
  const connection = mockConnection([
    [{ invalid_count: 0 }],
    [
      {
        currency_code: "LKR",
        method_code: "cash",
        gross_amount: "900.00",
      },
    ],
  ]);

  await assert.rejects(
    buildPaymentMethodBreakdown(
      connection,
      scope,
      period,
      [
        {
          currency_code: "LKR",
          gross_received: "1000.00",
        },
      ],
      "admission"
    ),
    /Payment method totals differ/
  );
});

test("empty admission collection period is valid", async () => {
  const connection = mockConnection([
    [{ invalid_count: 0 }],
    [],
  ]);

  const result =
    await buildPaymentMethodBreakdown(
      connection,
      scope,
      period,
      [],
      "admission"
    );

  assert.deepEqual(
    result.rows,
    []
  );

  assert.equal(
    result.error,
    null
  );
});

test("existing collection breakdown excludes admission for now", async () => {
  const connection = mockConnection([
    [{ invalid_count: 0 }],
    [],
    [{ invalid_count: 0 }],
    [],
  ]);

  await buildPaymentMethodBreakdown(
    connection,
    scope,
    period,
    [],
    "monthly"
  );

  assert.equal(
    connection.calls.length,
    4
  );

  assert.match(
    connection.calls[0].sql,
    /member_membership_payments/
  );

  assert.match(
    connection.calls[2].sql,
    /member_program_payments/
  );

  for (const call of connection.calls) {
    assert.doesNotMatch(
      call.sql,
      /member_admission_payments/
    );

    assert.doesNotMatch(
      call.sql,
      /COUNT\(d\.payment_id\) = 0 OR/
    );
  }
});

test("unauthorized branch is rejected", () => {
  const request = {
    gymStaff: {
      organizationId: 3,
      branchId: 3,
      userId: 1,
      branches: [
        { id: 3 },
      ],
    },
    query: {
      branch_id: "999999",
    },
  };

  assert.throws(
    () => resolveScope(request),
    { status: 403 }
  );
});

test("admission report validates the date range", () => {
  assert.deepEqual(
    parsePeriod(
      { query: period },
      false,
      "admission"
    ),
    period
  );

  assert.throws(
    () => parsePeriod(
      {
        query: {
          from: "2026-01-01",
          to: "2027-12-31",
        },
      },
      false,
      "admission"
    ),
    { status: 400 }
  );

  assert.throws(
    () => parsePeriod(
      {
        query: {
          from: "2026-12-31",
          to: "2026-12-01",
        },
      },
      false,
      "admission"
    ),
    { status: 400 }
  );
});

test("admission report requires admission permissions", async () => {
  for (const permissions of [
    [],
    ["member_billing.reports.view"],
    [
      "member_billing.reports.view",
      "admission_fees.view",
    ],
    [
      "member_billing.reports.view",
      "admission_fees.reports.view",
    ],
  ]) {
    let statusCode;
    let response;

    const res = {
      status(code) {
        statusCode = code;
        return this;
      },

      json(body) {
        response = body;
        return this;
      },
    };

    await getFinancialReport(
      {
        params: {
          report: "admission",
        },
        gymStaff: {
          permissions,
        },
        query: {},
      },
      res
    );

    assert.equal(
      statusCode,
      403
    );

    assert.equal(
      response.success,
      false
    );
  }
});