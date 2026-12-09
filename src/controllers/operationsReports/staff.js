"use strict";

const { buildSource } = require("../financialReportsController");

const limit = 10000;
const sources = {
  admission: ["admission_fees.view", "admission_fees.reports.view"],
  membership: ["member_billing.payments.view"],
  program: ["member_program_billing.payments.view"],
};
const collectionPermissions = ["users.view", "member_billing.reports.view"];

function branches(ids) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw Object.assign(new Error("No authorized reporting branches."), { statusCode: 403 });
  }
  return ids.map(() => "?").join(", ");
}

async function read(queryDb, sql, args) {
  const [rows] = await queryDb(sql, [...args, limit + 1]);
  if (rows.length > limit) {
    throw Object.assign(new Error("This report exceeds 10,000 records. Narrow the reporting dates or choose a branch."), { statusCode: 422 });
  }
  return rows;
}

async function activity(ctx, queryDb) {
  // Audit access is narrower than the general all-authorized-branches selector.
  const ids = ctx.isSystemGymAdmin === true
    ? ctx.ids
    : ctx.ids.filter(id => id === ctx.activeBranchId);
  if (!ids.length) {
    throw Object.assign(new Error("Staff activity is available only for your active branch."), { statusCode: 403 });
  }
  const rows = await read(queryDb, `
    SELECT DATE_FORMAT(a.created_at, '%Y-%m-%d %H:%i:%s') AS event_at,
           COALESCE(u.full_name, IF(a.user_id IS NULL, 'System', 'Not recorded')) AS staff,
           b.name AS branch, a.action, a.entity_type
      FROM audit_logs a
      JOIN branches b ON b.organization_id = a.organization_id AND b.id = a.branch_id
 LEFT JOIN users u ON u.organization_id = a.organization_id AND u.id = a.user_id
     WHERE a.organization_id = ? AND a.branch_id IN (${branches(ids)})
       AND a.created_at >= ? AND a.created_at < DATE_ADD(?, INTERVAL 1 DAY)
     ORDER BY a.created_at DESC, a.id DESC LIMIT ?`, [ctx.organizationId, ...ids, ctx.from, ctx.to]);
  return {
    rows, columns: { event_at: "Date & Time", staff: "Staff", branch: "Branch", action: "Action", entity_type: "Record Type" },
    groupings: { action: "Actions", staff: "Audit Events by Staff", branch: "Audit Events by Branch" },
    note: "Shows recorded audit events in scope. Private notes, record identifiers and before/after values are not included.",
  };
}

async function registrations(ctx, queryDb) {
  const rows = await read(queryDb, `
    SELECT DATE_FORMAT(m.created_at, '%Y-%m-%d') AS registered_on,
           m.full_name AS member_name, m.member_code, b.name AS branch,
           COALESCE(u.full_name, 'Not recorded') AS staff
      FROM members m
      JOIN branches b ON b.organization_id = m.organization_id AND b.id = m.registration_branch_id
 LEFT JOIN users u ON u.organization_id = m.organization_id AND u.id = m.created_by_user_id
     WHERE m.organization_id = ? AND m.registration_branch_id IN (${branches(ctx.ids)})
       AND m.created_at >= ? AND m.created_at < DATE_ADD(?, INTERVAL 1 DAY)
     ORDER BY m.created_at DESC, m.id DESC LIMIT ?`, [ctx.organizationId, ...ctx.ids, ctx.from, ctx.to]);
  return {
    rows, columns: { registered_on: "Date", staff: "Registered By", member_name: "Member Name", member_code: "Member Code", branch: "Registration Branch" },
    groupings: { staff: "Registrations by Staff", branch: "Registrations by Branch", registered_on: "Registrations by Date" },
    note: "Credits the staff account that created the member, not the cashier or trainer.",
  };
}

function cents(value) {
  const amount = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!amount) throw new Error("Invalid collection amount.");
  return (BigInt(amount[2]) * 100n + BigInt((amount[3] ?? "").padEnd(2, "0"))) * (amount[1] ? -1n : 1n);
}

