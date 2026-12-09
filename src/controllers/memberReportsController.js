"use strict";

const db = require("../config/db");
const { resolveScope } = require("./financialReportsController");

const REPORTS = new Set(["directory", "growth", "demographics", "retention"]);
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
  return report === "directory" || report === "growth" || report === "demographics";
}

function assignmentNames(value) {
  const names = typeof value === "string" ? JSON.parse(value) : value;
  return Array.isArray(names) ? [...new Set(names.filter(name => typeof name === "string" && name.trim()).map(name => name.trim()))].sort() : [];
}

function buildMemberReportQuery(report, scope, query, today, permissions = []) {
  if (!REPORTS.has(report)) badRequest("Unknown member report.");
  let period = null;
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
    select += `, NULLIF(TRIM(m.city), '') AS area, m.gender,
      CASE WHEN (m.date_of_birth_confirmed = 1 OR m.date_of_birth_source = 'nic_decoded')
        AND m.date_of_birth >= DATE_SUB(?, INTERVAL 121 YEAR) AND m.date_of_birth <= ?
        THEN TIMESTAMPDIFF(YEAR, m.date_of_birth, ?) ELSE NULL END AS age`;
    prefix = [today, today, today];
    if (permissions.includes("member_memberships.view")) {
      select += `, (SELECT JSON_ARRAYAGG(p.plan_name_snapshot)
        FROM member_membership_members mm
        JOIN member_memberships p ON p.organization_id = mm.organization_id AND p.id = mm.membership_id
        WHERE mm.organization_id = m.organization_id AND mm.member_id = m.id AND mm.status = 'active'
          AND p.start_date <= ? AND (p.status = 'paused' OR
            (p.status = 'active' AND (p.end_date IS NULL OR p.end_date > ?)))) AS plan_names`;
      prefix.push(today, today);
    }
    if (permissions.includes("member_programs.view")) {
      select += `, (SELECT JSON_ARRAYAGG(p.program_name_snapshot)
        FROM member_program_assignments p
        WHERE p.organization_id = m.organization_id AND p.member_id = m.id
          AND p.status IN ('active', 'paused') AND p.start_date <= ?) AS program_names`;
      prefix.push(today);
    }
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
    return { sql, args: [...args, period.from, period.to, scope.organizationId, today, today, ROW_LIMIT + 1], period };
  }

  return {
    sql: `SELECT ${select} ${fromMembers} WHERE ${where.join(" AND ")} ORDER BY ${order}${limit}`,
    args: [...prefix, ...args, ROW_LIMIT + 1],
    period,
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
      const request = buildMemberReportQuery(report, scope, req.query, today, permissions);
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
        ...(report === "demographics" ? { member_details_available: true } : {}),
        rows: rows.map((row) => {
          const result = { ...row };
          if (includesMemberContact(report) && !permissions.includes("members.directory_phone.view")) {
            const digits = String(row.contact || "").replace(/\D/g, "");
            const contact = digits.length > 4
              ? digits.slice(0, 2) + "*".repeat(digits.length - 4) + digits.slice(-2)
              : "*".repeat(digits.length);
            result.contact = contact || null;
          }
          if (report === "demographics") {
            const labels = [
              ...(permissions.includes("member_memberships.view") ? assignmentNames(row.plan_names).map(name => `Plan: ${name}`) : []),
              ...(permissions.includes("member_programs.view") ? assignmentNames(row.program_names).map(name => `Program: ${name}`) : []),
            ];
            delete result.plan_names;
            delete result.program_names;
            delete result.member_code;
            delete result.registration_branch;
            result.membership = labels.join(" | ") || null;
          }
          return result;
        }),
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
