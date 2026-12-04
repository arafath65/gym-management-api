"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getPerformanceConfig,
  buildPerformanceComparison,
  buildPerformanceStaffOptions,
  loadPerformanceStaffOptions,
} = require(
  "../src/controllers/financialReportsController"
);

function entry(
  id,
  category,
  gross,
  count = 1,
  currency = "LKR"
) {
  return {
    group_id: id,

    label: id === null
      ? "Not recorded (#0)"
      : `Staff (#${id})`,

    category,

    currency_code: currency,

    gross_received: gross,

    refunds: null,
    net_collected: null,

    collected_amount: gross,

    record_count: count,
  };
}

test("staff totals consolidate multiple billing categories", () => {
  const result = buildPerformanceComparison(
    [
      entry(3, "Membership", "28700.00", 7),
      entry(3, "Fitness Programs", "40000.00", 3),
    ],
    true
  );

  assert.equal(result.length, 1);

  assert.equal(
    result[0].gross_received,
    "68700.00"
  );

  assert.equal(result[0].record_count, 10);
  assert.equal(result[0].refunds, null);
  assert.equal(result[0].net_collected, null);
});

test("staff comparisons sort highest gross first", () => {
  const result = buildPerformanceComparison(
    [
      entry(1, "Membership", "100.00"),
      entry(2, "Membership", "900.00"),
      entry(3, "Admission Fees", "200.00"),
    ],
    true
  );

  assert.deepEqual(
    result.map(row => row.group_id),
    [2, 3, 1]
  );
});

test("branch comparison separates gross refunds and net", () => {
  const result = buildPerformanceComparison(
    [
      {
        ...entry(3, "Membership", "28700.00", 8),
        label: "Colombo Branch (#3)",
        refunds: "100.00",
        net_collected: "28600.00",
        collected_amount: "28600.00",
      },
      {
        ...entry(3, "Fitness Programs", "40000.00", 3),
        label: "Colombo Branch (#3)",
        refunds: "0.00",
        net_collected: "40000.00",
        collected_amount: "40000.00",
      },
    ],
    false
  );

  assert.equal(
    result[0].gross_received,
    "68700.00"
  );

  assert.equal(
    result[0].refunds,
    "100.00"
  );

  assert.equal(
    result[0].net_collected,
    "68600.00"
  );

  assert.equal(
    result[0].record_count,
    11
  );
});

test("refund-only branch periods support negative net totals", () => {
  const result = buildPerformanceComparison(
    [
      {
        ...entry(3, "Membership", "0.00"),
        refunds: "100.00",
        net_collected: "-100.00",
        collected_amount: "-100.00",
      },
    ],
    false
  );

  assert.equal(
    result[0].net_collected,
    "-100.00"
  );
});

test("currency totals remain separate", () => {
  const result = buildPerformanceComparison(
    [
      entry(3, "Membership", "1000.00"),
      entry(3, "Membership", "50.00", 1, "USD"),
    ],
    true
  );

  assert.equal(result.length, 2);

  assert.equal(
    result.find(row => row.currency_code === "LKR")
      .gross_received,
    "1000.00"
  );

  assert.equal(
    result.find(row => row.currency_code === "USD")
      .gross_received,
    "50.00"
  );
});

test("financial sums preserve exact cents", () => {
  const result = buildPerformanceComparison(
    [
      entry(3, "Membership", "0.10"),
      entry(3, "Admission Fees", "0.20"),
    ],
    true
  );

  assert.equal(
    result[0].gross_received,
    "0.30"
  );
});

test("duplicate category rows are rejected", () => {
  const row = entry(
    3,
    "Membership",
    "100.00"
  );

  assert.throws(
    () => buildPerformanceComparison(
      [row, row],
      true
    ),
    /Invalid performance comparison record/
  );
});

test("inconsistent financial values are rejected", () => {
  assert.throws(
    () => buildPerformanceComparison(
      [
        {
          ...entry(3, "Membership", "100.00"),
          collected_amount: "99.00",
        },
      ],
      true
    ),
    /Invalid performance comparison balance/
  );
});

test("unknown receiving staff remain in totals", () => {
  const rows = [
    entry(null, "Membership", "100.00"),
    entry(3, "Membership", "200.00"),
  ];

  const comparison =
    buildPerformanceComparison(rows, true);

  assert.equal(comparison.length, 2);

  assert.ok(
    comparison.some(
      row => row.group_id === null
    )
  );

  assert.deepEqual(
    buildPerformanceStaffOptions(rows),
    [
      {
        group_id: 3,
        label: "Staff (#3)",
      },
    ]
  );
});

test("staff options are deduplicated across categories and currencies", () => {
  const result = buildPerformanceStaffOptions(
    [
      entry(3, "Membership", "100.00"),
      entry(3, "Fitness Programs", "500.00"),
      entry(3, "Membership", "50.00", 1, "USD"),
      entry(4, "Admission Fees", "200.00"),
    ]
  );

  assert.deepEqual(
    result.map(row => row.group_id),
    [3, 4]
  );
});

test("selected staff does not restrict available staff options", async () => {
  const config = getPerformanceConfig({
    group_by: "staff",
    staff_id: "3",
  });

  const connection = {
    async query(sql, params) {
      assert.match(
        sql,
        /SELECT DISTINCT/
      );

      assert.match(
        sql,
        /WHERE staff_id IS NOT NULL/
      );

      assert.doesNotMatch(
        sql,
        /WHERE staff_id = \?/
      );

      assert.deepEqual(params, [3, 3]);

      return [[
        {
          group_id: 3,
          label: "Staff (#3)",
        },
        {
          group_id: 4,
          label: "Staff (#4)",
        },
      ]];
    },
  };

  const options =
    await loadPerformanceStaffOptions(
      connection,
      config,
      "SELECT * FROM eligible_receipts WHERE organization_id = ? AND branch_id = ?",
      [3, 3]
    );

  assert.deepEqual(
    options.map(row => row.group_id),
    [3, 4]
  );
});

test("branch mode does not load staff identities", async () => {
  const connection = {
    async query() {
      throw new Error(
        "Staff query must not run in branch mode."
      );
    },
  };

  assert.deepEqual(
    await loadPerformanceStaffOptions(
      connection,
      getPerformanceConfig({
        group_by: "branch",
      }),
      "",
      []
    ),
    []
  );
});

test("empty comparison remains empty", () => {
  assert.deepEqual(
    buildPerformanceComparison([], true),
    []
  );

  assert.deepEqual(
    buildPerformanceStaffOptions([]),
    []
  );
});