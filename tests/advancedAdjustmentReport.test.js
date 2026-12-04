"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getAdjustmentConfig,
  getFinancialReport,
  parseAdjustmentSearch,
  buildAdjustmentSearchConditions,
} = require(
  "../src/controllers/financialReportsController"
);

test("existing adjustment filters remain compatible", () => {
  assert.deepEqual(
    getAdjustmentConfig().filters,
    {
      category: "all",
      adjustment_type: "all",
    }
  );
});

test("search input is trimmed", () => {
  assert.deepEqual(
    parseAdjustmentSearch({
      member_search: "  Kasun  ",
      reference_search: "  REF-01  ",
    }),
    {
      member_search: "Kasun",
      reference_search: "REF-01",
    }
  );
});

test("invalid search filters are rejected", () => {
  for (const key of [
    "member_search",
    "reference_search",
  ]) {
    for (const value of [
      "A",
      "X".repeat(101),
      ["A", "B"],
      null,
      123,
      "A\u0000B",
    ]) {
      assert.throws(
        () => getAdjustmentConfig({
          [key]: value,
        }),
        { status: 400 }
      );
    }
  }
});

test("member search requires member visibility permission", () => {
  const config = getAdjustmentConfig({
    member_search: "MBR-000001",
  });

  assert.ok(
    config.permissions.includes("members.view")
  );
});

test("reference search does not require member identity access", () => {
  const config = getAdjustmentConfig({
    reference_search: "REF-2026",
  });

  assert.ok(
    !config.permissions.includes("members.view")
  );
});

test("empty searches do not add SQL conditions", () => {
  assert.deepEqual(
    buildAdjustmentSearchConditions({
      member_search: " ",
      reference_search: "",
    }),
    {
      conditions: [],
      params: [],
    }
  );
});

test("member search uses escaped bound parameters", () => {
  const result =
    buildAdjustmentSearchConditions({
      member_search: "A%_!",
    });

  assert.equal(
    result.conditions.length,
    1
  );

  assert.match(
    result.conditions[0],
    /member_name LIKE \?/
  );

  assert.match(
    result.conditions[0],
    /member_code LIKE \?/
  );

  assert.deepEqual(
    result.params,
    [
      "%A!%!_!!%",
      "%A!%!_!!%",
    ]
  );
});

test("combined searches apply independently", () => {
  const result =
    buildAdjustmentSearchConditions({
      member_search: "Kasun",
      reference_search: "REF-001",
    });

  assert.equal(
    result.conditions.length,
    2
  );

  assert.match(
    result.conditions[1],
    /reference_number LIKE \?/
  );

  assert.deepEqual(
    result.params,
    [
      "%Kasun%",
      "%Kasun%",
      "%REF-001%",
    ]
  );
});

test("search input cannot change SQL structure", () => {
  const value = "' OR 1=1 --";

  const result =
    buildAdjustmentSearchConditions({
      reference_search: value,
    });

  assert.ok(
    !result.conditions.join(" ").includes(value)
  );

  assert.deepEqual(
    result.params,
    [`%${value}%`]
  );
});

test("search preserves adjustment category and type", () => {
  const config = getAdjustmentConfig({
    category: "membership",
    adjustment_type: "refund",
    member_search: "Kasun",
    reference_search: "REF-01",
  });

  assert.deepEqual(
    config.sources,
    ["refund"]
  );

  assert.deepEqual(
    config.adjustmentTypes,
    ["refund"]
  );

  assert.deepEqual(
    config.coverage,
    ["membership"]
  );
});

test("unauthorized member search is rejected before database access", async () => {
  let status;
  let body;

  await getFinancialReport(
    {
      params: {
        report: "adjustments",
      },

      query: {
        member_search: "MBR-001",
      },

      gymStaff: {
        permissions: [
          "member_billing.reports.view",
          ...getAdjustmentConfig().permissions,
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
});