"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getRevenueConfig,
  getFinancialReport,
  loadPlanProgramChart,
} = require(
  "../src/controllers/financialReportsController"
);

const scope = {
  organizationId: 3,
  ids: [3, 4],
};

const dataset =
  "SELECT * FROM mock_events WHERE organization_id = ?";

const params = [3];

function mockConnection(rows) {
  return {
    async query(sql, actualParams) {
      assert.match(
        sql,
        /WITH eligible AS/
      );

      assert.match(
        sql,
        /member_membership_payment_allocations/
      );

      assert.match(
        sql,
        /Membership - Unallocated Receipts/
      );

      assert.match(
        sql,
        /r\.payment_allocation_id/
      );

      assert.match(
        sql,
        /member_program_invoices/
      );

      assert.deepEqual(
        actualParams,
        [3, 3, 3, 3]
      );

      return [rows];
    },
  };
}

function movement(
  label,
  gross,
  refunds,
  amount,
  currency = "LKR",
  invalid = 0
) {
  return {
    currency_code: currency,
    label,
    gross_received: gross,
    refunds,
    amount,
    invalid_count: invalid,
  };
}

function summary(
  gross,
  refunds,
  total,
  currency = "LKR"
) {
  return {
    currency_code: currency,
    gross_received: gross,
    refunds,
    total_amount: total,
  };
}

async function analyze(rows, summaries) {
  return loadPlanProgramChart(
    mockConnection(rows),
    scope,
    dataset,
    params,
    summaries
  );
}

test("plan and program grouping is supported", () => {
  const config = getRevenueConfig({
    group_by: "plan_program",
    category: "all",
  });

  assert.equal(
    config.filters.group_by,
    "plan_program"
  );

  assert.ok(
    config.permissions.includes(
      "member_billing.invoices.view"
    )
  );

  assert.ok(
    config.permissions.includes(
      "member_program_billing.invoices.view"
    )
  );
});

test("membership analysis requires membership invoice access only", () => {
  const config = getRevenueConfig({
    group_by: "plan_program",
    category: "membership",
  });

  assert.ok(
    config.permissions.includes(
      "member_billing.invoices.view"
    )
  );

  assert.ok(
    !config.permissions.includes(
      "member_program_billing.invoices.view"
    )
  );
});

test("program analysis requires program invoice access only", () => {
  const config = getRevenueConfig({
    group_by: "plan_program",
    category: "program",
  });

  assert.ok(
    config.permissions.includes(
      "member_program_billing.invoices.view"
    )
  );

  assert.ok(
    !config.permissions.includes(
      "member_billing.invoices.view"
    )
  );
});

test("admission-only analysis does not require unrelated permissions", () => {
  const config = getRevenueConfig({
    group_by: "plan_program",
    category: "admission",
  });

  assert.deepEqual(
    config.sources,
    ["admission", "admission_refund"]
  );

  assert.ok(
    !config.permissions.includes(
      "member_billing.invoices.view"
    )
  );
});

test("original date, month and category permissions remain unchanged", () => {
  for (const group of [
    "date",
    "month",
    "category",
  ]) {
    const config = getRevenueConfig({
      group_by: group,
    });

    assert.ok(
      !config.permissions.includes(
        "member_billing.invoices.view"
      )
    );

    assert.ok(
      !config.permissions.includes(
        "member_program_billing.invoices.view"
      )
    );
  }
});

test("multiple plan allocations reconcile with a single receipt", async () => {
  const result = await analyze(
    [
      movement(
        "Membership - Plan A",
        "3000.00",
        "0.00",
        "3000.00"
      ),

      movement(
        "Membership - Plan B",
        "2000.00",
        "0.00",
        "2000.00"
      ),
    ],

    [
      summary(
        "5000.00",
        "0.00",
        "5000.00"
      ),
    ]
  );

  assert.equal(result.length, 2);
});

test("unallocated receipt amounts are retained", async () => {
  const result = await analyze(
    [
      movement(
        "Membership - Plan A",
        "4000.00",
        "0.00",
        "4000.00"
      ),

      movement(
        "Membership - Unallocated Receipts",
        "1000.00",
        "0.00",
        "1000.00"
      ),
    ],

    [
      summary(
        "5000.00",
        "0.00",
        "5000.00"
      ),
    ]
  );

  assert.ok(
    result.some(
      row => row.label.includes("Unallocated")
    )
  );
});

