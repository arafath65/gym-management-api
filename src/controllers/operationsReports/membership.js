"use strict";

const { buildSource } = require("../financialReportsController");
const ROW_CAP = 10000;
const memberPermission = "member_memberships.view";
const financePermissions = [
  memberPermission, "member_billing.reports.view",
  "member_billing.dashboard.outstanding_collection.view",
  "member_billing.invoices.view", "member_billing.payments.view",
  "member_billing.refunds.view", "member_billing.waivers.view",
];

function placeholders(ctx) {
  if (!Array.isArray(ctx.ids) || !ctx.ids.length) {
    throw Object.assign(new Error("An authorized reporting branch is required."), { statusCode: 403 });
  }
  return ctx.ids.map(() => "?").join(", ");
}

async function queryRows(queryDb, sql, args) {
  const [rows] = await queryDb(sql, args);
  if (rows.length > ROW_CAP) {
    throw Object.assign(new Error("This report exceeds 10,000 records. Narrow the period or choose one branch."), { statusCode: 422 });
  }
  return rows;
}

async function overview(ctx, queryDb) {
  const scoped = placeholders(ctx);
  const [today, from, to] = [ctx.today, ctx.from, ctx.to];
  const canSeeMembers = ctx.permissions.includes("members.view");
  const rows = await queryRows(queryDb, `SELECT v.*
  FROM (
    SELECT x.id, x.plan_name_snapshot AS plan, b.name AS branch,
      ${canSeeMembers ? "m.full_name AS member, m.member_code," : ""}
      DATE_FORMAT(x.start_date, '%Y-%m-%d') AS starts_on,
      DATE_FORMAT(x.end_date, '%Y-%m-%d') AS expires_on,
      CASE
        WHEN x.status = 'active' AND x.start_date > ? THEN 'Scheduled'
        WHEN x.status IN ('active', 'expired') AND x.end_date <= ? THEN 'Expired'
        WHEN x.status = 'active' THEN 'Active'
        WHEN x.status = 'paused' THEN 'Paused'
        WHEN x.status = 'cancelled' THEN 'Cancelled'
        ELSE 'Expired'
      END AS status,
      CASE WHEN x.status = 'active' AND x.start_date <= ?
          AND x.end_date > ? AND x.end_date <= DATE_ADD(?, INTERVAL 30 DAY)
        THEN 'Upcoming expiry' ELSE 'Other' END AS expiry,
      DATE_FORMAT(x.cancelled_on, '%Y-%m-%d') AS cancelled_on
    FROM member_memberships x
    JOIN branches b ON b.organization_id = x.organization_id AND b.id = x.branch_id
    ${canSeeMembers ? "LEFT JOIN members m ON m.organization_id = x.organization_id AND m.id = x.primary_member_id" : ""}
    WHERE x.organization_id = ? AND x.branch_id IN (${scoped})
      AND ((x.start_date <= LEAST(?, ?) AND (x.end_date IS NULL OR x.end_date >= ?)
          AND (x.cancelled_on IS NULL OR x.cancelled_on >= ?))
        OR (x.status = 'active' AND x.start_date > ? AND x.start_date <= DATE_ADD(?, INTERVAL 30 DAY)))
  ) v ORDER BY v.expires_on IS NULL, v.expires_on, v.plan, v.id LIMIT ?`, [
    today, today, today, today, today, ctx.organizationId, ...ctx.ids,
    to, today, from, from, today, today, ROW_CAP + 1,
  ]);
  const periodRows = rows.filter(r => r.status !== "Scheduled");
  return {
    rows: rows.map(r => ({ ...r, period_coverage: r.status === "Scheduled" ? "Scheduled (next 30 days)" : "In selected period" })),
    columns: {
      period_coverage: "Period Coverage", plan: "Membership Plan", ...(canSeeMembers ? { member: "Primary Member", member_code: "Member Code" } : {}),
      branch: "Assignment Branch", starts_on: "Start Date", expires_on: "Expiry Date",
      status: "Status", expiry: "Expiry Watch", cancelled_on: "Cancelled On",
    },
    groupings: { period_coverage: "Period Coverage", status: "Membership Status", plan: "Plan Popularity", expiry: "Expiry Watch", branch: "Assignment Branch" },
    totals: {
      "Assignments in period": periodRows.length,
      "Active": periodRows.filter(r => r.status === "Active").length,
      "Upcoming expiry": periodRows.filter(r => r.expiry === "Upcoming expiry").length,
      "Scheduled (next 30 days)": rows.length - periodRows.length,
    },
    note: "One row per plan assignment, including group plans. Plan popularity counts assignments, not people. Period totals count only started plans overlapping the selected dates. Future starts in the next 30 days are displayed separately and excluded from period totals. Status and upcoming expiries are evaluated as of the snapshot.",
  };
}

