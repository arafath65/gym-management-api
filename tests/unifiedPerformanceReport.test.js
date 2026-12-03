"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getFinancialReport,
  getPerformanceConfig,
  getRevenueConfig,
  buildSource,
  loadPerformanceBreakdown,
  parsePeriod,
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
  from: "2026-01-01",
  to: "2026-12-31",
};

test("default staff report includes all payment categories", () => {
  const config = getPerformanceConfig();

  assert.deepEqual(
    config.sources,
    [
      "admission",
      "membership",
      "program",
    ]
  );

  assert.equal(
    config.basis,
    "gross_receipts"
  );

  assert.deepEqual(
    config.coverage,
    [
      "admission",
      "membership",
      "program",
    ]
  );

  assert.equal(config.staffId, null);

  assert.ok(
    config.permissions.includes("users.view")
  );

  assert.ok(
    !config.permissions.includes(
      "member_billing.refunds.view"
    )
  );
});

test("branch performance includes posted refund deductions", () => {
  const config = getPerformanceConfig({
    group_by: "branch",
  });

  assert.deepEqual(
    config.sources,
    [
      "admission",
      "admission_refund",
      "membership",
      "refund",
      "program",
    ]
  );

  assert.equal(
    config.basis,
    "net_collections"
  );

  assert.ok(
    config.permissions.includes(
      "member_billing.refunds.view"
    )
  );

  assert.ok(
    !config.permissions.includes(
      "users.view"
    )
  );
});

test("staff category filters isolate the selected payment source", () => {
  for (const category of [
    "admission",
    "membership",
    "program",
  ]) {
    const config = getPerformanceConfig({
      category,
      group_by: "staff",
    });

    assert.deepEqual(
      config.sources,
      [category]
    );

    assert.deepEqual(
      config.coverage,
      [category]
    );
  }
});

test("branch category sources match the unified revenue report", () => {
  for (const category of [
    "all",
    "admission",
    "membership",
    "program",
  ]) {
    const performance =
      getPerformanceConfig({
        category,
        group_by: "branch",
      });

    const revenue =
      getRevenueConfig({
        category,
      });

    assert.deepEqual(
      new Set(performance.sources),
      new Set(revenue.sources)
    );

    assert.deepEqual(
      new Set(performance.permissions),
      new Set(revenue.permissions)
    );
  }
});

test("individual staff IDs are accepted only in staff mode", () => {
  const config = getPerformanceConfig({
    group_by: "staff",
    staff_id: "15",
  });

  assert.equal(
    config.staffId,
    15
  );

  assert.equal(
    config.filters.staff_id,
    15
  );

  assert.throws(
    () => getPerformanceConfig({
      group_by: "branch",
      staff_id: "15",
    }),
    { status: 400 }
  );
});

test("invalid staff IDs are rejected", () => {
  for (const value of [
    "",
    "0",
    "-1",
    "1.5",
    "1 OR 1=1",
    "9007199254740992",
    ["1", "2"],
    null,
  ]) {
    assert.throws(
      () => getPerformanceConfig({
        staff_id: value,
      }),
      { status: 400 }
    );
  }
});

test("unsupported performance filters are rejected", () => {
  for (const query of [
    { category: "unknown" },
    { category: ["membership", "program"] },
    { group_by: "unknown" },
    { group_by: ["staff", "branch"] },
    { group_by: "staff_id; DROP TABLE users" },
    { payment_method: "cash" },
    { plan_id: "1" },
  ]) {
    assert.throws(
      () => getPerformanceConfig(query),
      { status: 400 }
    );
  }
});

test("staff performance requires staff identity permission", () => {
  const config = getPerformanceConfig({
    category: "program",
    group_by: "staff",
  });

  assert.deepEqual(
    new Set(config.permissions),
    new Set([
      "member_program_billing.payments.view",
      "users.view",
    ])
  );
});

test("admission performance requires admission reporting permissions", () => {
  for (const mode of [
    "staff",
    "branch",
  ]) {
    const config = getPerformanceConfig({
      category: "admission",
      group_by: mode,
    });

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
  }
});

test("performance report keeps valid date ranges", () => {
  assert.deepEqual(
    parsePeriod(
      { query: period },
      false,
      "performance"
    ),
    period
  );

  assert.throws(
    () => parsePeriod(
      {
        query: {
          from: "2026-12-31",
          to: "2026-01-01",
        },
      },
      false,
      "performance"
    ),
    { status: 400 }
  );
});

