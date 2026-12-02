"use strict";

const db = require("../config/db");
const { writeAuditLog } = require("../services/gymAuditService");

class ReportError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const membershipPaymentPermissions = [
  "member_billing.payments.view"
];

const membershipNetPermissions = [
  ...membershipPaymentPermissions,
  "member_billing.refunds.view"
];

const programPaymentPermissions = [
  "member_program_billing.payments.view"
];

const combinedPermissions = [
  ...membershipNetPermissions,
  ...programPaymentPermissions
];

const definitions = new Map([
  ["daily", {
    sources: ["membership", "program", "refund"],
    group: "category",
    permissions: combinedPermissions
  }],
  ["monthly", {
    sources: ["membership", "program", "refund"],
    group: "LEFT(event_date, 10)",
    permissions: combinedPermissions
  }],
  ["annual", {
    sources: ["membership", "program", "refund"],
    group: "LEFT(event_date, 7)",
    permissions: combinedPermissions
  }],
  ["membership", {
    sources: ["membership", "refund"],
    group: "LEFT(event_date, 10)",
    permissions: membershipNetPermissions
  }],
  ["program", {
    sources: ["program"],
    group: "LEFT(event_date, 10)",
    permissions: programPaymentPermissions
  }],
  ["refunds", {
    sources: ["refund"],
    group: "detail",
    permissions: ["member_billing.refunds.view"]
  }],
  ["waivers", {
    sources: ["waiver"],
    group: "detail",
    permissions: ["member_billing.waivers.view"]
  }],
  ["staff", {
    sources: ["membership", "program"],
    group: "CONCAT(staff_name, ' (#', COALESCE(staff_id, 0), ')')",
    permissions: [
      ...membershipPaymentPermissions,
      ...programPaymentPermissions,
      "users.view"
    ]
  }],
  ["branch", {
    sources: ["membership", "program", "refund"],
    group: "CONCAT(branch_name, ' (#', branch_id, ')')",
    permissions: combinedPermissions
  }],
  ["outstanding", {
    sources: ["membership_due", "program_due"],
    group: "category",
    permissions: [
      "member_billing.invoices.view",
      "member_billing.dashboard.outstanding_collection.view",
      "member_program_billing.invoices.view",
      ...combinedPermissions,
      "member_billing.waivers.view"
    ],
    snapshot: true
  }]
]);

const positiveId = (value) => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const resolveScope = (req) => {
  const staff = req.gymStaff || {};
  const organizationId = positiveId(staff.organizationId);
  const activeBranchId = positiveId(staff.branchId);
  const userId = positiveId(staff.userId);

  if (!organizationId || !activeBranchId || !userId) {
    throw new ReportError(401, "Valid staff session required.");
  }

  const branches = new Map();

  for (const branch of staff.branches || []) {
    const id = positiveId(branch.id);
    if (id) branches.set(id, branch);
  }

  if (!branches.has(activeBranchId)) {
    throw new ReportError(403, "Active branch is not authorized.");
  }

  const supplied = req.query.branch_id;

  if (supplied !== undefined && typeof supplied !== "string") {
    throw new ReportError(400, "Invalid reporting branch.");
  }

  const requested = supplied || String(activeBranchId);

  const all = requested === "all";

  const branchId = all ? null : positiveId(requested);

  if (!all && (!branchId || !branches.has(branchId))) {
    throw new ReportError(403, "Reporting branch is not authorized.");
  }

  const selected = all
    ? [...branches.values()]
    : [branches.get(branchId)];

  return {
    organizationId,
    activeBranchId,
    userId,
    type: all ? "all" : "branch",
    branchId,
    branches: selected,
    ids: selected.map((b) => Number(b.id))
  };
};

const parseDate = (value) => {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value)
  ) {
    throw new ReportError(400, "Date must use YYYY-MM-DD.");
  }

  const date = new Date(`${value}T00:00:00.000Z`);

  if (
    Number.isNaN(date.getTime()) ||
    date.toISOString().slice(0, 10) !== value ||
    date.getUTCFullYear() < 2000 ||
    date.getUTCFullYear() > 2100
  ) {
    throw new ReportError(400, "Invalid reporting date.");
  }

  return date;
};