async function renewals(ctx, queryDb) {
  const scoped = placeholders(ctx);
  const rows = await queryRows(queryDb, `WITH cohort AS (
    SELECT m.id, m.member_code, m.full_name AS member, b.name AS branch,
      x.plan_name_snapshot AS plan, x.end_date AS expiry_date,
      ROW_NUMBER() OVER (PARTITION BY m.id ORDER BY x.end_date DESC, x.id DESC) AS position
    FROM members m
    JOIN branches b ON b.organization_id = m.organization_id AND b.id = m.registration_branch_id
    JOIN member_membership_members cm ON cm.organization_id = m.organization_id AND cm.member_id = m.id
    JOIN member_memberships x ON x.organization_id = cm.organization_id AND x.id = cm.membership_id
    WHERE m.organization_id = ? AND m.registration_branch_id IN (${scoped})
      AND x.status IN ('active', 'expired') AND x.end_date BETWEEN ? AND ?
  ), renewal_flags AS (
    SELECT c.*, datediff(?, c.expiry_date) AS days_since_expiry,
      EXISTS (
        SELECT 1 FROM member_memberships n
        JOIN member_membership_members nm ON nm.organization_id = n.organization_id AND nm.membership_id = n.id
        WHERE n.organization_id = ? AND nm.member_id = c.id
          AND n.status IN ('active', 'expired', 'paused')
          AND n.start_date <= LEAST(?, DATE_ADD(c.expiry_date, INTERVAL 30 DAY))
          AND (n.end_date IS NULL OR n.end_date > c.expiry_date)
      ) AS retained,
      EXISTS (
        SELECT 1 FROM member_memberships n
        JOIN member_membership_members nm ON nm.organization_id = n.organization_id AND nm.membership_id = n.id
        WHERE n.organization_id = ? AND nm.member_id = c.id
          AND n.status IN ('active', 'expired', 'paused')
          AND n.start_date > DATE_ADD(c.expiry_date, INTERVAL 30 DAY) AND n.start_date <= ?
      ) AS returned_late
    FROM cohort c WHERE c.position = 1
  )
  SELECT id, member, member_code, branch, plan,
    DATE_FORMAT(expiry_date, '%Y-%m-%d') AS expired_on, days_since_expiry,
    CASE WHEN retained THEN 'Retained' WHEN days_since_expiry < 30 THEN 'Follow-up window'
      ELSE 'Not renewed within 30 days' END AS outcome,
    CASE WHEN NOT retained AND returned_late THEN 'Yes' ELSE 'No' END AS later_return
  FROM renewal_flags ORDER BY expiry_date DESC, member, id LIMIT ?`, [
    ctx.organizationId, ...ctx.ids, ctx.from, ctx.to,
    ctx.today, ctx.organizationId, ctx.today, ctx.organizationId, ctx.today, ROW_CAP + 1,
  ]);
  const mature = rows.filter(r => Number(r.days_since_expiry) >= 30);
  const matureRenewed = mature.filter(r => r.outcome === "Retained").length;
  return {
    rows,
    columns: {
      member: "Member Name", member_code: "Member Code", branch: "Registration Branch",
      plan: "Expiring Plan", expired_on: "Expiry Date", outcome: "Outcome", later_return: "Returned After 30 Days",
    },
    groupings: { outcome: "Renewal Outcome", plan: "Expiring Plan", branch: "Registration Branch", later_return: "Late Return" },
    totals: {
      "Members": rows.length,
      "Retained": rows.filter(r => r.outcome === "Retained").length,
      "Follow-up": rows.filter(r => r.outcome === "Follow-up window").length,
      "Renewal rate (30-day window closed)": mature.length ? `${(100 * matureRenewed / mature.length).toFixed(1)}%` : "Not available",
    },
    note: "Counts the latest qualifying expiry per member in the period, using registration branch. A continuation or replacement plan starting no later than 30 days after expiry counts as retained. A later return is labelled separately. Renewal rate uses only members whose full 30-day window has elapsed.",
  };
}

