"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildOutstandingQuery,
} = require("../src/services/admissionOutstandingService");

const restricted = {
  organizationId: 3,
  branchId: 3,
  userId: 5,
  canViewContacts: false,
};

const authorized = {
  ...restricted,
  canViewContacts: true,
};

const searchOptions = search => ({
  search,
  page: 1,
  pageSize: 25,
});

test("restricted staff cannot search private phone numbers", () => {
  const result = buildOutstandingQuery(
    restricted,
    searchOptions("0771234567")
  );

  assert.doesNotMatch(
    result.cte,
    /phone_primary_normalized\s+LIKE/
  );

  assert.doesNotMatch(
    result.cte,
    /phone_secondary_normalized\s+LIKE/
  );

  assert.deepEqual(
    result.params,
    [
      3,
      3,
      "%0771234567%",
      "%0771234567%",
    ]
  );
});

test("restricted staff cannot search private NIC hashes", () => {
  const result = buildOutstandingQuery(
    restricted,
    searchOptions("901234567V")
  );

  assert.doesNotMatch(
    result.cte,
    /nic_lookup_hash\s*=\s*\?/
  );

  assert.equal(result.params.length, 4);
});

test("restricted staff retain name and code search", () => {
  const result = buildOutstandingQuery(
    restricted,
    searchOptions("MBR-000001")
  );

  assert.match(
    result.cte,
    /full_name LIKE \?/
  );

  assert.match(
    result.cte,
    /member_code LIKE \?/
  );
});

test("restricted phone output remains hidden", () => {
  const result = buildOutstandingQuery(
    restricted,
    searchOptions("")
  );

  assert.match(
    result.cte,
    /NULL AS phone_primary/
  );

  assert.match(
    result.cte,
    /NULL AS phone_secondary/
  );
});

test("authorized staff retain phone search", () => {
  const result = buildOutstandingQuery(
    authorized,
    searchOptions("0771234567")
  );

  assert.match(
    result.cte,
    /phone_primary_normalized LIKE \?/
  );

  assert.match(
    result.cte,
    /phone_secondary_normalized LIKE \?/
  );

  assert.ok(
    result.params.includes("%94771234567%")
  );
});

test("member search wildcard characters remain escaped", () => {
  const result = buildOutstandingQuery(
    restricted,
    searchOptions("A%_!")
  );

  assert.deepEqual(
    result.params,
    [
      3,
      3,
      "%A!%!_!!%",
      "%A!%!_!!%",
    ]
  );
});

test("missing visibility flag fails closed", () => {
  const result = buildOutstandingQuery(
    {
      organizationId: 3,
      branchId: 3,
      userId: 5,
    },
    searchOptions("0771234567")
  );

  assert.doesNotMatch(
    result.cte,
    /phone_primary_normalized\s+LIKE/
  );
});