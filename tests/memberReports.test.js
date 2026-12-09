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
  const branch = await request("demographics", { branch_id: "4" });
  assert.deepEqual(branch.body.branch_scope, { type: "branch", branch_id: 4, ids: [4] });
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

test("invalid dates, removed report IDs and the row cap fail explicitly", async () => {
  for (const [report, query] of [
    ["birthdays", {}],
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

test("demographics uses saved NIC-derived dates or manually confirmed dates", () => {
  const demo = buildMemberReportQuery("demographics", { organizationId: 8, ids: [3, 4] }, {}, today);
  assert.match(demo.sql, /m\.date_of_birth_confirmed = 1 OR m\.date_of_birth_source = 'nic_decoded'/);
  assert.match(demo.sql, /TIMESTAMPDIFF\(YEAR, m\.date_of_birth, \?\) ELSE NULL END AS age/);
  assert.match(demo.sql, /m\.date_of_birth <= \?/);
  assert.match(demo.sql, /m\.city/);
  assert.doesNotMatch(demo.sql, /member_membership_members|member_program_assignments/);
});

test("demographics scopes and formats current plans and programs by permission", async () => {
  const rows = [{
    id: 7, full_name: "Sample Member", age: 34, area: "Sample City",
    contact: "0771234567", plan_names: ["Monthly", "Monthly"], program_names: '["Strength"]',
  }];
  const scope = { organizationId: 8, ids: [3, 4] };
  const scoped = await request("demographics", { branch_id: "all" }, { rows });
  assert.equal(scoped.body.member_details_available, true);
  assert.equal(scoped.body.rows[0].membership, "Plan: Monthly");
  assert.equal(scoped.body.rows[0].contact, "07******67");
  assert.ok(!Object.hasOwn(scoped.body.rows[0], "program_names"));
  assert.match(scoped.sqlCall.sql, /mm\.organization_id = m\.organization_id AND mm\.member_id = m\.id AND mm\.status = 'active'/);
  assert.doesNotMatch(scoped.sqlCall.sql, /member_program_assignments/);
  const full = await request("demographics", { branch_id: "4" }, {
    rows, permissions: [...staff.permissions, "member_programs.view", "members.directory_phone.view"],
  });
  assert.equal(full.body.rows[0].membership, "Plan: Monthly | Program: Strength");
  assert.equal(full.body.rows[0].contact, "0771234567");
  assert.doesNotMatch(JSON.stringify(full.body), /plan_names|program_names|date_of_birth/);
  assert.match(full.sqlCall.sql, /p\.organization_id = m\.organization_id AND p\.member_id = m\.id/);
  assert.equal((full.sqlCall.sql.match(/\?/g) || []).length, full.sqlCall.args.length);
  const noAccess = await request("demographics", {}, { rows, permissions: ["members.view"] });
  assert.equal(noAccess.body.rows[0].membership, null);
  assert.doesNotMatch(noAccess.sqlCall.sql, /member_membership_members|member_program_assignments/);
  const denied = await request("demographics", { branch_id: "77" }, { rows });
  assert.equal(denied.status, 403);
  assert.equal(denied.sqlCall, undefined);
});

test("retention separates follow-up from non-renewal and binds every placeholder", () => {
  for (const name of ["directory", "growth", "demographics", "retention"]) {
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

for (const report of ["directory", "growth", "demographics"]) {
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
    assert.deepEqual(allowed.body.rows.map(row => row.contact), rows.map(row => row.contact));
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
