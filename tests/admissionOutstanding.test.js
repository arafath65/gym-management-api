"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getOutstandingContext,
  parseOutstandingQuery,
  buildOutstandingQuery,
  mapOutstandingRow,
  loadAdmissionOutstanding,
} = require("../src/services/admissionOutstandingService");

const staff = {
  organizationId: 3,
  branchId: 3,
  userId: 1,
  branches: [{ id: 3 }],
  permissions: [
    "admission_fees.view",
    "members.view",
  ],
};

const context = getOutstandingContext(staff);

const sample = {
  invoice_id: "1",
  member_id: "2",
  branch_id: "3",
  member_code: "MBR-000002",
  member_name: "Test Member",
  member_status: "active",
  invoice_number: "ADM-INV-TEST",
  currency_code: "LKR",
  total_amount: "4000.00",
  gross_paid: "1500.00",
  refunded: "200.00",
  waived: "300.00",
};

test("accepts an authorized active branch", () => {
  assert.equal(context.organizationId, 3);
  assert.equal(context.branchId, 3);
  assert.equal(context.canViewContacts, true);
});

test("rejects a missing session", () => {
  assert.throws(
    () => getOutstandingContext(null),
    { statusCode: 401 }
  );
});

test("rejects an unauthorized branch", () => {
  assert.throws(
    () => getOutstandingContext({
      ...staff,
      branchId: 9,
    }),
    { statusCode: 403 }
  );
});

test("rejects missing admission view permission", () => {
  assert.throws(
    () => getOutstandingContext({
      ...staff,
      permissions: [],
    }),
    { statusCode: 403 }
  );
});

test("default pagination", () => {
  assert.deepEqual(
    parseOutstandingQuery({}),
    {
      page: 1,
      pageSize: 25,
      search: "",
    }
  );
});

test("valid search and pagination", () => {
  assert.deepEqual(
    parseOutstandingQuery({
      page: "2",
      page_size: "50",
      q: "  Member  ",
    }),
    {
      page: 2,
      pageSize: 50,
      search: "Member",
    }
  );
});

test("rejects invalid pagination", () => {
  for (const query of [
    { page: "0" },
    { page: "-1" },
    { page: "1.5" },
    { page: ["1"] },
    { page_size: "101" },
    { page_size: "0" },
  ]) {
    assert.throws(
      () => parseOutstandingQuery(query),
      { statusCode: 400 }
    );
  }
});

test("rejects client-supplied organization or branch", () => {
  assert.throws(
    () => parseOutstandingQuery({
      branch_id: 7,
    }),
    { statusCode: 400 }
  );

  assert.throws(
    () => parseOutstandingQuery({
      organization_id: 9,
    }),
    { statusCode: 400 }
  );
});

test("rejects invalid search inputs", () => {
  for (const q of [
    "a",
    "x".repeat(101),
    ["abc"],
  ]) {
    assert.throws(
      () => parseOutstandingQuery({ q }),
      { statusCode: 400 }
    );
  }
});

test("query is tenant and branch scoped", () => {
  const query = buildOutstandingQuery(
    context,
    parseOutstandingQuery({})
  );

  assert.deepEqual(query.params, [3, 3]);

  assert.match(
    query.cte,
    /i\.organization_id = \?/
  );

  assert.match(
    query.cte,
    /i\.branch_id = \?/
  );

  assert.match(
    query.cte,
    /i\.status = 'issued'/
  );
});

test("search wildcards are escaped", () => {
  const query = buildOutstandingQuery(
    context,
    parseOutstandingQuery({
      q: "Test%_",
    })
  );

  assert.deepEqual(
    query.params,
    [
      3,
      3,
      "%Test!%!_%",
      "%Test!%!_%",
    ]
  );
});

test("contacts are not selected without permission", () => {
  const restricted = getOutstandingContext({
    ...staff,
    permissions: ["admission_fees.view"],
  });

  assert.equal(
    restricted.canViewContacts,
    false
  );

  const query = buildOutstandingQuery(
    restricted,
    parseOutstandingQuery({})
  );

  assert.match(
    query.cte,
    /NULL AS phone_primary/
  );

  assert.match(
    query.cte,
    /NULL AS phone_secondary/
  );
});

test("ledger calculates exact outstanding", () => {
  const row = mapOutstandingRow(sample);

  assert.equal(row.billed_amount, "4000.00");
  assert.equal(row.net_paid, "1300.00");
  assert.equal(row.waived_amount, "300.00");
  assert.equal(row.outstanding, "2400.00");

  assert.equal(
    row.payment_status,
    "partially_settled"
  );
});

test("rejects inconsistent ledger", () => {
  assert.throws(
    () => mapOutstandingRow({
      ...sample,
      refunded: "1600.00",
    }),
    { statusCode: 409 }
  );
});

test("empty results do not create fake balances", async () => {
  let calls = 0;

  const connection = {
    async query() {
      calls++;
      return [[]];
    },
  };

  const result =
    await loadAdmissionOutstanding(
      connection,
      context,
      parseOutstandingQuery({})
    );

  assert.equal(calls, 1);
  assert.equal(
    result.summary.total_due_members,
    0
  );

  assert.deepEqual(result.collections, []);
  assert.deepEqual(
    result.summary.financial_totals,
    []
  );
});

test("currency totals and page metadata remain separate", async () => {
  let calls = 0;

  const connection = {
    async query(sql, params) {
      calls++;

      if (calls === 1) {
        return [[
          {
            currency_code: "LKR",
            invalid_count: 0,
            due_members: 2,
            outstanding_amount: "5000.00",
          },
          {
            currency_code: "USD",
            invalid_count: 0,
            due_members: 1,
            outstanding_amount: "50.00",
          },
        ]];
      }

      assert.match(
        sql,
        /AND outstanding > 0/
      );

      assert.deepEqual(
        params,
        [3, 3, 1, 1]
      );

      return [[sample]];
    },
  };

  const result =
    await loadAdmissionOutstanding(
      connection,
      context,
      parseOutstandingQuery({
        page: 2,
        page_size: 1,
      })
    );

  assert.equal(
    result.summary.total_due_members,
    3
  );

  assert.equal(
    result.summary.financial_totals.length,
    2
  );

  assert.equal(result.pagination.page, 2);
  assert.equal(result.pagination.total_pages, 3);
  assert.equal(result.pagination.has_more, true);
  assert.equal(result.collections.length, 1);
});

test("inconsistent balances fail the report", async () => {
  const connection = {
    async query() {
      return [[{
        currency_code: "LKR",
        invalid_count: 1,
        due_members: 0,
        outstanding_amount: "0.00",
      }]];
    },
  };

  await assert.rejects(
    loadAdmissionOutstanding(
      connection,
      context,
      parseOutstandingQuery({})
    ),
    { statusCode: 409 }
  );
});