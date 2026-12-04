"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getDuesConfig,
  getFinancialReport,
  buildSource,
  buildAdvancedDuesDataset,
} = require("../src/controllers/financialReportsController");

const snapshotDate = "2026-12-03";

test("existing dues requests default to invoice view", () => {
  const config = getDuesConfig();

  assert.deepEqual(config.filters, {
    category: "all",
    view: "invoice",
    payment_status: "all",
    member_search: "",
  });

  assert.ok(!config.permissions.includes("members.view"));
});

test("member view requires member details permission", () => {
  assert.ok(
    getDuesConfig({ view: "member" })
      .permissions.includes("members.view")
  );
});

test("invoice search requires member details permission", () => {
  assert.ok(
    getDuesConfig({ member_search: "MBR-001" })
      .permissions.includes("members.view")
  );
});

test("settlement filters do not require member identity permission", () => {
  for (const status of ["all", "unpaid", "partial", "overdue"]) {
    const config = getDuesConfig({
      payment_status: status,
    });

    assert.equal(config.filters.payment_status, status);
    assert.ok(!config.permissions.includes("members.view"));
  }
});

test("invalid advanced filters are rejected", () => {
  for (const query of [
    { view: "unknown" },
    { view: ["member"] },
    { payment_status: "paid" },
    { payment_status: ["overdue"] },
    { member_search: "A" },
    { member_search: "A".repeat(101) },
    { member_search: ["A", "B"] },
    { member_search: null },
    { from: "2026-12-01" },
    { plan_id: "1" },
  ]) {
    assert.throws(
      () => getDuesConfig(query),
      { status: 400 }
    );
  }
});

test("member grouping preserves separate currencies", () => {
  const config = getDuesConfig({
    view: "member",
  });

  const result = buildAdvancedDuesDataset(
    "SELECT * FROM mock_invoices WHERE organization_id = ?",
    [3],
    config.filters,
    snapshotDate
  );

  assert.match(
    result.rows,
    /GROUP BY member_id, currency_code/
  );

  assert.match(result.rows, /SUM\(amount\) AS amount/);
  assert.match(result.rows, /SUM\(invoice_count\)/);
  assert.match(result.rows, /SUM\(admission_outstanding\)/);
  assert.match(result.rows, /SUM\(membership_outstanding\)/);
  assert.match(result.rows, /SUM\(program_outstanding\)/);

  assert.doesNotMatch(result.invoices, /GROUP BY/);

  assert.deepEqual(result.params, [snapshotDate, 3]);
});

test("member search is escaped and parameterized", () => {
  const config = getDuesConfig({
    view: "member",
    member_search: "A%_!",
  });

  const result = buildAdvancedDuesDataset(
    "SELECT * FROM mock_invoices WHERE organization_id = ?",
    [3],
    config.filters,
    snapshotDate
  );

  assert.match(result.invoices, /member_name LIKE \?/);
  assert.match(result.invoices, /member_code LIKE \?/);

  assert.deepEqual(result.params, [
    snapshotDate,
    3,
    "%A!%!_!!%",
    "%A!%!_!!%",
  ]);

  assert.ok(!result.invoices.includes("A%_!"));
});

test("partial status uses settled invoice balance", () => {
  const result = buildAdvancedDuesDataset(
    "SELECT * FROM mock_invoices",
    [],
    { payment_status: "partial" },
    snapshotDate
  );

  assert.match(result.invoices, /amount < invoice_total/);

  assert.match(
    result.invoices,
    /settlement_status = 'partially_settled'/
  );
});

test("unpaid status is independent of overdue date", () => {
  const result = buildAdvancedDuesDataset(
    "SELECT * FROM mock_invoices",
    [],
    { payment_status: "unpaid" },
    snapshotDate
  );

  assert.match(
    result.invoices,
    /settlement_status = 'unpaid'/
  );

  assert.doesNotMatch(
    result.invoices,
    /WHERE.*overdue_count = 1/
  );
});

test("overdue excludes missing and same-day due dates", () => {
  const result = buildAdvancedDuesDataset(
    "SELECT * FROM mock_invoices",
    [],
    { payment_status: "overdue" },
    snapshotDate
  );

  assert.match(result.invoices, /due_date IS NOT NULL/);
  assert.match(result.invoices, /due_date < \?/);
  assert.match(result.invoices, /overdue_count = 1/);
});

test("all invoice categories expose due date and invoice amount", () => {
  for (const name of [
    "admission_due",
    "membership_due",
    "program_due",
  ]) {
    const source = buildSource(
      name,
      {
        organizationId: 3,
        ids: [3, 4],
      },
      { from: null, to: null },
      "dues",
      true,
      false
    );

    assert.match(source.sql, /i\.total_amount AS invoice_total/);
    assert.match(source.sql, /i\.due_date/);
    assert.match(source.sql, /AS member_id/);
    assert.deepEqual(source.params, [3, 3, 4]);
  }
});

test("restricted invoice view hides member identifiers", () => {
  const source = buildSource(
    "membership_due",
    {
      organizationId: 3,
      ids: [3],
    },
    { from: null, to: null },
    "dues",
    false,
    false
  );

  assert.match(source.sql, /NULL AS member_id/);
  assert.match(source.sql, /NULL AS member_name/);
  assert.match(source.sql, /NULL AS member_contact/);
});

test("revenue outstanding source remains unchanged", () => {
  const source = buildSource(
    "admission_due",
    {
      organizationId: 3,
      ids: [3],
    },
    { from: null, to: null },
    "outstanding",
    false,
    false
  );

  assert.doesNotMatch(source.sql, /AS invoice_total/);
  assert.deepEqual(source.params, [3, 3]);
});

test("restricted staff cannot request member grouping or search", async () => {
  const permissions = [
    "member_billing.reports.view",
    ...getDuesConfig().permissions,
  ];

  for (const query of [
    { view: "member" },
    { member_search: "MBR-001" },
  ]) {
    let status;
    let response;

    await getFinancialReport(
      {
        params: { report: "dues" },
        query,

        gymStaff: {
          permissions,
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
  }
});