const parsePeriod = (req, snapshot, report) => {
  if (snapshot) return { from: null, to: null };

  const from = req.query.from;
  const to = req.query.to;

  const start = parseDate(from);
  const end = parseDate(to);

  const days = (end.getTime() - start.getTime()) / 86400000;

  if (days < 0 || days > 365) {
    throw new ReportError(400, "Select a period of up to 366 days.");
  }

  if (report === "daily" && days !== 0) {
    throw new ReportError(400, "Daily reports require one date.");
  }

  return { from, to };
};

const buildSource = (source, scope, period, report, canViewMembers, canViewStaff) => {
  const inSql = scope.ids.map(() => "?").join(", ");

  let table;
  let alias;
  let joins = "";
  let memberId;
  let date;
  let reference;
  let currency;
  let amount;
  let category;
  let kind;
  let detail;
  let staffId = "NULL";
  let condition;

  switch (source) {
    case "membership":
    case "program": {
      const program = source === "program";

      table = program
        ? "member_program_payments"
        : "member_membership_payments";

      alias = "p";
      memberId = "p.payer_member_id";
      date = "p.payment_date";
      reference = "p.payment_number";
      currency = "p.currency_code";
      amount = "p.amount";
      category = program ? "Fitness Programs" : "Membership";
      kind = "payment";
      detail = "p.payment_method";
      staffId = "p.received_by_user_id";
      condition = "p.status = 'posted'";
      break;
    }

    case "refund":
      table = "member_membership_refunds";
      alias = "r";

      joins = `
        INNER JOIN member_membership_payment_allocations a
          ON a.organization_id = r.organization_id
         AND a.id = r.payment_allocation_id
        INNER JOIN member_membership_payments p
          ON p.organization_id = a.organization_id
         AND p.id = a.payment_id
         AND p.status = 'posted'
      `;

      memberId = "p.payer_member_id";
      date = "r.refund_date";
      reference = "r.refund_number";
      currency = "r.currency_code";

      amount = report === "refunds"
        ? "r.refund_amount"
        : "-r.refund_amount";

      category = "Membership";
      kind = "refund";
      detail = report === "refunds"
        ? "r.refund_method"
        : "'Refund'";
      staffId = "r.created_by_user_id";
      condition = "r.status = 'posted'";
      break;

    case "waiver":
      table = "member_membership_invoice_waivers";
      alias = "w";

      joins = `
        INNER JOIN member_membership_invoices i
          ON i.organization_id = w.organization_id
         AND i.id = w.invoice_id
         AND i.status = 'issued'
      `;

      memberId = "i.primary_member_id";
      date = "w.waiver_date";
      reference = "w.waiver_number";
      currency = "w.currency_code";
      amount = "w.waiver_amount";
      category = "Membership";
      kind = "waiver";
      detail = "w.reason";
      staffId = "w.created_by_user_id";
      condition = "w.status = 'posted'";
      break;

    case "membership_due":
    case "program_due": {
      const program = source === "program_due";

      table = program
        ? "member_program_invoices"
        : "member_membership_invoices";

      alias = "i";

      memberId = program
        ? "i.member_id"
        : "i.primary_member_id";

      date = "i.invoice_date";
      reference = "i.invoice_number";
      currency = "i.currency_code";
      category = program ? "Fitness Programs" : "Membership";
      kind = "outstanding";

      detail = program
        ? "i.program_name_snapshot"
        : "i.plan_name_snapshot";

      condition = "i.status = 'issued'";

      if (program) {
        amount = `
          GREATEST(
            i.total_amount - COALESCE((
              SELECT SUM(pp.amount)
              FROM member_program_payments pp
              WHERE pp.organization_id = i.organization_id
                AND pp.invoice_id = i.id
                AND pp.status = 'posted'
            ), 0.00),
            0.00
          )
        `;
      } else {
        amount = `
          GREATEST(
            i.total_amount
            - GREATEST(
                COALESCE((
                  SELECT SUM(a.allocated_amount)
                  FROM member_membership_payment_allocations a
                  INNER JOIN member_membership_payments p
                    ON p.organization_id = a.organization_id
                   AND p.id = a.payment_id
                   AND p.status = 'posted'
                  WHERE a.organization_id = i.organization_id
                    AND a.invoice_id = i.id
                ), 0.00)
                - COALESCE((
                  SELECT SUM(r.refund_amount)
                  FROM member_membership_refunds r
                  INNER JOIN member_membership_payment_allocations a
                    ON a.organization_id = r.organization_id
                   AND a.id = r.payment_allocation_id
                  INNER JOIN member_membership_payments p
                    ON p.organization_id = a.organization_id
                   AND p.id = a.payment_id
                   AND p.status = 'posted'
                  WHERE r.organization_id = i.organization_id
                    AND a.invoice_id = i.id
                    AND r.status = 'posted'
                ), 0.00),
                0.00
              )
            - COALESCE((
                SELECT SUM(w.waiver_amount)
                FROM member_membership_invoice_waivers w
                WHERE w.organization_id = i.organization_id
                  AND w.invoice_id = i.id
                  AND w.status = 'posted'
              ), 0.00),
            0.00
          )
        `;
      }

      break;
    }

    default:
      throw new Error("Unsupported internal report source.");
  }

  const memberColumns = canViewMembers
    ? `m.member_code,
       m.full_name AS member_name,
       COALESCE(
         NULLIF(TRIM(m.phone_primary), ''),
         NULLIF(TRIM(m.phone_secondary), '')
       ) AS member_contact`
    : `NULL AS member_code,
       NULL AS member_name,
       NULL AS member_contact`;

  const staffColumns = canViewStaff
    ? `${staffId} AS staff_id,
       COALESCE(u.full_name, 'Not recorded') AS staff_name`
    : "NULL AS staff_id, NULL AS staff_name";

  const query = `
    SELECT
      ${alias}.id AS record_id,
      '${kind}' AS event_type,
      '${category}' AS category,
      ${alias}.branch_id,
      b.name AS branch_name,
      DATE_FORMAT(${date}, '%Y-%m-%d %H:%i:%s') AS event_date,
      ${reference} AS reference_number,
      ${currency} AS currency_code,
      ${amount} AS amount,
      COALESCE(${detail}, 'Not recorded') AS detail,
      ${memberColumns},
      ${staffColumns}
    FROM ${table} ${alias}
    ${joins}
    INNER JOIN branches b
      ON b.organization_id = ${alias}.organization_id
     AND b.id = ${alias}.branch_id
    ${canViewMembers ? `
      LEFT JOIN members m
        ON m.organization_id = ${alias}.organization_id
       AND m.id = ${memberId}
    ` : ""}
    ${canViewStaff ? `
      LEFT JOIN users u
        ON u.organization_id = ${alias}.organization_id
       AND u.id = ${staffId}
    ` : ""}
    WHERE ${alias}.organization_id = ?
      AND ${alias}.branch_id IN (${inSql})
      AND ${condition}
      ${period.from ? `
        AND ${date} >= ?
        AND ${date} < DATE_ADD(?, INTERVAL 1 DAY)
      ` : ""}
  `;

  return {
    sql: query,
    params: [
      scope.organizationId,
      ...scope.ids,
      ...(period.from ? [period.from, period.to] : [])
    ]
  };
};

