"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildAttendanceReportQueries, createAttendanceReportHandler } = require("../src/controllers/attendanceReportsController");
const today = "2026-12-10";
const staff = {
  organizationId: 2, userId: 10, branchId: 3,
  branches: [{ id: 3 }, { id: 4 }],
  permissions: ["attendance.view", "members.view"],
};

async function request(report, query = {}, gymStaff = staff, visitRows = []) {
  const calls = [];
  const handler = createAttendanceReportHandler({
    queryDb: async (sql, args) => {
      calls.push({ sql, args });
      if (sql.includes("AS today")) return [[{ today }]];
      if (sql.includes("FROM member_attendance")) return [visitRows];
      return [[{ member_id: 5 }]];
    },
  });
  const r = { status: 200, calls };
  await handler({ params: { report }, query, gymStaff }, {
    status(code) { r.status = code; return this; },
    json(body) { r.body = body; return this; },
  });
  return r;
}

test("attendance reports scope visits by check-in branch and roster by registration branch", async () => {
  const r = await request("members", { branch_id: "all", from: "2026-12-01", to: today });
  assert.equal(r.body.report, "members");
  assert.deepEqual(r.body.branch_scope, { type: "all", branch_id: null, ids: [3, 4] });
  assert.match(r.calls[1].sql, /a\.organization_id = \? AND a\.branch_id IN \(\?, \?\)/);
  assert.deepEqual(r.calls[1].args, [today, 2, 3, 4, "2026-12-01", today, 10001]);
  assert.match(r.calls[2].sql, /m\.registration_branch_id IN \(\?, \?\)/);
  assert.match(r.calls[2].sql, /m\.status = 'active'/);
  assert.doesNotMatch(r.calls[1].sql + r.calls[2].sql, /phone|email|date_of_birth|invoice/);
  for (const call of r.calls) assert.equal((call.sql.match(/\?/g) || []).length, call.args.length);
  assert.deepEqual(r.body.members, [{ member_id: 5 }]);
});

test("attendance and member permissions are checked before roster or unauthorized branch queries", async () => {
  const readOnly = { ...staff, permissions: ["attendance.view"] };
  for (const r of [
    await request("visits", {}, { ...staff, permissions: ["members.view"] }),
    await request("members", {}, readOnly),
    await request("visits", { branch_id: "77" }, readOnly),
  ]) {
    assert.equal(r.status, 403);
    assert.deepEqual(r.calls, []);
  }
  const r = await request("checkout", {}, readOnly);
  assert.equal(r.status, 200);
  assert.equal(r.calls.length, 2);
  assert.deepEqual(r.body.members, []);
});

test("stale open visits are not currently inside, legacy visits remain distinct, and only complete visits count for duration", () => {
  const { visits } = buildAttendanceReportQueries("checkout", { organizationId: 2, ids: [3] }, {}, today);
  assert.match(visits.sql, /attendance_status = 'open' AND a\.attendance_date = \? THEN 'inside'/);
  assert.match(visits.sql, /THEN 'legacy_untracked'/);
  assert.match(visits.sql, /ELSE 'missing_checkout'/);
  assert.match(visits.sql, /attendance_status = 'checked_out' AND a\.checked_out_at >= a\.checked_in_at/);
});

test("invalid dates, unsupported reports and result caps fail without returning partial reports", async () => {
  for (const q of [{ from: "2026-02-30" }, { to: "2026-12-11" }, { from: "2024-01-01" }, { from: today, to: "2026-12-09" }]) {
    const r = await request("visits", q);
    assert.equal(r.status, 400);
    assert.equal(r.calls.length, 1);
  }
  const unknown = await request("other");
  assert.equal(unknown.status, 400);
  assert.equal(unknown.calls.length, 0);
  const large = await request("visits", {}, staff, Array(10001).fill({ id: 1 }));
  assert.equal(large.status, 422);
  assert.equal(large.body.visits, undefined);
});
