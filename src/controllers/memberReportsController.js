"use strict";

const db = require("../config/db");
const { resolveScope } = require("./financialReportsController");

const REPORTS = new Set(["directory", "growth", "demographics", "birthdays", "retention"]);
const ROW_LIMIT = 10000;
const sriLankaToday = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

function badRequest(message) {
  throw Object.assign(new Error(message), { statusCode: 400 });
}

function dateOnly(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    badRequest("Use valid report dates in YYYY-MM-DD format.");
  }
  const date = new Date(value + "T00:00:00Z");
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== value) {
    badRequest("Use valid report dates in YYYY-MM-DD format.");
  }
  return value;
}

function includesMemberContact(report) {
  return report === "directory" || report === "growth";
}

function buildMemberReportQuery(report, scope, query, today) {
  if (!REPORTS.has(report)) badRequest("Unknown member report.");
  let period = null;
  let month = null;
  const where = [
    "m.organization_id = ?",
    `m.registration_branch_id IN (${scope.ids.map(() => "?").join(", ")})`,
  ];
  const args = [scope.organizationId, ...scope.ids];
  const limit = " LIMIT ?";
  const basic = "m.id, m.member_code, m.full_name, b.name AS registration_branch";
  const fromMembers = `FROM members m
    JOIN branches b ON b.id = m.registration_branch_id
      AND b.organization_id = m.organization_id`;
  let select = basic;
  let prefix = [];
  let order = "m.full_name, m.id";

  if (report === "growth" || report === "retention") {
    const from = dateOnly(query.from === undefined ? today.slice(0, 4) + "-01-01" : query.from);
    const to = dateOnly(query.to === undefined ? today : query.to);
    if (from > to || to > today || Date.parse(to) - Date.parse(from) > 731 * 86400000) {
      badRequest("Select an ordered date range of up to two years ending today or earlier.");
    }
    period = { from, to };
  }

  if (includesMemberContact(report)) {
    select += ", COALESCE(NULLIF(TRIM(m.phone_primary), ''), m.phone_secondary) AS contact";
  }

  if (report === "directory") {
    select += ", m.status, m.email";
  } else if (report === "growth") {
    select += ", DATE_FORMAT(m.created_at, '%Y-%m-%d') AS registered_on";
    where.push("m.created_at >= ?", "m.created_at < DATE_ADD(?, INTERVAL 1 DAY)");
    args.push(period.from, period.to);
    order = "m.created_at DESC, m.id DESC";
  } else if (report === "demographics") {
    select = `m.id, m.gender,
      CASE WHEN m.date_of_birth_confirmed = 1 AND m.date_of_birth <= ?
        THEN TIMESTAMPDIFF(YEAR, m.date_of_birth, ?) ELSE NULL END AS age`;
    prefix = [today, today];
    order = "m.id";
  } else if (report === "birthdays") {
    month = query.month === undefined ? Number(today.slice(5, 7)) : Number(query.month);
    if (query.month !== undefined && (typeof query.month !== "string" || !/^(?:[1-9]|1[0-2])$/.test(query.month))) {
      badRequest("Select a birth month from 1 to 12.");
    }
    where.push("m.date_of_birth_confirmed = 1", "m.date_of_birth <= ?", "MONTH(m.date_of_birth) = ?");
    args.push(today, month);
    select += ", DATE_FORMAT(m.date_of_birth, '%m-%d') AS birthday";
    order = "DAY(m.date_of_birth), m.full_name, m.id";
  } else {
    // Count each member once at the latest qualifying expiry in the period.
    const sql = `WITH cohort AS (
      SELECT ${basic}, x.end_date AS expired_on,
        ROW_NUMBER() OVER (PARTITION BY m.id ORDER BY x.end_date DESC, x.id DESC) AS position
      ${fromMembers}
      JOIN member_membership_members cohort_member
        ON cohort_member.organization_id = m.organization_id AND cohort_member.member_id = m.id
      JOIN member_memberships x
        ON x.organization_id = cohort_member.organization_id AND x.id = cohort_member.membership_id
      WHERE ${where.join(" AND ")}
        AND x.status IN ('active', 'expired')
        AND x.end_date >= ? AND x.end_date <= ?
    )
    SELECT c.id, c.member_code, c.full_name, c.registration_branch,
      DATE_FORMAT(c.expired_on, '%Y-%m-%d') AS expired_on,
      CASE WHEN EXISTS (
        SELECT 1 FROM member_memberships n
        JOIN member_membership_members renewal_member
          ON renewal_member.organization_id = n.organization_id AND renewal_member.membership_id = n.id
        WHERE n.organization_id = ? AND renewal_member.member_id = c.id
          AND n.status IN ('active', 'expired', 'paused')
          AND n.start_date <= LEAST(?, DATE_ADD(c.expired_on, INTERVAL 30 DAY))
          AND (n.end_date IS NULL OR n.end_date > c.expired_on)
      ) THEN 'retained'
      WHEN DATE_ADD(c.expired_on, INTERVAL 30 DAY) > ? THEN 'follow_up'
      ELSE 'not_renewed' END AS outcome
    FROM cohort c WHERE c.position = 1
    ORDER BY c.expired_on DESC, c.full_name, c.id${limit}`;
    return { sql, args: [...args, period.from, period.to, scope.organizationId, today, today, ROW_LIMIT + 1], period, month };
  }

  return {
    sql: `SELECT ${select} ${fromMembers} WHERE ${where.join(" AND ")} ORDER BY ${order}${limit}`,
    args: [...prefix, ...args, ROW_LIMIT + 1],
    period,
    month,
  };
}

function createMemberReportHandler({ queryDb = (sql, args) => db.query(sql, args), now = sriLankaToday } = {}) {
  return async function getMemberReport(req, res) {
    try {
      const permissions = req.gymStaff?.permissions || [];
      if (!permissions.includes("members.view") ||
          (req.params.report === "retention" && !permissions.includes("member_memberships.view"))) {
        return res.status(403).json({ success: false, message: "You do not have permission for this member report." });
      }

      const scope = resolveScope(req);
      const today = now();
      const report = req.params.report;
      const request = buildMemberReportQuery(report, scope, req.query, today);
      const [rows] = await queryDb(request.sql, request.args);

      if (rows.length > ROW_LIMIT) {
        return res.status(422).json({
          success: false,
          message: "This report exceeds 10,000 rows. Select one branch or a shorter reporting period.",
        });
      }

      return res.json({
        success: true,
        report,
        as_of: today,
        branch_scope: { type: scope.type, branch_id: scope.branchId, ids: scope.ids },
        period: request.period,
        month: request.month,
        rows: includesMemberContact(report) && !permissions.includes("members.directory_phone.view") ? rows.map((row) => {
          const digits = String(row.contact || "").replace(/\D/g, "");
          const contact = digits.length > 4
            ? digits.slice(0, 2) + "*".repeat(digits.length - 4) + digits.slice(-2)
            : "*".repeat(digits.length);
          return { ...row, contact: contact || null };
        }) : rows,
      });
    } catch (error) {
      const status = error.statusCode || error.status;
      if ([400, 401, 403].includes(status)) {
        return res.status(status).json({ success: false, message: error.message });
      }
      console.error("MEMBER_REPORT_FAILED", error.code || error.name);
      return res.status(500).json({ success: false, message: "Unable to load the member report." });
    }
  };
}

module.exports = {
  getMemberReport: createMemberReportHandler(),
  createMemberReportHandler,
  buildMemberReportQuery,
};
