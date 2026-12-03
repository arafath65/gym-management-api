"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getFinancialReport,
  getAdjustmentConfig,
  buildSource,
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

test("all supported adjustment sources are included", () => {
  const config = getAdjustmentConfig();

  assert.deepEqual(config.sources, [
    "admission_refund",
    "admission_waiver",
    "refund",
    "waiver",
  ]);

  assert.deepEqual(config.coverage, [
    "admission",
    "membership",
  ]);

  assert.deepEqual(config.adjustmentTypes, [
    "refund",
    "waiver",
  ]);

  assert.deepEqual(config.filters, {
    category: "all",
    adjustment_type: "all",
  });

  assert.equal(config.snapshot, false);
});

test("refund-only filter excludes waivers", () => {
  const config = getAdjustmentConfig({
    adjustment_type: "refund",
  });

  assert.deepEqual(config.sources, [
    "admission_refund",
    "refund",
  ]);

  assert.ok(
    !config.permissions.includes(
      "member_billing.waivers.view"
    )
  );

  assert.deepEqual(
    config.adjustmentTypes,
    ["refund"]
  );
});

test("waiver-only filter excludes refunds", () => {
  const config = getAdjustmentConfig({
    adjustment_type: "waiver",
  });

  assert.deepEqual(config.sources, [
    "admission_waiver",
    "waiver",
  ]);

  assert.ok(
    !config.permissions.includes(
      "member_billing.refunds.view"
    )
  );
});

test("admission-only adjustment scope is isolated", () => {
  const config = getAdjustmentConfig({
    category: "admission",
  });

  assert.deepEqual(config.sources, [
    "admission_refund",
    "admission_waiver",
  ]);

  assert.deepEqual(
    config.permissions,
    [
      "admission_fees.view",
      "admission_fees.reports.view",
    ]
  );
});

test("membership-only adjustment scope is isolated", () => {
  const config = getAdjustmentConfig({
    category: "membership",
  });

  assert.deepEqual(config.sources, [
    "refund",
    "waiver",
  ]);

  assert.deepEqual(
    config.permissions,
    [
      "member_billing.refunds.view",
      "member_billing.waivers.view",
    ]
  );
});

test("individual category and type filters work together", () => {
  const expected = [
    ["admission", "refund", "admission_refund"],
    ["admission", "waiver", "admission_waiver"],
    ["membership", "refund", "refund"],
    ["membership", "waiver", "waiver"],
  ];

  for (const [category, type, source] of expected) {
    const config = getAdjustmentConfig({
      category,
      adjustment_type: type,
    });

    assert.deepEqual(
      config.sources,
      [source]
    );
  }
});

test("unsupported categories and adjustment types are rejected", () => {
  for (const query of [
    { category: "program" },
    { category: "unknown" },
    { category: ["admission", "membership"] },
    { adjustment_type: "discount" },
    { adjustment_type: "void" },
    { adjustment_type: ["refund", "waiver"] },
    { group_by: "unknown" },
    { plan_id: "1" },
  ]) {
    assert.throws(
      () => getAdjustmentConfig(query),
      { status: 400 }
    );
  }
});

test("adjustment report validates dated reporting period", () => {
  assert.deepEqual(
    parsePeriod(
      { query: period },
      false,
      "adjustments"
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
      "adjustments"
    ),
    { status: 400 }
  );
});

test("adjustment refunds have positive amounts", () => {
  for (const name of [
    "refund",
    "admission_refund",
  ]) {
    const source = buildSource(
      name,
      scope,
      period,
      "adjustments",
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

    assert.match(
      source.sql,
      /r\.status = 'posted'/
    );
  }
});

test("revenue refunds remain negative", () => {
  for (const name of [
    "refund",
    "admission_refund",
  ]) {
    const source = buildSource(
      name,
      scope,
      period,
      "revenue",
      false,
      false
    );

    assert.match(
      source.sql,
      /-r\.refund_amount AS amount/
    );
  }
});

test("standalone refund reports retain positive amounts", () => {
  for (const name of [
    "refund",
    "admission_refund",
  ]) {
    const source = buildSource(
      name,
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
  }
});

test("admission waivers use issued invoices and posted entries", () => {
  const source = buildSource(
    "admission_waiver",
    scope,
    period,
    "adjustments",
    true,
    true
  );

  assert.match(
    source.sql,
    /FROM member_admission_invoice_waivers w/
  );

  assert.match(
    source.sql,
    /INNER JOIN member_admission_invoices i/
  );

  assert.match(
    source.sql,
    /i\.organization_id = w\.organization_id/
  );

  assert.match(
    source.sql,
    /i\.status = 'issued'/
  );

  assert.match(
    source.sql,
    /w\.status = 'posted'/
  );

  assert.match(
    source.sql,
    /w\.waiver_amount AS amount/
  );

  assert.match(
    source.sql,
    /'waiver' AS event_type/
  );

  assert.match(
    source.sql,
    /'Admission Fees' AS category/
  );

  assert.match(
    source.sql,
    /m\.id = i\.member_id/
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
});

test("all adjustment sources preserve organization and branch scope", () => {
  for (const name of getAdjustmentConfig().sources) {
    const source = buildSource(
      name,
      {
        ...scope,
        ids: [3, 4],
      },
      period,
      "adjustments",
      false,
      false
    );

    assert.match(
      source.sql,
      /branch_id IN \(\?, \?\)/
    );

    assert.match(
      source.sql,
      /organization_id = \?/
    );

    assert.deepEqual(
      source.params,
      [
        3,
        3,
        4,
        period.from,
        period.to,
      ]
    );
  }
});

test("member and staff details remain permission restricted", () => {
  for (const name of getAdjustmentConfig().sources) {
    const source = buildSource(
      name,
      scope,
      period,
      "adjustments",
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
      /NULL AS staff_id, NULL AS staff_name/
    );

    assert.doesNotMatch(
      source.sql,
      /LEFT JOIN members m/
    );

    assert.doesNotMatch(
      source.sql,
      /LEFT JOIN users u/
    );
  }
});

test("chart grouping keeps refund and waiver categories separate", () => {
  const config = getAdjustmentConfig();

  assert.match(
    config.group,
    /CONCAT/
  );

  assert.match(
    config.group,
    /category/
  );

  assert.match(
    config.group,
    /WHEN event_type = 'refund'/
  );

  assert.match(
    config.group,
    /THEN 'Refunds'/
  );

  assert.match(
    config.group,
    /ELSE 'Waivers'/
  );
});

test("combined adjustment reports require all selected permissions", async () => {
  const permissions = [
    "member_billing.reports.view",
    ...getAdjustmentConfig().permissions,
  ];

  for (const missing of permissions) {
    let statusCode;
    let body;

    await getFinancialReport(
      {
        params: {
          report: "adjustments",
        },

        query: {
          category: "all",
          adjustment_type: "all",
          ...period,
        },

        gymStaff: {
          permissions: permissions.filter(
            key => key !== missing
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

    assert.equal(
      statusCode,
      403
    );

    assert.equal(
      body.success,
      false
    );
  }
});

test("refund-only permission cannot access waiver data", async () => {
  let statusCode;

  await getFinancialReport(
    {
      params: {
        report: "adjustments",
      },

      query: {
        category: "membership",
        adjustment_type: "waiver",
        ...period,
      },

      gymStaff: {
        permissions: [
          "member_billing.reports.view",
          "member_billing.refunds.view",
        ],
      },
    },

    {
      status(code) {
        statusCode = code;
        return this;
      },

      json() {
        return this;
      },
    }
  );

  assert.equal(
    statusCode,
    403
  );
});