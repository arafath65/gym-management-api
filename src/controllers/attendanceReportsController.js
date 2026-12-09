"use strict";

const db = require("../config/db");
const { resolveScope } = require("./financialReportsController");

const LIMIT = 10000;
const KINDS = new Set(["visits", "members", "checkout"]);
const dayMs = 86400000;

function badRequest(message) {
  throw Object.assign(new Error(message), { statusCode: 400 });
}

function dateValue(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    badRequest("Choose valid attendance dates.");
  }
  const time = Date.parse(value + "T00:00:00Z");
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) {
    badRequest("Choose valid attendance dates.");
  }
  return time;
}

function buildAttendanceReportQueries(report, scope, query, today) {
  if (!KINDS.has(report)) badRequest("Unknown attendance report.");
  const preset = query.preset ?? "today";
  if (!["today", "month", "last30", "custom"].includes(preset)) badRequest("Unknown attendance period.");
  if (preset === "custom" && (!query.from || !query.to)) badRequest("Choose a start and end date.");
  const from = query.from ?? (preset === "month" ? today.slice(0, 7) + "-01" :
    preset === "last30" ? new Date(dateValue(today) - 29 * dayMs).toISOString().slice(0, 10) : today);
  const to = query.to ?? today;
  const days = (dateValue(to) - dateValue(from)) / dayMs;
  if (days < 0 || days >= 366 || to > today) {
    badRequest("Choose an ordered date range of up to 366 days ending today or earlier.");
  }
  const branches = scope.ids.map(() => "?").join(", ");
  const visits = {
    sql: `SELECT a.id, a.member_id, m.full_name, m.member_code, b.name AS branch,
        DATE_FORMAT(a.attendance_date, '%Y-%m-%d') AS visit_date,
        DATE_FORMAT(a.checked_in_at, '%H:%i') AS check_in,
        DATE_FORMAT(a.checked_out_at, '%H:%i') AS check_out,
        CASE
          WHEN a.attendance_status = 'checked_out' AND a.checked_out_at IS NOT NULL THEN 'checked_out'
          WHEN a.attendance_status = 'legacy_untracked' THEN 'legacy_untracked'
          WHEN a.attendance_status = 'open' AND a.attendance_date = ? THEN 'inside'
          ELSE 'missing_checkout'
        END AS status,
        CASE WHEN a.attendance_status = 'checked_out' AND a.checked_out_at >= a.checked_in_at
          THEN TIMESTAMPDIFF(SECOND, a.checked_in_at, a.checked_out_at) END AS duration_seconds,
        CASE WHEN m.registration_branch_id IS NULL THEN NULL
          WHEN m.registration_branch_id <> a.branch_id THEN 1 ELSE 0 END AS cross_branch
      FROM member_attendance a
      JOIN members m ON m.id = a.member_id AND m.organization_id = a.organization_id
      JOIN branches b ON b.id = a.branch_id AND b.organization_id = a.organization_id
      WHERE a.organization_id = ? AND a.branch_id IN (${branches})
        AND a.attendance_date >= ? AND a.attendance_date <= ?
      ORDER BY a.attendance_date DESC, a.checked_in_at DESC, a.id DESC LIMIT ?`,
    params: [today, scope.organizationId, ...scope.ids, from, to, LIMIT + 1],
  };
  // Non-attendance is measured only for active profiles registered in scope
  // by the period end. Visits themselves are scoped by check-in branch.
  const roster = report === "members" ? {
    sql: `SELECT m.id AS member_id, m.full_name, m.member_code, b.name AS branch
      FROM members m
      JOIN branches b ON b.id = m.registration_branch_id AND b.organization_id = m.organization_id
      WHERE m.organization_id = ? AND m.registration_branch_id IN (${branches})
        AND m.status = 'active' AND m.created_at < DATE_ADD(?, INTERVAL 1 DAY)
      ORDER BY m.full_name, m.id LIMIT ?`,
    params: [scope.organizationId, ...scope.ids, to, LIMIT + 1],
  } : null;
  return { from, to, visits, roster };
}

function createAttendanceReportHandler({ queryDb = (sql, params) => db.query(sql, params) } = {}) {
  return async function getAttendanceReport(req, res) {
    try {
      const report = req.params.report;
      const permissions = req.gymStaff?.permissions || [];
      if (!permissions.includes("attendance.view") ||
          (report === "members" && !permissions.includes("members.view"))) {
        return res.status(403).json({ success: false, message: "You do not have permission for this attendance report." });
      }
      if (!KINDS.has(report)) badRequest("Unknown attendance report.");
      const scope = resolveScope(req);
      const [[todayRow]] = await queryDb("SELECT DATE_FORMAT(CURRENT_DATE(), '%Y-%m-%d') AS today", []);
      const today = todayRow.today;
      const query = buildAttendanceReportQueries(report, scope, req.query, today);
      const [[visits], [members]] = await Promise.all([
        queryDb(query.visits.sql, query.visits.params),
        query.roster ? queryDb(query.roster.sql, query.roster.params) : Promise.resolve([[]]),
      ]);
      if (visits.length > LIMIT || members.length > LIMIT) {
        return res.status(422).json({ success: false, message: "The report is too large. Choose a shorter date range or a single branch." });
      }
      return res.json({
        success: true, report, as_of: today, period: { from: query.from, to: query.to },
        branch_scope: { type: scope.type, branch_id: scope.branchId, ids: scope.ids },
        visits, members,
      });
    } catch (error) {
      const status = error.statusCode || error.status;
      if ([400, 401, 403].includes(status)) {
        return res.status(status).json({ success: false, message: error.message });
      }
      console.error("ATTENDANCE_REPORT_FAILED", error.code || error.name);
      return res.status(500).json({ success: false, message: "Unable to load the attendance report." });
    }
  };
}

module.exports = { buildAttendanceReportQueries, createAttendanceReportHandler, getAttendanceReport: createAttendanceReportHandler() };
