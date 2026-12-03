"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getFinancialReport,
  getRevenueConfig,
  buildSource,
  buildPaymentMethodBreakdown,
} = require("../src/controllers/financialReportsController");

const scope = {
  organizationId: 3,
  activeBranchId: 3,
  branchId: 3,
  userId: 1,
  ids: [3],
  type: "branch",
};

const period = {
  from: "2026-12-01",
  to: "2026-12-31",
};

function mockConnection(responses) {
  const calls = [];

  return {
    calls,

    async query(sql, params) {
      const index = calls.length;

      calls.push({ sql, params });

      assert.ok(index < responses.length);

      return [responses[index]];
    },
  };
}

test("default revenue report includes all billing categories", () => {
  const config = getRevenueConfig({});

  assert.deepEqual(config.coverage, [
    "admission",
    "membership",
    "program",
  ]);

  assert.deepEqual(
    new Set(config.sources),
    new Set([
      "admission",
      "admission_refund",
      "membership",
      "refund",
      "program",
    ])
  );

  assert.deepEqual(config.filters, {
    category: "all",
    group_by: "date",
  });
});

test("admission-only report excludes other payment sources", () => {
  const config = getRevenueConfig({
    category: "admission",
  });

  assert.deepEqual(config.sources, [
    "admission",
    "admission_refund",
  ]);

  assert.deepEqual(config.coverage, [
    "admission",
  ]);

  assert.ok(
    config.permissions.includes("admission_fees.view")
  );

  assert.ok(
    config.permissions.includes(
      "admission_fees.reports.view"
    )
  );

  assert.ok(
    !config.permissions.includes(
      "member_program_billing.payments.view"
    )
  );
});

test("membership and program category filters are independent", () => {
  const membership = getRevenueConfig({
    category: "membership",
  });

  const program = getRevenueConfig({
    category: "program",
  });

  assert.deepEqual(membership.sources, [
    "membership",
    "refund",
  ]);

  assert.deepEqual(program.sources, [
    "program",
  ]);
});

test("only approved SQL grouping expressions are accepted", () => {
  assert.equal(
    getRevenueConfig({ group_by: "date" }).group,
    "LEFT(event_date, 10)"
  );

  assert.equal(
    getRevenueConfig({ group_by: "month" }).group,
    "LEFT(event_date, 7)"
  );

  assert.equal(
    getRevenueConfig({ group_by: "category" }).group,
    "category"
  );

  assert.throws(
    () => getRevenueConfig({
      group_by: "amount; DROP TABLE members",
    }),
    { status: 400 }
  );

  assert.throws(
    () => getRevenueConfig({
      group_by: ["date", "category"],
    }),
    { status: 400 }
  );
});

test("invalid or unsupported filters are rejected", () => {
  assert.throws(
    () => getRevenueConfig({ category: "unknown" }),
    { status: 400 }
  );

  assert.throws(
    () => getRevenueConfig({
      category: ["membership", "program"],
    }),
    { status: 400 }
  );

  assert.throws(
    () => getRevenueConfig({
      plan_id: "12",
    }),
    { status: 400 }
  );

  assert.throws(
    () => getRevenueConfig({
      payment_method: "cash",
    }),
    { status: 400 }
  );
});

test("all-category report requires every category permission", () => {
  const config = getRevenueConfig({});

  for (const permission of [
    "admission_fees.view",
    "admission_fees.reports.view",
    "member_billing.payments.view",
    "member_billing.refunds.view",
    "member_program_billing.payments.view",
  ]) {
    assert.ok(
      config.permissions.includes(permission)
    );
  }

  assert.equal(
    new Set(config.permissions).size,
    config.permissions.length
  );
});

test("revenue sources retain branch scope and refund signs", () => {
  const config = getRevenueConfig({});

  for (const name of config.sources) {
    const source = buildSource(
      name,
      scope,
      period,
      "revenue",
      false,
      false
    );

    assert.deepEqual(source.params, [
      3,
      3,
      "2026-12-01",
      "2026-12-31",
    ]);

    assert.match(
      source.sql,
      /NULL AS member_contact/
    );

    if (
      name === "refund" ||
      name === "admission_refund"
    ) {
      assert.match(
        source.sql,
        /-r\.refund_amount AS amount/
      );
    }
  }
});

test("program-only breakdown queries only program payments", async () => {
  const connection = mockConnection([
    [{ invalid_count: 0 }],

    [{
      currency_code: "LKR",
      method_code: "cash",
      gross_amount: "1500.00",
    }],
  ]);

  const result =
    await buildPaymentMethodBreakdown(
      connection,
      scope,
      period,
      [{
        currency_code: "LKR",
        gross_received: "1500.00",
      }],
      "revenue",
      ["program"]
    );

  assert.equal(connection.calls.length, 2);

  for (const call of connection.calls) {
    assert.match(
      call.sql,
      /member_program_payments/
    );

    assert.doesNotMatch(
      call.sql,
      /member_admission_payments|member_membership_payments/
    );
  }

  assert.equal(result.rows[0].amount, "1500.00");
});

test("unified payment methods reconcile across all categories", async () => {
  const connection = mockConnection([
    [{ invalid_count: 0 }],

    [{
      currency_code: "LKR",
      method_code: "cash",
      gross_amount: "1000.25",
    }],

    [{ invalid_count: 0 }],

    [{
      currency_code: "LKR",
      method_code: "cash",
      gross_amount: "500.15",
    }],

    [{ invalid_count: 0 }],

    [{
      currency_code: "LKR",
      method_code: "card",
      gross_amount: "2000.10",
    }],
  ]);

  const result =
    await buildPaymentMethodBreakdown(
      connection,
      scope,
      period,
      [{
        currency_code: "LKR",
        gross_received: "3500.50",
      }],
      "revenue",
      getRevenueConfig({}).sources
    );

  assert.equal(connection.calls.length, 6);

  assert.equal(
    result.rows.find(
      row => row.method === "cash"
    ).amount,
    "1500.40"
  );

  assert.equal(
    result.rows.find(
      row => row.method === "card"
    ).amount,
    "2000.10"
  );

  assert.match(
    connection.calls[0].sql,
    /COUNT\(d\.payment_id\) = 0 OR/
  );

  assert.equal(result.error, null);
});

test("unknown payment source cannot select an SQL table", async () => {
  const connection = mockConnection([]);

  await assert.rejects(
    buildPaymentMethodBreakdown(
      connection,
      scope,
      period,
      [],
      "revenue",
      ["unknown_table"]
    ),
    /Invalid revenue payment method scope/
  );

  assert.equal(connection.calls.length, 0);
});

test("all-category access cannot silently omit admission", async () => {
  let statusCode;
  let body;

  await getFinancialReport(
    {
      params: {
        report: "revenue",
      },

      query: {
        category: "all",
        ...period,
      },

      gymStaff: {
        permissions: [
          "member_billing.reports.view",
          "member_billing.payments.view",
          "member_billing.refunds.view",
          "member_program_billing.payments.view",
        ],
      },
    },

    {
      status(code) {
        statusCode = code;
        return this;
      },

      json(response) {
        body = response;
        return this;
      },
    }
  );

  assert.equal(statusCode, 403);
  assert.equal(body.success, false);
  assert.match(body.message, /admission_fees/);
});