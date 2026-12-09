"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { reports } = require("../src/controllers/operationsReports/membership");

const ctx = {
  organizationId: 8, ids: [3, 4], from: "2026-11-01", to: "2026-11-30", today: "2026-12-09",
  permissions: ["member_memberships.view"],
};

function capture(rows) {
  const out = {
    calls: [],
    query: async (sql, args) => {
      out.calls.push({ sql, args });
      assert.equal(args.length, (sql.match(/\?/g) || []).length);
      assert.equal(args.at(-1), 10001);
      return [rows];
    },
  };
  return out;
}

test("membership overview uses assignment branch, no amounts, and hides members without member access", async () => {
  const r = reports["membership-overview"];
  const db = capture([{status:"Active", expiry:"Upcoming expiry"}, {status:"Scheduled", starts_on:"2026-12-15"}]);
  const result = await r.load(ctx, db.query);
  assert.match(db.calls[0].sql, /x\.organization_id = \? AND x\.branch_id IN \(\?, \?\)/);
  assert.match(db.calls[0].sql, /x\.start_date <= LEAST\(\?, \?\)/);
  assert.match(db.calls[0].sql, /x.end_date <= DATE_ADD\(\?, INTERVAL 30 DAY\)/);
  assert.doesNotMatch(db.calls[0].sql, /full_name|price_snapshot/);
  assert.equal(result.columns.member, undefined);
  assert.equal(result.totals["Upcoming expiry"], 1);
  assert.equal(result.totals["Assignments in period"], 1);
  assert.equal(result.totals["Scheduled (next 30 days)"], 1);
  assert.deepEqual(result.rows.map(r => r.period_coverage), ["In selected period", "Scheduled (next 30 days)"]);
  assert.deepEqual(db.calls[0].args.slice(8, 14), [ctx.to, ctx.today, ctx.from, ctx.from, ctx.today, ctx.today]);
  await r.load({...ctx, permissions:[...ctx.permissions, "members.view"]}, db.query);
  assert.match(db.calls[1].sql, /m\.organization_id = x\.organization_id AND m\.id = x\.primary_member_id/);
});

test("membership renewals count each member once on registration branch and keep subsequent returns distinct", async () => {
  const r = reports["membership-renewals"];
  assert.deepEqual(r.permissions, ["member_memberships.view", "members.view"]);
  const db = capture([
    {days_since_expiry:45, outcome:"Retained"},
    {days_since_expiry:31, outcome:"Not renewed within 30 days", later_return:"Yes"},
    {days_since_expiry:20, outcome:"Follow-up window"},
  ]);
  const result = await r.load({...ctx,permissions:r.permissions}, db.query);
  assert.match(db.calls[0].sql, /m\.registration_branch_id IN \(\?, \?\)/);
  assert.match(db.calls[0].sql, /ROW_NUMBER\(\) OVER \(PARTITION BY m.id/);
  assert.match(db.calls[0].sql, /n.start_date <= LEAST\(\?, DATE_ADD\(c.expiry_date, INTERVAL 30 DAY\)\)/);
  assert.match(db.calls[0].sql, /n.start_date > DATE_ADD\(c.expiry_date, INTERVAL 30 DAY\)/);
  assert.equal(result.rows[1].later_return, "Yes");
  assert.equal(result.totals["Renewal rate (30-day window closed)"], "50.0%");
});

test("membership finance gates SQL, keeps invoice balances separate and totals each currency exactly", async () => {
  const r = reports["membership-finance"];
  const db = capture([
    {record_type:"Collection", currency:"LKR", amount:"900.01"},
    {record_type:"Refund", currency:"LKR", amount:"-250.01"},
    {record_type:"Outstanding", currency:"USD", amount:"15.59"},
  ]);
  await assert.rejects(r.load(ctx, db.query), err => err.statusCode === 403);
  assert.equal(db.calls.length, 0);
  const result = await r.load({...ctx,permissions:r.permissions}, db.query);
  assert.match(db.calls[0].sql, /member_membership_refunds/);
  assert.match(db.calls[0].sql, /member_membership_invoice_waivers/);
  assert.match(db.calls[0].sql, /e.event_type <> 'outstanding' OR e.amount > 0/);
  assert.doesNotMatch(db.calls[0].sql, /member_program|member_admission|phone_primary|full_name/);
  assert.equal(result.totals["Net collections (LKR)"], "650.00");
  assert.equal(result.totals["Outstanding (USD)"], "15.59");
});

test("membership reports reject overflow and empty scope rather than querying anything or truncating", async () => {
  const db = capture(Array(10001).fill({}));
  for (const r of Object.values(reports)) {
    await assert.rejects(r.load({...ctx,ids:[],permissions:r.permissions}, db.query), err => err.statusCode === 403);
    await assert.rejects(r.load({...ctx,permissions:r.permissions}, db.query), err => err.statusCode === 422);
  }
  assert.equal(db.calls.length, 3);
});