test("membership refunds reduce their attributed plan", async () => {
  const result = await analyze(
    [
      movement(
        "Membership - Plan A",
        "4000.00",
        "100.00",
        "3900.00"
      ),

      movement(
        "Program - Weight Gain",
        "2000.00",
        "0.00",
        "2000.00"
      ),
    ],

    [
      summary(
        "6000.00",
        "100.00",
        "5900.00"
      ),
    ]
  );

  assert.equal(
    result[0].amount,
    "3900.00"
  );
});

test("refund-only periods can produce negative net groups", async () => {
  const result = await analyze(
    [
      movement(
        "Membership - Plan A",
        "0.00",
        "500.00",
        "-500.00"
      ),
    ],

    [
      summary(
        "0.00",
        "500.00",
        "-500.00"
      ),
    ]
  );

  assert.equal(
    result[0].amount,
    "-500.00"
  );
});

test("different currencies reconcile independently", async () => {
  const result = await analyze(
    [
      movement(
        "Membership - Plan A",
        "1000.00",
        "0.00",
        "1000.00"
      ),

      movement(
        "Admission Fees",
        "50.00",
        "0.00",
        "50.00",
        "USD"
      ),
    ],

    [
      summary(
        "1000.00",
        "0.00",
        "1000.00"
      ),

      summary(
        "50.00",
        "0.00",
        "50.00",
        "USD"
      ),
    ]
  );

  assert.equal(result.length, 2);
});

test("currency arithmetic is exact to the cent", async () => {
  await analyze(
    [
      movement(
        "Membership - Plan A",
        "0.10",
        "0.00",
        "0.10"
      ),

      movement(
        "Membership - Plan B",
        "0.20",
        "0.00",
        "0.20"
      ),
    ],

    [
      summary(
        "0.30",
        "0.00",
        "0.30"
      ),
    ]
  );
});

test("invalid or excessive allocations fail closed", async () => {
  await assert.rejects(
    () => analyze(
      [
        movement(
          "Membership - Plan A",
          "1000.00",
          "0.00",
          "1000.00",
          "LKR",
          1
        ),
      ],

      [
        summary(
          "1000.00",
          "0.00",
          "1000.00"
        ),
      ]
    ),

    /invalid allocations/
  );
});

test("gross and refunds reconcile independently of net", async () => {
  await assert.rejects(
    () => analyze(
      [
        movement(
          "Membership - Plan A",
          "1100.00",
          "100.00",
          "1000.00"
        ),
      ],

      [
        summary(
          "1000.00",
          "0.00",
          "1000.00"
        ),
      ]
    ),

    /differ from receipt totals/
  );
});

test("duplicate group labels are rejected", async () => {
  await assert.rejects(
    () => analyze(
      [
        movement(
          "Plan A",
          "100.00",
          "0.00",
          "100.00"
        ),

        movement(
          "Plan A",
          "100.00",
          "0.00",
          "100.00"
        ),
      ],

      [
        summary(
          "200.00",
          "0.00",
          "200.00"
        ),
      ]
    ),

    /invalid allocations/
  );
});

test("unexpected currencies are rejected", async () => {
  await assert.rejects(
    () => analyze(
      [
        movement(
          "Program A",
          "100.00",
          "0.00",
          "100.00",
          "USD"
        ),
      ],

      []
    ),

    /Unexpected currency/
  );
});

test("empty receipt period returns an empty chart", async () => {
  assert.deepEqual(
    await analyze([], []),
    []
  );
});

test("missing invoice permission rejects advanced grouping", async () => {
  const config = getRevenueConfig({
    category: "all",
    group_by: "plan_program",
  });

  for (const missing of [
    "member_billing.invoices.view",
    "member_program_billing.invoices.view",
  ]) {
    let status;
    let body;

    await getFinancialReport(
      {
        params: {
          report: "revenue",
        },

        query: {
          category: "all",
          group_by: "plan_program",
        },

        gymStaff: {
          permissions: [
            "member_billing.reports.view",
            ...config.permissions.filter(
              permission =>
                permission !== missing
            ),
          ],
        },
      },

      {
        status(code) {
          status = code;
          return this;
        },

        json(response) {
          body = response;
          return this;
        },
      }
    );

    assert.equal(status, 403);
    assert.equal(body.success, false);
  }
});