test("staff payment sources preserve transaction branch and receiving staff", () => {
  for (const name of [
    "admission",
    "membership",
    "program",
  ]) {
    const source = buildSource(
      name,
      scope,
      period,
      "performance",
      false,
      true
    );

    assert.match(
      source.sql,
      /p\.received_by_user_id AS staff_id/
    );

    assert.match(
      source.sql,
      /p\.status = 'posted'/
    );

    assert.match(
      source.sql,
      /p\.branch_id IN \(\?\)/
    );

    assert.deepEqual(
      source.params,
      [
        3,
        3,
        period.from,
        period.to,
      ]
    );
  }
});

test("branch performance refunds remain negative", () => {
  for (const name of [
    "refund",
    "admission_refund",
  ]) {
    const source = buildSource(
      name,
      scope,
      period,
      "performance",
      false,
      false
    );

    assert.match(
      source.sql,
      /-r\.refund_amount AS amount/
    );
  }
});

test("branch reports redact staff details without users.view", () => {
  const config = getPerformanceConfig({
    group_by: "branch",
  });

  for (const name of config.sources) {
    const source = buildSource(
      name,
      scope,
      period,
      "performance",
      false,
      false
    );

    assert.match(
      source.sql,
      /NULL AS staff_id, NULL AS staff_name/
    );

    assert.match(
      source.sql,
      /NULL AS member_contact/
    );

    assert.doesNotMatch(
      source.sql,
      /LEFT JOIN users u/
    );
  }
});

test("staff breakdown returns gross receipts without false net metrics", async () => {
  const config = getPerformanceConfig({
    category: "membership",
    group_by: "staff",
  });

  const connection = {
    async query(sql, params) {
      assert.match(
        sql,
        /staff_id AS group_id/
      );

      assert.deepEqual(
        params,
        [3, 3]
      );

      return [[{
        currency_code: "LKR",
        group_id: 15,
        label: "Staff (#15)",
        category: "Membership",
        record_count: 2,
        gross_received: "1000.25",
        refunds: "0.00",
        collected_amount: "1000.25",
      }]];
    },
  };

  const result =
    await loadPerformanceBreakdown(
      connection,
      config,
      "SELECT * FROM mock_events",
      [3, 3]
    );

  assert.equal(
    result[0].gross_received,
    "1000.25"
  );

  assert.equal(result[0].refunds, null);

  assert.equal(
    result[0].net_collected,
    null
  );

  assert.equal(
    result[0].collected_amount,
    "1000.25"
  );
});

test("branch breakdown preserves gross refunds and net independently", async () => {
  const config = getPerformanceConfig({
    category: "membership",
    group_by: "branch",
  });

  const connection = {
    async query(sql) {
      assert.match(
        sql,
        /branch_id AS group_id/
      );

      return [[{
        currency_code: "LKR",
        group_id: 3,
        label: "Colombo (#3)",
        category: "Membership",
        record_count: 3,
        gross_received: "1500.00",
        refunds: "100.00",
        collected_amount: "1400.00",
      }]];
    },
  };

  const result =
    await loadPerformanceBreakdown(
      connection,
      config,
      "SELECT * FROM mock_events",
      []
    );

  assert.equal(
    result[0].gross_received,
    "1500.00"
  );

  assert.equal(
    result[0].refunds,
    "100.00"
  );

  assert.equal(
    result[0].net_collected,
    "1400.00"
  );
});

test("missing staff identity is not assigned to another staff member", async () => {
  const config = getPerformanceConfig({
    group_by: "staff",
  });

  const connection = {
    async query() {
      return [[{
        currency_code: "LKR",
        group_id: null,
        label: "Not recorded (#0)",
        category: "Membership",
        record_count: 1,
        gross_received: "500.00",
        refunds: "0.00",
        collected_amount: "500.00",
      }]];
    },
  };

  const result =
    await loadPerformanceBreakdown(
      connection,
      config,
      "SELECT * FROM mock_events",
      []
    );

  assert.equal(
    result[0].group_id,
    null
  );
});

test("all-category staff and branch reports enforce required permissions", async () => {
  for (const mode of [
    "staff",
    "branch",
  ]) {
    const required = [
      "member_billing.reports.view",
      ...getPerformanceConfig({
        group_by: mode,
      }).permissions,
    ];

    for (const missing of required) {
      let statusCode;
      let response;

      await getFinancialReport(
        {
          params: {
            report: "performance",
          },

          query: {
            group_by: mode,
            category: "all",
            ...period,
          },

          gymStaff: {
            permissions: required.filter(
              permission =>
                permission !== missing
            ),
          },
        },

        {
          status(code) {
            statusCode = code;
            return this;
          },

          json(body) {
            response = body;
            return this;
          },
        }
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
  }
});