function decimal(value) {
  const sign = value < 0n ? "-" : "";
  const magnitude = value < 0n ? -value : value;
  return `${sign}${magnitude / 100n}.${(magnitude % 100n).toString().padStart(2, "0")}`;
}

async function collections(ctx, queryDb) {
  const permissionSet = new Set(ctx.permissions);
  const configs = Object.entries(sources)
    .filter(([, permissions]) => permissions.every(key => permissionSet.has(key)))
    .map(([source]) => buildSource(source, ctx, ctx, "performance", false, true));
  if (!configs.length) {
    throw Object.assign(new Error("You do not have permission to view staff collections."), { statusCode: 403 });
  }
  const rows = await read(queryDb, `
    SELECT LEFT(event_date, 10) AS payment_date, reference_number, staff_name AS staff, branch_name AS branch,
           category, detail AS method, currency_code AS currency, amount
      FROM (${configs.map(config => config.sql).join("\nUNION ALL\n")}) receipts
     ORDER BY event_date DESC, category, record_id DESC LIMIT ?`, configs.flatMap(config => config.params));
  const sums = new Map();
  for (const row of rows) {
    const key = /^[A-Z]{3}$/.test(row.currency) ? row.currency : "Unknown currency";
    sums.set(key, (sums.get(key) || 0n) + cents(row.amount));
  }
  const totals = Object.fromEntries([...sums].map(([currency, value]) => [`Gross collected (${currency})`, decimal(value)]));
  return {
    rows,
    columns: { payment_date: "Date", staff: "Received By", branch: "Branch", category: "Category",
      reference_number: "Receipt No.", method: "Method", currency: "Currency", amount: "Amount" },
    groupings: { staff: "Receipts by Staff", category: "Receipts by Category", branch: "Receipts by Branch" },
    totals, numericColumns: ["amount"],
    note: "Shows gross posted receipts for categories you can view. Refunds and voided receipts are excluded. Charts count receipts, not money; totals are kept separate by currency.",
  };
}

async function trainers(ctx, queryDb) {
  const rows = await read(queryDb, `
    SELECT t.full_name AS trainer, t.trainer_code, b.name AS branch,
           DATE_FORMAT(a.assigned_at, '%Y-%m-%d') AS assigned_on,
           t.status AS trainer_status, a.status AS assignment_status
      FROM trainer_branch_access a
      JOIN trainers t ON t.organization_id = a.organization_id AND t.id = a.trainer_id
      JOIN branches b ON b.organization_id = a.organization_id AND b.id = a.branch_id
     WHERE a.organization_id = ? AND a.branch_id IN (${branches(ctx.ids)})
     ORDER BY t.full_name, t.id, b.name, b.id LIMIT ?`, [ctx.organizationId, ...ctx.ids]);
  return {
    rows, columns: { trainer: "Trainer", trainer_code: "Trainer Code", branch: "Branch",
      assigned_on: "Assigned On", trainer_status: "Trainer Status", assignment_status: "Assignment Status" },
    groupings: { branch: "Trainer Assignments by Branch", assignment_status: "Assignment Status" },
    note: "Current records of trainer branch assignments; this report does not use the date range. Trainer-to-member and trainer-to-program activity and performance are not recorded.",
  };
}

const reports = {
  "staff-activity": { permissions: ["users.view", "audit_logs.view"], load: activity },
  "staff-registrations": { permissions: ["users.view", "members.view"], load: registrations },
  "staff-collections": {
    permissions: collectionPermissions,
    anyPermissions: Object.values(sources).flat(),
    canAccess: ctx => {
      const permissions = new Set(ctx.permissions);
      return Object.values(sources).some(keys => keys.every(key => permissions.has(key)));
    },
    load: collections,
  },
  "trainer-workload": { permissions: ["users.view", "trainers.view"], load: trainers },
};
module.exports = { reports };
