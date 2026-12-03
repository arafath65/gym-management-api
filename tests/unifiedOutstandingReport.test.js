"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getFinancialReport,
  getDuesConfig,
  getRevenueConfig,
  buildSource,
  parsePeriod,
  validateAdmissionDueLedger,
} = require(
  "../src/controllers/financialReportsController"
);

const scope = {
  organizationId: 3,
  activeBranchId: 3,
  branchId: 3,
  userId: 1,
  ids: [3],
  type: "branch",
};

const period = {
  from: null,
  to: null,
};

const mockConnection = (invalidCount) => {
  const calls = [];

  return {
    calls,

    async query(sql, params) {
      calls.push({
        sql,
        params,
      });

      return [[{
        invalid_count: invalidCount,
      }]];
    },
  };
};

test("all outstanding categories are included", () => {
  const config = getDuesConfig();

  assert.deepEqual(config.sources, [
    "admission_due",
    "membership_due",
    "program_due",
  ]);

  assert.deepEqual(config.coverage, [
    "admission",
    "membership",
    "program",
  ]);

  assert.equal(config.snapshot, true);

  assert.equal(config.group, "category");

  assert.equal(config.filters.category, "all");
});

test("admission dues require admission report permissions", () => {
  const config = getDuesConfig({
    category: "admission",
  });

  assert.deepEqual(
    config.sources,
    ["admission_due"]
  );

  assert.ok(
    config.permissions.includes(
      "admission_fees.view"
    )
  );

  assert.ok(
    config.permissions.includes(
      "admission_fees.reports.view"
    )
  );

  assert.ok(
    config.permissions.includes(
      "member_billing.dashboard.outstanding_collection.view"
    )
  );

  assert.ok(
    !config.permissions.includes(
      "member_billing.invoices.view"
    )
  );
});

test("membership and program outstanding permissions are independent", () => {
  const membership = getDuesConfig({
    category: "membership",
  });

  const program = getDuesConfig({
    category: "program",
  });

  assert.deepEqual(
    membership.sources,
    ["membership_due"]
  );

  assert.deepEqual(
    program.sources,
    ["program_due"]
  );

  assert.ok(
    membership.permissions.includes(
      "member_billing.waivers.view"
    )
  );

  assert.ok(
    program.permissions.includes(
      "member_program_billing.invoices.view"
    )
  );

  assert.ok(
    !program.permissions.includes(
      "admission_fees.view"
    )
  );
});

test("unsupported outstanding filters are rejected", () => {
  for (const query of [
    { category: "invalid" },

    { category: ["admission", "membership"] },

    { from: "2026-01-01" },

    { to: "2026-12-31" },

    { status: "overdue" },

    { plan_id: "1" },

    { q: "member" },
  ]) {
    assert.throws(
      () => getDuesConfig(query),
      { status: 400 }
    );
  }
});

test("outstanding uses a current snapshot without a date range", () => {
  assert.deepEqual(
    parsePeriod(
      { query: {} },
      true,
      "dues"
    ),
    {
      from: null,
      to: null,
    }
  );
});

test("admission invoice query uses the issued ledger", () => {
  const source = buildSource(
    "admission_due",
    scope,
    period,
    "dues",
    true,
    false
  );

  assert.match(
    source.sql,
    /FROM member_admission_invoices i/
  );

  assert.match(
    source.sql,
    /i\.status = 'issued'/
  );

  assert.match(
    source.sql,
    /'Admission Fees' AS category/
  );

  assert.match(
    source.sql,
    /'outstanding' AS event_type/
  );

  assert.match(
    source.sql,
    /FROM member_admission_payments p/
  );

  assert.match(
    source.sql,
    /FROM member_admission_refunds r/
  );

  assert.match(
    source.sql,
    /FROM member_admission_invoice_waivers w/
  );

  assert.match(
    source.sql,
    /p\.status = 'posted'/
  );

  assert.match(
    source.sql,
    /r\.status = 'posted'/
  );

  assert.match(
    source.sql,
    /w\.status = 'posted'/
  );

  assert.match(
    source.sql,
    /m\.id = i\.member_id/
  );

  assert.deepEqual(
    source.params,
    [3, 3]
  );

  assert.doesNotMatch(
    source.sql,
    /DATE_ADD/
  );
});

test("admission outstanding protects member contact details", () => {
  const source = buildSource(
    "admission_due",
    scope,
    period,
    "dues",
    false,
    false
  );

  assert.match(
    source.sql,
    /NULL AS member_name/
  );

  assert.match(
    source.sql,
    /NULL AS member_contact/
  );

  assert.doesNotMatch(
    source.sql,
    /LEFT JOIN members m/
  );
});

test("multiple branches use authorized SQL placeholders", () => {
  const source = buildSource(
    "admission_due",
    {
      ...scope,
      ids: [3, 4],
    },
    period,
    "dues",
    false,
    false
  );

  assert.match(
    source.sql,
    /i\.branch_id IN \(\?, \?\)/
  );

  assert.deepEqual(
    source.params,
    [3, 3, 4]
  );
});

test("consistent admission ledger passes validation", async () => {
  const connection = mockConnection(0);

  await validateAdmissionDueLedger(
    connection,
    scope
  );

  assert.equal(
    connection.calls.length,
    1
  );

  assert.deepEqual(
    connection.calls[0].params,
    [3, 3]
  );

  assert.match(
    connection.calls[0].sql,
    /COUNT\(\*\) AS invalid_count/
  );

  assert.match(
    connection.calls[0].sql,
    /i\.status = 'issued'/
  );
});

test("inconsistent admission balances are not silently hidden", async () => {
  const connection = mockConnection(1);

  await assert.rejects(
    validateAdmissionDueLedger(
      connection,
      scope
    ),
    /ledger could not be reconciled/
  );
});

test("missing ledger validation results are rejected", async () => {
  const connection = mockConnection(undefined);

  await assert.rejects(
    validateAdmissionDueLedger(
      connection,
      scope
    ),
    /ledger could not be reconciled/
  );
});

test("invalid admission reporting scope is rejected", async () => {
  const connection = mockConnection(0);

  for (const ids of [
    [],
    [0],
    [3, 3],
  ]) {
    await assert.rejects(
      validateAdmissionDueLedger(
        connection,
        {
          ...scope,
          ids,
        }
      ),
      /Invalid admission outstanding scope/
    );
  }

  assert.equal(
    connection.calls.length,
    0
  );
});

test("revenue and outstanding category coverage match", () => {
  for (const category of [
    "all",
    "admission",
    "membership",
    "program",
  ]) {
    const revenue = getRevenueConfig({
      category,
    });

    const outstanding = getDuesConfig({
      category,
    });

    assert.deepEqual(
      revenue.coverage,
      outstanding.coverage
    );
  }
});

test("unauthorized combined outstanding report is rejected", async () => {
  const required = [
    "member_billing.reports.view",
    ...getDuesConfig().permissions,
  ];

  for (const missing of required) {
    let statusCode;
    let body;

    await getFinancialReport(
      {
        params: {
          report: "dues",
        },

        query: {
          category: "all",
          branch_id: "3",
        },

        gymStaff: {
          permissions: required.filter(
            permission => permission !== missing
          ),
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
  }
});