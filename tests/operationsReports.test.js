"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { createOperationsReportHandler, resolvePeriod } = require("../src/controllers/operationsReportsController");
const { mobilityQueries, financeQuery } = require("../src/controllers/operationsReports/branch");
const today = "2026-12-10";
const staff = { organizationId: 9, userId: 2, branchId: 3, branches: [{ id: 3 }, { id: 7 }],
  permissions: ["branches.view", "members.view"] };
const response = () => ({
  statusCode: 200,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

test("dispatcher enforces role, authorized branch, date and declared output columns", async () => {
  const defs = new Map([["check", {
    permissions: ["branches.view"], anyPermissions: ["members.view"],
    load: async (ctx, query) => {
      assert.deepEqual(ctx.ids, [3,7]);
      assert.equal(ctx.from, "2026-12-01");
      assert.equal(ctx.to, today);
      await query("SELECT 1", []);
      return { columns: { name: "Name" }, rows: [{ name: "Test", raw_payload: "private", secret: {} }] };
    },
  }]]);
  let dbCalls = 0;
  const handler = createOperationsReportHandler({ reportDefinitions: defs, now: () => today,
    queryDb: async () => { dbCalls++; return [[]]; } });
  for (const [requestStaff, branch, code] of [
    [{ ...staff, permissions: ["branches.view"] }, "all", 403],
    [staff, "77", 403],
  ]) {
    const r = response();
    await handler({ params:{report:"check"}, query:{branch_id:branch}, gymStaff:requestStaff }, r);
    assert.equal(r.statusCode, code);
  }
  assert.equal(dbCalls, 0);
  const allowed = response();
  await handler({ params:{report:"check"}, query:{branch_id:"all"}, gymStaff:staff }, allowed);
  assert.equal(dbCalls, 1);
  assert.deepEqual(allowed.body.rows, [{ name:"Test" }]);
  assert.equal(allowed.body.branch_scope.type, "all");
});

test("report date ranges reject rollover, future and oversized ranges", () => {
  for (const query of [{from:"2026-02-30"}, {to:"2026-12-11"}, {from:"2024-01-01"}]) {
    assert.throws(() => resolvePeriod(query,today), { statusCode:400 });
  }
  assert.deepEqual(resolvePeriod({},today), {from:"2026-12-01",to:today});
});

test("branch overview only queries authorized metrics and scopes all queries by organization and branch", () => {
  const base = { organizationId: 9, ids: [3,7], from:"2026-12-01", to:today, today };
  const scoped = mobilityQueries({...base, permissions:["members.view"]});
  assert.match(scoped.sql,/m\.organization_id = b\.organization_id AND m\.registration_branch_id = b\.id/);
  assert.match(scoped.sql,/b\.organization_id = \? AND b\.id IN \(\?, \?\)/);
  assert.doesNotMatch(scoped.sql,/member_attendance|member_memberships/);
  const all = mobilityQueries({...base, permissions:["members.view","attendance.view","member_memberships.view"]});
  assert.match(all.sql,/a\.branch_id = b\.id/);
  assert.match(all.sql,/p\.branch_id = b\.id/);
  assert.equal((all.sql.match(/\?/g) || []).length, all.args.length);
});

test("branch finance requires permissions, separates currencies and only queries authorized sources", () => {
  const base = { organizationId: 9, ids: [3,7], from:"2026-12-01", to:today, today };
  assert.equal(financeQuery({...base, permissions:[]}), null);
  const p = financeQuery({...base, permissions:["member_program_billing.payments.view"]});
  assert.match(p.sql,/member_program_payments/);
  assert.doesNotMatch(p.sql,/member_membership_|member_admission_|member_program_invoices/);
  assert.match(p.sql,/GROUP BY branch_id, branch_name, category, currency_code, measure/);
  assert.match(p.sql,/p\.organization_id = \?[\s\S]*p\.branch_id IN \(\?, \?\)/);
  assert.equal((p.sql.match(/\?/g) || []).length, p.args.length);
});