function cents(amount) {
  const [, sign, major, decimal = ""] = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(amount)) || [];
  if (!major) throw new Error("Invalid membership ledger amount.");
  return (BigInt(major) * 100n + BigInt(decimal.padEnd(2, "0"))) * (sign ? -1n : 1n);
}

function money(amount) {
  const sign = amount < 0n ? "-" : "";
  const n = amount < 0n ? -amount : amount;
  return `${sign}${n / 100n}.${String(n % 100n).padStart(2, "0")}`;
}

async function finance(ctx, queryDb) {
  placeholders(ctx);
  if (!financePermissions.every(p => ctx.permissions.includes(p))) {
    throw Object.assign(new Error("Membership billing report permission is required."), { statusCode: 403 });
  }
  const canSeeMembers = ctx.permissions.includes("members.view");
  const period = { from: ctx.from, to: ctx.to };
  const sources = [
    buildSource("membership", ctx, period, "revenue", canSeeMembers, false),
    buildSource("refund", ctx, period, "revenue", canSeeMembers, false),
    buildSource("membership_due", ctx, {}, "dues", canSeeMembers, false),
  ];
  const rows = await queryRows(queryDb, `SELECT e.record_id,
    CASE e.event_type WHEN 'payment' THEN 'Collection' WHEN 'refund' THEN 'Refund'
      ELSE 'Outstanding' END AS record_type,
    LEFT(e.event_date, 10) AS record_date, e.branch_name AS branch, e.reference_number AS reference,
    e.currency_code AS currency, e.amount, e.detail
    ${canSeeMembers ? ", e.member_name AS member, e.member_code" : ""}
  FROM (${sources.map(({sql}) => `SELECT s.record_id, s.event_type, s.event_date, s.branch_name,
      s.reference_number, s.currency_code, s.amount, s.detail, s.member_name, s.member_code FROM (${sql}) s`).join(" UNION ALL ")}) e
  WHERE e.event_type <> 'outstanding' OR e.amount > 0
  ORDER BY e.event_date DESC, e.event_type, e.record_id DESC LIMIT ?`, [
    ...sources.flatMap(s => s.params), ROW_CAP + 1,
  ]);
  const totals = { "Records": rows.length };
  const buckets = new Map();
  for (const row of rows) {
    const currency = /^[A-Z]{3}$/.test(row.currency) ? row.currency : "Unspecified";
    if (!buckets.has(currency)) buckets.set(currency, { receipts: 0n, refunds: 0n, outstanding: 0n });
    const bucket = buckets.get(currency);
    const amount = cents(row.amount);
    if (row.record_type === "Collection") bucket.receipts += amount;
    else if (row.record_type === "Refund") bucket.refunds -= amount;
    else bucket.outstanding += amount;
  }
  for (const [currency, value] of buckets) {
    totals[`Collected (${currency})`] = money(value.receipts);
    totals[`Refunded (${currency})`] = money(value.refunds);
    totals[`Net collections (${currency})`] = money(value.receipts - value.refunds);
    totals[`Outstanding (${currency})`] = money(value.outstanding);
  }
  return {
    rows,
    columns: {
      record_date: "Date", record_type: "Record Type", ...(canSeeMembers ? { member: "Member Name", member_code: "Member Code" } : {}),
      branch: "Branch", reference: "Reference", detail: "Method / Plan", currency: "Currency", amount: "Amount",
    },
    groupings: { record_type: "Record Type", branch: "Branch", currency: "Currency" },
    numericColumns: ["amount"],
    totals,
    note: "Only membership billing is included. Collections and cash refunds use the selected dates and transaction branch. Outstanding is the current issued-invoice balance after payments, posted refunds, and waivers, scoped by invoice branch. Outstanding is separate from net collections; currencies are never added together.",
  };
}

const reports = {
  "membership-overview": { permissions: [memberPermission], load: overview },
  "membership-renewals": { permissions: [memberPermission, "members.view"], load: renewals },
  "membership-finance": { permissions: financePermissions, load: finance },
};

module.exports = { reports };
