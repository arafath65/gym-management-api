"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  calculateStatement,
  buildStatementPageBalances,
} = require(
  "../src/services/memberAccountStatementService"
);

class ReportError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const period = {
  from: "2026-12-01",
  to: "2026-12-31",
};

function event(
  id,
  type,
  amount,
  overrides = {}
) {
  return {
    record_id: String(id),
    invoice_id: "1",

    invoice_number: "INV-001",

    category_key: "membership",

    event_type: type,

    event_date:
      "2026-12-01 10:00:00",

    currency_code: "LKR",
    invoice_currency: "LKR",

    amount,

    branch_id: "3",
    invoice_branch_id: "3",

    branch_name: "Colombo",

    reference_number:
      `REF-${id}`,

    ...overrides,
  };
}

function calculate(events) {
  return calculateStatement(
    events,
    period,
    new Set([3, 4]),
    ReportError
  );
}

test("valid individual invoice balance is accepted", () => {
  const result = calculate([
    event(1, "invoice", "1000.00"),
    event(2, "payment", "500.00"),
    event(3, "refund", "100.00"),
    event(4, "waiver", "200.00"),
  ]);

  assert.equal(
    result.summary[0].closing_balance,
    "400.00"
  );
});

test("overpayment cannot be hidden by another invoice", () => {
  assert.throws(
    () => calculate([
      event(1, "invoice", "100.00"),

      event(2, "payment", "200.00"),

      event(3, "invoice", "1000.00", {
        invoice_id: "3",
        invoice_number: "INV-003",
      }),
    ]),

    /invoice ledger could not be reconciled/
  );
});

test("refund cannot exceed invoice payments", () => {
  assert.throws(
    () => calculate([
      event(1, "invoice", "1000.00"),
      event(2, "payment", "100.00"),
      event(3, "refund", "200.00"),
    ]),

    /invoice ledger could not be reconciled/
  );
});

test("excessive waiver is rejected", () => {
  assert.throws(
    () => calculate([
      event(1, "invoice", "1000.00"),
      event(2, "payment", "900.00"),
      event(3, "waiver", "200.00"),
    ]),

    /invoice ledger could not be reconciled/
  );
});

test("invoice identity must match its ledger record", () => {
  assert.throws(
    () => calculate([
      event(8, "invoice", "1000.00"),
    ]),

    /Invalid statement invoice identity/
  );
});

test("zero-value invoices are supported", () => {
  const result = calculate([
    event(1, "invoice", "0.00"),
  ]);

  assert.equal(
    result.summary[0].closing_balance,
    "0.00"
  );
});

test("first page starts at period opening", () => {
  const result = calculate([
    event(1, "invoice", "1000.00", {
      event_date: "2026-11-01 00:00:00",
    }),

    event(2, "payment", "100.00"),
    event(3, "payment", "200.00"),
    event(4, "payment", "50.00"),
  ]);

  const page =
    buildStatementPageBalances(
      result,
      0,
      2
    )[0];

  assert.equal(
    page.opening_balance,
    "1000.00"
  );

  assert.equal(
    page.closing_balance,
    "700.00"
  );

  assert.equal(
    page.total_credits,
    "300.00"
  );

  assert.equal(
    page.record_count,
    2
  );
});

test("second page starts at previous page closing", () => {
  const result = calculate([
    event(1, "invoice", "1000.00", {
      event_date: "2026-11-01 00:00:00",
    }),

    event(2, "payment", "100.00"),
    event(3, "payment", "200.00"),
    event(4, "payment", "50.00"),
  ]);

  const first =
    buildStatementPageBalances(
      result, 0, 2
    )[0];

  const second =
    buildStatementPageBalances(
      result, 2, 2
    )[0];

  assert.equal(
    second.opening_balance,
    first.closing_balance
  );

  assert.equal(
    second.closing_balance,
    "650.00"
  );

  assert.equal(
    second.record_count,
    1
  );
});

test("page balances preserve separate categories", () => {
  const result = calculate([
    event(1, "invoice", "1000.00"),

    event(1, "invoice", "500.00", {
      category_key: "admission",
    }),

    event(2, "payment", "100.00"),

    event(2, "payment", "50.00", {
      category_key: "admission",
    }),
  ]);

  const page = buildStatementPageBalances(
    result, 0, 10000
  );

  assert.equal(page.length, 2);

  assert.equal(
    page.find(
      row => row.category_key === "membership"
    ).closing_balance,
    "900.00"
  );

  assert.equal(
    page.find(
      row => row.category_key === "admission"
    ).closing_balance,
    "450.00"
  );
});

test("page balances preserve separate currencies", () => {
  const result = calculate([
    event(1, "invoice", "1000.00"),

    event(2, "invoice", "50.00", {
      invoice_id: "2",
      currency_code: "USD",
      invoice_currency: "USD",
    }),
  ]);

  const page = buildStatementPageBalances(
    result, 0, 10000
  );

  assert.equal(page.length, 2);

  assert.equal(
    page.find(
      row => row.currency_code === "USD"
    ).closing_balance,
    "50.00"
  );
});

test("opening-only accounts retain their full balance", () => {
  const result = calculate([
    event(1, "invoice", "1000.00", {
      event_date: "2026-11-01 00:00:00",
    }),
  ]);

  const page =
    buildStatementPageBalances(
      result, 0, 50
    )[0];

  assert.equal(
    page.opening_balance,
    "1000.00"
  );

  assert.equal(
    page.closing_balance,
    "1000.00"
  );

  assert.equal(page.record_count, 0);
});

test("incorrect category running balance is rejected", () => {
  const result = calculate([
    event(1, "invoice", "1000.00"),
    event(2, "payment", "200.00"),
  ]);

  result.rows[1].category_running_balance =
    "900.00";

  assert.throws(
    () => buildStatementPageBalances(
      result, 0, 50
    ),

    /page category balance mismatch/
  );
});

test("complete export agrees with category summaries", () => {
  const result = calculate([
    event(1, "invoice", "1000.00"),
    event(2, "payment", "200.00"),
    event(3, "refund", "50.00"),
    event(4, "waiver", "100.00"),
  ]);

  const page =
    buildStatementPageBalances(
      result, 0, 10000
    )[0];

  const category =
    result.category_totals[0];

  for (const key of [
    "opening_balance",
    "closing_balance",
    "total_debits",
    "total_credits",
    "record_count",
  ]) {
    assert.equal(
      page[key],
      category[key]
    );
  }
});

test("empty accounts do not create fabricated page balances", () => {
  const result = calculate([]);

  assert.deepEqual(
    buildStatementPageBalances(
      result, 0, 50
    ),
    []
  );
});

test("invalid page offsets are rejected", () => {
  const result = calculate([]);

  for (const offset of [-1, 1, 0.5]) {
    assert.throws(
      () => buildStatementPageBalances(
        result, offset, 50
      ),

      /Invalid statement page boundary/
    );
  }
});