"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildStatementMemberSearch,
} = require(
  "../src/services/memberAccountStatementService"
);

const scope = {
  organizationId: 3,
  ids: [3, 4],
};

test("search includes inactive members", () => {
  const query = buildStatementMemberSearch(
    scope,
    ["admission"],
    "Kasun"
  );

  assert.doesNotMatch(
    query.sql,
    /m\.status\s*=\s*'active'/
  );

  assert.match(query.sql, /m\.status/);
});

test("search is tenant and branch scoped", () => {
  const query = buildStatementMemberSearch(
    scope,
    ["membership"],
    "MBR-000001"
  );

  assert.match(
    query.sql,
    /m\.organization_id = \?/
  );

  assert.match(
    query.sql,
    /m\.registration_branch_id IN \(\?, \?\)/
  );

  assert.match(
    query.sql,
    /i\.primary_member_id = m\.id/
  );

  assert.match(
    query.sql,
    /i\.branch_id IN \(\?, \?\)/
  );

  assert.deepEqual(
    query.params,
    [
      3,
      "%MBR-000001%",
      "%MBR-000001%",
      3, 4,
      3, 4,
    ]
  );
});

test("search escapes wildcard input", () => {
  const query = buildStatementMemberSearch(
    scope,
    ["admission"],
    "A%_!"
  );

  assert.equal(
    query.params[1],
    "%A!%!_!!%"
  );
});

test("search uses only authorized billing categories", () => {
  const query = buildStatementMemberSearch(
    scope,
    ["program"],
    "Kasun"
  );

  assert.match(
    query.sql,
    /member_program_invoices/
  );

  assert.doesNotMatch(
    query.sql,
    /member_admission_invoices/
  );

  assert.doesNotMatch(
    query.sql,
    /member_membership_invoices/
  );
});

test("invalid search scope is rejected", () => {
  for (const invalid of [
    { organizationId: 3, ids: [] },
    { organizationId: 3, ids: [3, 3] },
    { organizationId: 3, ids: [0] },
    { organizationId: 0, ids: [3] },
  ]) {
    assert.throws(
      () => buildStatementMemberSearch(
        invalid,
        ["admission"],
        "Kasun"
      ),
      /Invalid/
    );
  }
});

test("unsupported categories and short searches are rejected", () => {
  assert.throws(
    () => buildStatementMemberSearch(
      scope,
      ["unknown"],
      "Kasun"
    ),
    /Invalid/
  );

  assert.throws(
    () => buildStatementMemberSearch(
      scope,
      ["admission"],
      "A"
    ),
    /Invalid/
  );
});