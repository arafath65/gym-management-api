"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { reports, buildProgressQuery, buildCoverageQuery } = require("../src/controllers/operationsReports/fitness");

const ctx = { organizationId: 2, ids: [3, 4], from: "2026-11-01", to: "2026-12-01", today: "2026-12-10" };

test("assessment reports check the correct permissions and bind both scopes", () => {
  assert.deepEqual(reports["fitness-progress"].permissions, ["member_fitness.view"]);
  assert.deepEqual(reports["fitness-coverage"].permissions, ["member_fitness.view", "members.view"]);
  const progress = buildProgressQuery(ctx);
  assert.match(progress.sql, /p\.organization_id = \? AND p\.branch_id IN \(\?, \?\)/);
  assert.match(progress.sql, /m\.organization_id = p\.organization_id AND m\.id = p\.member_id/);
  assert.deepEqual(progress.args, [2, 3, 4, ctx.from, ctx.to, 10001]);
  const coverage = buildCoverageQuery(ctx);
  assert.match(coverage.sql, /p\.organization_id = \? AND p\.branch_id IN \(\?, \?\)/);
  assert.match(coverage.sql, /m\.organization_id = \? AND m\.registration_branch_id IN \(\?, \?\)/);
  assert.match(coverage.sql, /m\.status = 'active'/);
  assert.deepEqual(coverage.args, [ctx.to, ctx.from, 2, 3, 4, ctx.to, 2, 3, 4, ctx.to, 10001]);
  for (const q of [progress, coverage]) {
    assert.equal((q.sql.match(/\?/g) || []).length, q.args.length);
    assert.doesNotMatch(q.sql, /photo|notes|phone|email|date_of_birth/);
  }
  assert.throws(() => buildProgressQuery({ ...ctx, ids: [] }), { statusCode: 403 });
});

test("progress compares like-for-like with each member's first available value", async () => {
  const first = { measurement_date: "2026-11-01", measurement_month: "2026-11",
    member_id: 1, member_name: "Example Alex", member_code: "EX1", branch_name: "North",
    weight_kg: "81.20", bmi: "24.70", waist_cm: null, photo_path: "Not requested", notes: "Not requested" };
  const progress = await reports["fitness-progress"].load(ctx, async () => [[
    first,
    { ...first, member_id: 2, member_code: "EX2", weight_kg: "73.00" },
    { ...first, measurement_date: "2026-11-10", weight_kg: "79.40", bmi: null, waist_cm: "80.10" },
    { ...first, measurement_date: "2026-11-20", weight_kg: "80.00", bmi: "24.20", waist_cm: "81.00" },
  ]]);
  assert.equal(progress.rows[0].weight_change_kg, -1.2);
  assert.equal(progress.rows[0].bmi_change, -0.5);
  assert.equal(progress.rows[0].waist_change_cm, 0.9);
  assert.equal(progress.rows[1].bmi_change, null);
  assert.equal(progress.rows[1].waist_change_cm, null);
  assert.equal(progress.rows[2].weight_change_kg, null);
  assert.equal(progress.rows[3].weight_change_kg, null);
  assert.equal(progress.totals["Assessed members"], 2);
  assert.equal(progress.chartIdentity, "member_code");
  assert.equal(progress.chartDate, "measurement_date");
  assert.equal(progress.chartMetrics.weight_kg, "Weight (kg)");
  assert.equal(progress.chartMetrics.bmi, "BMI (kg/m2)");
  assert.doesNotMatch(JSON.stringify(progress), /Not requested/);
});

test("coverage is as of period end, with missing, recent and follow-up statuses", async () => {
  const data = await reports["fitness-coverage"].load(ctx, async () => [[
    { member_code: "EX1", last_assessment: null, days_since: null, assessments_in_period: 0 },
    { member_code: "EX2", last_assessment: "2026-10-31", days_since: 31, assessments_in_period: "0" },
    { member_code: "EX3", last_assessment: "2026-11-01", days_since: 30, assessments_in_period: "2" },
    { member_code: "EX4", last_assessment: "2026-12-01", days_since: 0, assessments_in_period: "1" },
  ]]);
  assert.deepEqual(data.rows.map(row => row.status), [
    "No assessment in scope", "Over 30 days", "Within 30 days", "Within 30 days",
  ]);
  assert.deepEqual(data.rows.map(row => row.assessments_in_period), [0, 0, 2, 1]);
  assert.equal(data.totals["Within 30 days"], 2);
});

test("both assessment reports refuse truncated records", async () => {
  for (const report of Object.values(reports)) {
    await assert.rejects(report.load(ctx, async () => [Array(10001).fill({})]), { statusCode: 422 });
  }
});
