"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getFinancialReport,
  getRevenueConfig,
  getDuesConfig,
  getAdjustmentConfig,
  getPerformanceConfig,
} = require("../src/controllers/financialReportsController");

const configurations = [
  ["revenue", getRevenueConfig],
  ["dues", getDuesConfig],
  ["adjustments", getAdjustmentConfig],
  ["performance", getPerformanceConfig],
];

for (const [report, configure] of configurations) {
  test(`${report}: export requires explicit permission`, async () => {
    const config = configure({});

    let status;
    let response;

    await getFinancialReport(
      {
        params: { report },

        query: {
          export_all: "1",
        },

        gymStaff: {
          permissions: [
            "member_billing.reports.view",
            ...config.permissions,
          ].filter(
            permission =>
              permission !== "member_billing.reports.export"
          ),
        },
      },

      {
        status(code) {
          status = code;
          return this;
        },

        json(body) {
          response = body;
          return this;
        },
      }
    );

    assert.equal(status, 403);
    assert.equal(response.success, false);

    assert.match(
      response.message,
      /member_billing\.reports\.export/
    );
  });
}