const getFinancialReport = async (req, res) => {
  let connection;
  let started = false;

  try {
    const report = req.params.report;
    const config = definitions.get(report);

    if (!config) {
      throw new ReportError(404, "Report not found.");
    }

    const permissions = new Set(
      Array.isArray(req.gymStaff?.permissions)
        ? req.gymStaff.permissions
        : []
    );

    const required = [
      "member_billing.reports.view",
      ...config.permissions
    ];

    const missing = required.filter((key) => !permissions.has(key));

    if (missing.length) {
      throw new ReportError(
        403,
        `Report permissions required: ${missing.join(", ")}`
      );
    }

    const scope = resolveScope(req);
    const period = parsePeriod(req, config.snapshot, report);

    const page = req.query.page === undefined
      ? 1 : positiveId(req.query.page);

    const pageSize = 50;

    if (!page || page > 100000) {
      throw new ReportError(400, "Invalid report page.");
    }

    const canViewMembers = permissions.has("members.view");
    const canViewStaff = permissions.has("users.view");

    const sources = config.sources.map((source) =>
      buildSource(
        source, scope, period, report,
        canViewMembers, canViewStaff
      )
    );

    const union = sources.map((s) => s.sql).join("\nUNION ALL\n");
    const params = sources.flatMap((s) => s.params);

    const dataset = `
      SELECT *
      FROM (${union}) raw_events
      ${config.snapshot ? "WHERE amount > 0" : ""}
    `;

    connection = await db.getConnection();
    await connection.beginTransaction();
    started = true;

    const [summaries] = await connection.query(
      `SELECT
         currency_code,
         COUNT(*) AS record_count,
         SUM(CASE WHEN event_type = 'payment'
             THEN amount ELSE 0 END) AS gross_received,
         SUM(CASE WHEN event_type = 'refund'
             THEN ABS(amount) ELSE 0 END) AS refunds,
         SUM(amount) AS total_amount
       FROM (${dataset}) events
       GROUP BY currency_code
       ORDER BY currency_code`,
      params
    );

    const [chartRows] = await connection.query(
      `SELECT
         currency_code,
         ${config.group} AS label,
         SUM(amount) AS amount
       FROM (${dataset}) events
       GROUP BY currency_code, ${config.group}
       ORDER BY currency_code, label`,
      params
    );

    const [rows] = await connection.query(
      `SELECT *
       FROM (${dataset}) events
       ORDER BY event_date DESC, event_type, category, record_id DESC
       LIMIT ? OFFSET ?`,
      [...params, pageSize, (page - 1) * pageSize]
    );

    const totalRecords = summaries.reduce(
      (sum, row) => sum + Number(row.record_count),
      0
    );

    await writeAuditLog(connection, req, {
      organizationId: scope.organizationId,
      branchId: scope.activeBranchId,
      userId: scope.userId
    }, {
      action: "FINANCIAL_REPORT_VIEWED",
      entityType: "financial_report",
      entityId: null,
      description: `Viewed financial report: ${report}`,
      metadata: {
        report,
        report_scope: scope.type,
        branch_ids: scope.ids,
        from: period.from,
        to: period.to,
        page
      }
    });

    await connection.commit();
    started = false;

    return res.json({
      success: true,
      report,
      branch_scope: {
        type: scope.type,
        branch_id: scope.branchId,
        branches: scope.branches
      },
      period,
      member_details_visible: canViewMembers,
      staff_details_visible: canViewStaff,
      summary: summaries.map((row) => ({
        currency_code: row.currency_code,
        record_count: Number(row.record_count),
        gross_received: String(row.gross_received),
        refunds: String(row.refunds),
        total_amount: String(row.total_amount)
      })),
      chart: chartRows.map((row) => ({
        currency_code: row.currency_code,
        label: row.label,
        amount: String(row.amount)
      })),
      rows: rows.map((row) => ({
        ...row,
        record_id: Number(row.record_id),
        amount: String(row.amount)
      })),
      pagination: {
        page,
        page_size: pageSize,
        total: totalRecords,
        total_pages: Math.ceil(totalRecords / pageSize)
      }
    });
  } catch (error) {
    if (connection && started) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error("Financial report rollback failed:", rollbackError.message);
      }
    }

    if (error instanceof ReportError) {
      return res.status(error.status).json({
        success: false,
        message: error.message
      });
    }

    console.error("FINANCIAL_REPORT_FAILED:", error.code, error.message);

    return res.status(500).json({
      success: false,
      message: "Unable to load financial report."
    });
  } finally {
    if (connection) connection.release();
  }
};

module.exports = { getFinancialReport };