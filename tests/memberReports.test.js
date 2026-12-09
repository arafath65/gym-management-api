"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildMemberReportQuery, createMemberReportHandler } = require("../src/controllers/memberReportsController");
const today = "2026-12-09";
const staff = {
  organizationId: 8, userId: 5, branchId: 3,
  branches: [{ id: 3 }, { id: 4 }],
  permissions: ["members.view", "member_memberships.view"],
};

async function request(report, query, { permissions = staff.permissions, rows = [] } = {}) {
  let sqlCall;
  const handler = createMemberReportHandler({
    now: () => today,
    queryDb: async (sql, args) => {
      sqlCall = { sql, args };
      return [rows];
    },
  });
  const result = { status: 200 };
  await handler(
    { gymStaff: { ...staff, permissions }, params: { report }, query },
    { status(code) { result.status = code; return this; }, json(body) { result.body = body; return this; } }
  );
  return { ...result, sqlCall };
}

test("member reports restrict queries to authorized registration branches", async () => {
  const denied = await request("directory", { branch_id: "77" });
  assert.equal(denied.status, 403);
  assert.equal(denied.sqlCall, undefined);
  const allowed = await request("growth", { branch_id: "all" });
  assert.deepEqual(allowed.body.branch_scope.ids, [3, 4]);
  assert.match(allowed.sqlCall.sql, /organization_id = \?[\s\S]+registration_branch_id IN \(\?, \?\)/);
  assert.deepEqual(allowed.sqlCall.args.slice(0, 3), [8, 3, 4]);
  const branch = await request("birthdays", { branch_id: "4", month: "4" });
  assert.deepEqual(branch.body.branch_scope, { type: "branch", branch_id: 4, ids: [4] });
  assert.equal(branch.body.month, 4);
});

test("member access and retention access are checked before querying", async () => {
  for (const denied of [
    await request("directory", {}, { permissions: [] }),
    await request("retention", {}, { permissions: ["members.view"] }),
  ]) {
    assert.equal(denied.status, 403);
    assert.equal(denied.sqlCall, undefined);
  }
});

test("invalid dates, months, report IDs and the row cap fail explicitly", async () => {
  for (const [report, query] of [
    ["birthdays", { month: "13" }],
    ["growth", { from: "2026-02-30", to: "2026-03-01" }],
    ["retention", { from: "2026-12-01", to: "2026-12-10" }],
    ["other", {}],
  ]) {
    const bad = await request(report, query);
    assert.equal(bad.status, 400);
    assert.equal(bad.sqlCall, undefined);
  }
  assert.equal((await request("directory", {}, { rows: Array(10001).fill({}) })).status, 422);
});

test("directory masks phones and birthday and age queries require confirmed birth dates", async () => {
  const directory = await request("directory", {}, { rows: [{ id: 1, contact: "077-123-4567" }] });
  assert.equal(directory.body.rows[0].contact, "07******67");
  const scope = { organizationId: 8, ids: [3, 4] };
  const birthday = buildMemberReportQuery("birthdays", scope, {}, today);
  assert.match(birthday.sql, /date_of_birth_confirmed = 1/);
  assert.match(birthday.sql, /'%m-%d'\) AS birthday/);
  const demo = buildMemberReportQuery("demographics", scope, {}, today);
  assert.match(demo.sql, /WHEN m.date_of_birth_confirmed = 1/);
  assert.doesNotMatch(demo.sql, /full_name|phone_primary|member_code/);
});

test("retention separates follow-up from non-renewal and binds every placeholder", () => {
  for (const name of ["directory", "growth", "demographics", "birthdays", "retention"]) {
    const query = buildMemberReportQuery(name, { organizationId: 8, ids: [3, 4] }, {}, today);
    assert.equal((query.sql.match(/\?/g) || []).length, query.args.length);
    if (name === "retention") {
      assert.match(query.sql, /ROW_NUMBER\(\) OVER \(PARTITION BY m.id/);
      assert.match(query.sql, /JOIN member_membership_members cohort_member[\s\S]*cohort_member\.member_id = m\.id[\s\S]*x\.id = cohort_member\.membership_id/);
      assert.match(query.sql, /JOIN member_membership_members renewal_member[\s\S]*renewal_member\.membership_id = n\.id[\s\S]*renewal_member\.member_id = c\.id/);
      assert.doesNotMatch(query.sql, /\b(?:x|n)\.member_id\b/);
      assert.match(query.sql, /n.end_date IS NULL OR n.end_date > c.expired_on/);
      assert.match(query.sql, /THEN 'follow_up'[\s\S]+ELSE 'not_renewed'/);
    }
  }
});

for (const report of ["directory", "growth"]) {
  test(`${report}: only the member report phone permission reveals full numbers`, async () => {
    const phone = "+94 77 123 4567";
    const rows = [{ id: 7, contact: phone }, { id: 8, contact: null }];
    const restricted = await request(report, { show_full_phone: "true" }, { rows });
    assert.match(restricted.sqlCall.sql, /m\.phone_primary[\s\S]*m\.phone_secondary\) AS contact/);
    assert.equal(restricted.body.rows[0].contact, "94*******67");
    assert.equal(restricted.body.rows[1].contact, null);
    assert.ok(!JSON.stringify(restricted.body).includes(phone));
    const allowed = await request(report, {}, {
      permissions: [...staff.permissions, "members.directory_phone.view"], rows,
    });
    assert.deepEqual(allowed.body.rows, rows);
    const phoneOnly = await request(report, {}, {
      permissions: ["members.directory_phone.view"], rows,
    });
    assert.equal(phoneOnly.status, 403);
    assert.equal(phoneOnly.sqlCall, undefined);
    const otherBranch = await request(report, { branch_id: "77" }, {
      permissions: [...staff.permissions, "members.directory_phone.view"], rows,
    });
    assert.equal(otherBranch.status, 403);
    assert.equal(otherBranch.sqlCall, undefined);
  });
}
