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

const admissionReportPermissions = [
  "admission_fees.view",
  "admission_fees.reports.view"
];

const definitions = new Map([
  ["admission", {
    sources: ["admission", "admission_refund"],
    group: "LEFT(event_date, 10)",
    permissions: admissionReportPermissions
  }],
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
  ["category", {
    sources: ["membership", "program", "refund"],
    group: "category",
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

const revenueGroups = new Map([
  ["date", "LEFT(event_date, 10)"],
  ["month", "LEFT(event_date, 7)"],
  ["category", "category"]
]);

const getRevenueConfig = (query = {}) => {
  const allowedFilters = new Set([
    "category",
    "group_by",
    "branch_id",
    "from",
    "to",
    "page",
    "export_all"
  ]);

  for (const key of Object.keys(query)) {
    if (!allowedFilters.has(key)) {
      throw new ReportError(
        400,
        `Unsupported revenue report filter: ${key}`
      );
    }
  }

  const category = query.category === undefined
    ? "all"
    : query.category;

  const groupBy = query.group_by === undefined
    ? "date"
    : query.group_by;

  const allowedCategories = [
    "all",
    "admission",
    "membership",
    "program"
  ];

  if (
    typeof category !== "string" ||
    !allowedCategories.includes(category)
  ) {
    throw new ReportError(
      400,
      "Invalid revenue billing category."
    );
  }

  if (
    typeof groupBy !== "string" ||
    !revenueGroups.has(groupBy)
  ) {
    throw new ReportError(
      400,
      "Invalid revenue analysis grouping."
    );
  }

  const categories = category === "all"
    ? ["admission", "membership", "program"]
    : [category];

  const categoryConfigs = categories.map(
    name => definitions.get(name)
  );

  const sources = [
    ...new Set(
      categoryConfigs.flatMap(
        config => config.sources
      )
    )
  ];

  const permissions = [
    ...new Set(
      categoryConfigs.flatMap(
        config => config.permissions
      )
    )
  ];

  return {
    sources,
    permissions,
    group: revenueGroups.get(groupBy),
    snapshot: false,

    filters: {
      category,
      group_by: groupBy
    },

    coverage: categories
  };
};

const getDuesConfig = (query = {}) => {
  const allowedFilters = new Set([
    "category",
    "branch_id",
    "page",
    "export_all"
  ]);

  for (const key of Object.keys(query)) {
    if (!allowedFilters.has(key)) {
      throw new ReportError(
        400,
        `Unsupported outstanding report filter: ${key}`
      );
    }
  }

  const category = query.category === undefined
    ? "all"
    : query.category;

  const available = new Map([
    ["admission", {
      sources: ["admission_due"],
      permissions: [
        ...admissionReportPermissions
      ]
    }],

    ["membership", {
      sources: ["membership_due"],
      permissions: [
        "member_billing.invoices.view",
        ...membershipNetPermissions,
        "member_billing.waivers.view"
      ]
    }],

    ["program", {
      sources: ["program_due"],
      permissions: [
        "member_program_billing.invoices.view",
        ...programPaymentPermissions
      ]
    }]
  ]);

  if (
    typeof category !== "string" ||
    (category !== "all" && !available.has(category))
  ) {
    throw new ReportError(
      400,
      "Invalid outstanding billing category."
    );
  }

  const coverage = category === "all"
    ? ["admission", "membership", "program"]
    : [category];

  const configs = coverage.map(
    name => available.get(name)
  );

  return {
    sources: configs.flatMap(
      config => config.sources
    ),

    permissions: [
      ...new Set([
        "member_billing.dashboard.outstanding_collection.view",

        ...configs.flatMap(
          config => config.permissions
        )
      ])
    ],

    group: "category",

    snapshot: true,

    filters: {
      category
    },

    coverage
  };
};

const getAdjustmentConfig = (query = {}) => {
  const allowedFilters = new Set([
    "category",
    "adjustment_type",
    "branch_id",
    "from",
    "to",
    "page",
    "export_all"
  ]);

  for (const key of Object.keys(query)) {
    if (!allowedFilters.has(key)) {
      throw new ReportError(
        400,
        `Unsupported adjustment report filter: ${key}`
      );
    }
  }

  const category = query.category === undefined
    ? "all"
    : query.category;

  const adjustmentType =
    query.adjustment_type === undefined
      ? "all"
      : query.adjustment_type;

  if (
    typeof category !== "string" ||
    ![
      "all",
      "admission",
      "membership"
    ].includes(category)
  ) {
    throw new ReportError(
      400,
      "Invalid adjustment billing category."
    );
  }

  if (
    typeof adjustmentType !== "string" ||
    ![
      "all",
      "refund",
      "waiver"
    ].includes(adjustmentType)
  ) {
    throw new ReportError(
      400,
      "Invalid adjustment type."
    );
  }

  const coverage = category === "all"
    ? ["admission", "membership"]
    : [category];

  const adjustmentTypes = adjustmentType === "all"
    ? ["refund", "waiver"]
    : [adjustmentType];

  const sources = [];
  const permissions = new Set();

  for (const name of coverage) {
    for (const type of adjustmentTypes) {
      if (name === "admission") {
        sources.push(
          type === "refund"
            ? "admission_refund"
            : "admission_waiver"
        );

        for (const permission of admissionReportPermissions) {
          permissions.add(permission);
        }
      }

      if (name === "membership") {
        sources.push(type);

        permissions.add(
          type === "refund"
            ? "member_billing.refunds.view"
            : "member_billing.waivers.view"
        );
      }
    }
  }

  return {
    sources,

    permissions: [...permissions],

    group: `CONCAT(
      category,
      ' - ',
      CASE
        WHEN event_type = 'refund'
        THEN 'Refunds'
        ELSE 'Waivers'
      END
    )`,

    snapshot: false,

    filters: {
      category,
      adjustment_type: adjustmentType
    },

    coverage,

    adjustmentTypes
  };
};

const getPerformanceConfig = (query = {}) => {
  const allowedFilters = new Set([
    "category",
    "group_by",
    "staff_id",
    "branch_id",
    "from",
    "to",
    "page",
    "export_all"
  ]);

  for (const key of Object.keys(query)) {
    if (!allowedFilters.has(key)) {
      throw new ReportError(
        400,
        `Unsupported performance report filter: ${key}`
      );
    }
  }

  const category = query.category === undefined
    ? "all"
    : query.category;

  const groupBy = query.group_by === undefined
    ? "staff"
    : query.group_by;

  if (
    typeof category !== "string" ||
    ![
      "all",
      "admission",
      "membership",
      "program"
    ].includes(category)
  ) {
    throw new ReportError(
      400,
      "Invalid performance billing category."
    );
  }

  if (
    typeof groupBy !== "string" ||
    !["staff", "branch"].includes(groupBy)
  ) {
    throw new ReportError(
      400,
      "Invalid performance grouping."
    );
  }

  let staffId = null;

  if (query.staff_id !== undefined) {
    if (
      groupBy !== "staff" ||
      typeof query.staff_id !== "string" ||
      !/^[1-9]\d*$/.test(query.staff_id) ||
      !positiveId(query.staff_id)
    ) {
      throw new ReportError(
        400,
        "Invalid performance staff filter."
      );
    }

    staffId = Number(query.staff_id);
  }

  const coverage = category === "all"
    ? ["admission", "membership", "program"]
    : [category];

  const sources = [];
  const permissions = new Set();

  for (const name of coverage) {
    if (groupBy === "branch") {
      const definition = definitions.get(name);

      sources.push(...definition.sources);

      for (const permission of definition.permissions) {
        permissions.add(permission);
      }

      continue;
    }

    // Staff performance measures gross receipts.
    // Refunds are deliberately excluded.

    if (name === "admission") {
      sources.push("admission");

      for (const permission of admissionReportPermissions) {
        permissions.add(permission);
      }
    }

    if (name === "membership") {
      sources.push("membership");

      for (const permission of membershipPaymentPermissions) {
        permissions.add(permission);
      }
    }

    if (name === "program") {
      sources.push("program");

      for (const permission of programPaymentPermissions) {
        permissions.add(permission);
      }
    }
  }

  if (groupBy === "staff") {
    permissions.add("users.view");
  }

  const group = groupBy === "staff"
    ? "CONCAT(staff_name, ' (#', COALESCE(staff_id, 0), ')')"
    : "CONCAT(branch_name, ' (#', branch_id, ')')";

  return {
    sources: [...new Set(sources)],

    permissions: [...permissions],

    group,

    snapshot: false,

    staffId,

    filters: {
      category,
      group_by: groupBy,
      staff_id: staffId
    },

    coverage,

    basis: groupBy === "staff"
      ? "gross_receipts"
      : "net_collections"
  };
};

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

const admissionGrossPaidSql = `
  COALESCE((
    SELECT SUM(p.amount)

    FROM member_admission_payments p

    WHERE p.organization_id = i.organization_id
      AND p.invoice_id = i.id
      AND p.status = 'posted'
  ), 0.00)
`;

const admissionRefundedSql = `
  COALESCE((
    SELECT SUM(r.refund_amount)

    FROM member_admission_refunds r

    INNER JOIN member_admission_payments p
      ON p.organization_id = r.organization_id
     AND p.id = r.payment_id
     AND p.status = 'posted'

    WHERE p.organization_id = i.organization_id
      AND p.invoice_id = i.id
      AND r.status = 'posted'
  ), 0.00)
`;

const admissionWaivedSql = `
  COALESCE((
    SELECT SUM(w.waiver_amount)

    FROM member_admission_invoice_waivers w

    WHERE w.organization_id = i.organization_id
      AND w.invoice_id = i.id
      AND w.status = 'posted'
  ), 0.00)
`;

const admissionOutstandingSql = `
  (
    i.total_amount
    - ${admissionGrossPaidSql}
    + ${admissionRefundedSql}
    - ${admissionWaivedSql}
  )
`;

// Do not hide inconsistent admission ledger balances
// by simply clamping negative amounts to zero.

const validateAdmissionDueLedger = async (
  connection,
  scope
) => {
  if (
    !positiveId(scope.organizationId) ||
    !Array.isArray(scope.ids) ||
    scope.ids.length === 0 ||
    scope.ids.some(id => !positiveId(id)) ||
    new Set(scope.ids.map(Number)).size !== scope.ids.length
  ) {
    throw new Error(
      "Invalid admission outstanding scope."
    );
  }

  const placeholders = scope.ids
    .map(() => "?")
    .join(", ");

  const [rows] = await connection.query(
    `SELECT COUNT(*) AS invalid_count

     FROM member_admission_invoices i

     WHERE i.organization_id = ?
       AND i.branch_id IN (${placeholders})
       AND i.status = 'issued'

       AND (
         i.total_amount <= 0

         OR ${admissionGrossPaidSql}
            < ${admissionRefundedSql}

         OR ${admissionOutstandingSql} < 0

         OR ${admissionGrossPaidSql} < 0

         OR ${admissionRefundedSql} < 0

         OR ${admissionWaivedSql} < 0
       )`,
    [
      scope.organizationId,
      ...scope.ids
    ]
  );

  const invalidCount = Number(
    rows[0]?.invalid_count
  );

  if (
    !Number.isSafeInteger(invalidCount) ||
    invalidCount !== 0
  ) {
    throw new Error(
      "Admission outstanding ledger could not be reconciled."
    );
  }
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

    case "admission":
      table = "member_admission_payments";
      alias = "p";

      memberId = "p.payer_member_id";

      date = "p.payment_date";
      reference = "p.payment_number";
      currency = "p.currency_code";

      amount = "p.amount";

      category = "Admission Fees";
      kind = "payment";

      detail = "p.payment_method";
      staffId = "p.received_by_user_id";

      condition = "p.status = 'posted'";

      break;

    case "admission_refund":
      table = "member_admission_refunds";
      alias = "r";

      joins = `
        INNER JOIN member_admission_payments p
          ON p.organization_id = r.organization_id
         AND p.id = r.payment_id
         AND p.status = 'posted'
      `;

      memberId = "p.payer_member_id";

      date = "r.refund_date";
      reference = "r.refund_number";
      currency = "r.currency_code";

      amount = ["refunds", "adjustments"].includes(report)
        ? "r.refund_amount"
        : "-r.refund_amount";

      category = "Admission Fees";
      kind = "refund";

      detail = ["refunds", "adjustments"].includes(report)
        ? "r.refund_method"
        : "CONCAT('Refund - ', r.refund_method)";

      staffId = "r.created_by_user_id";

      condition = "r.status = 'posted'";

      break;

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

      amount = ["refunds", "adjustments"].includes(report)
        ? "r.refund_amount"
        : "-r.refund_amount";

      category = "Membership";
      kind = "refund";
      detail = ["refunds", "adjustments"].includes(report)
        ? "r.refund_method"
        : "'Refund'";
      staffId = "r.created_by_user_id";
      condition = "r.status = 'posted'";
      break;

    case "admission_waiver":
      table = "member_admission_invoice_waivers";
      alias = "w";

      joins = `
        INNER JOIN member_admission_invoices i
          ON i.organization_id = w.organization_id
         AND i.id = w.invoice_id
         AND i.status = 'issued'
      `;

      memberId = "i.member_id";
      date = "w.waiver_date";
      reference = "w.waiver_number";
      currency = "w.currency_code";
      amount = "w.waiver_amount";
      category = "Admission Fees";
      kind = "waiver";
      detail = "w.reason";
      staffId = "w.created_by_user_id";
      condition = "w.status = 'posted'";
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

    case "admission_due":
      table = "member_admission_invoices";
      alias = "i";

      memberId = "i.member_id";
      date = "i.invoice_date";

      reference = "i.invoice_number";
      currency = "i.currency_code";

      amount = admissionOutstandingSql;

      category = "Admission Fees";
      kind = "outstanding";

      detail = "'Admission Fee'";

      condition = "i.status = 'issued'";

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

const reportMoneyToCents = (value) => {
  const text = String(value ?? "").trim();
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);

  if (!match) {
    throw new Error("Invalid payment method amount.");
  }

  return BigInt(match[1]) * 100n +
    BigInt((match[2] || "").padEnd(2, "0"));
};

const reportCentsToMoney = (value) =>
  `${value / 100n}.${String(value % 100n).padStart(2, "0")}`;

const reportPaymentLabels = new Map([
  ["cash", "Cash"],
  ["card", "Card"],
  ["bank_transfer", "Bank Transfer"],
  ["cheque", "Cheque"],
  ["mobile_wallet", "Mobile Wallet"],
  ["online", "Online"],
  ["other", "Other"]
]);

const buildPaymentMethodBreakdown = async (
  connection,
  scope,
  period,
  summaries,
  report = "collection",
  selectedSources = null
) => {
  if (!scope.ids.length || !period.from || !period.to) {
    throw new Error("Invalid payment reporting scope.");
  }

  const admissionPaymentTables = {
    parent: "member_admission_payments",
    methods: "member_admission_payment_methods",
    requireDetails: true
  };

  const availableTables = new Map([
    ["admission", admissionPaymentTables],

    ["membership", {
      parent: "member_membership_payments",
      methods: "member_membership_payment_methods",
      requireDetails: false
    }],

    ["program", {
      parent: "member_program_payments",
      methods: "member_program_payment_methods",
      requireDetails: false
    }]
  ]);

  let paymentCategories;

  if (report === "revenue") {
    if (
      !Array.isArray(selectedSources) ||
      selectedSources.some(
        source => ![
          "admission",
          "admission_refund",
          "membership",
          "program",
          "refund"
        ].includes(source)
      )
    ) {
      throw new Error(
        "Invalid revenue payment method scope."
      );
    }

    paymentCategories = [
      ...new Set(
        selectedSources.filter(
          source => availableTables.has(source)
        )
      )
    ];

    if (!paymentCategories.length) {
      throw new Error(
        "Revenue payment categories are required."
      );
    }

  } else if (report === "admission") {
    paymentCategories = ["admission"];

  } else {
    // Maintain compatibility with the original
    // daily, monthly and annual report endpoints.
    paymentCategories = [
      "membership",
      "program"
    ];
  }

  const paymentTables = paymentCategories.map(
    category => availableTables.get(category)
  );

  const placeholders = scope.ids.map(() => "?").join(", ");

  const params = [
    scope.organizationId,
    ...scope.ids,
    period.from,
    period.to
  ];

  const grouped = new Map();
  const currencyTotals = new Map();

  for (const tables of paymentTables) {
    const fromSql = `
      FROM ${tables.parent} p

      LEFT JOIN ${tables.methods} d
        ON d.organization_id = p.organization_id
       AND d.payment_id = p.id

      WHERE p.organization_id = ?
        AND p.branch_id IN (${placeholders})
        AND p.status = 'posted'
        AND p.payment_date >= ?
        AND p.payment_date < DATE_ADD(?, INTERVAL 1 DAY)
    `;

    // Use method entries when available.
    // Fall back to the original legacy receipt method
    // only when no detail entries exist.

    const amountSql = `
      CASE
        WHEN d.payment_id IS NULL THEN p.amount
        ELSE d.amount
      END
    `;

    const methodSql = `
      CASE
        WHEN d.payment_id IS NULL THEN
          CONVERT(p.payment_method USING utf8mb4)
            COLLATE utf8mb4_0900_ai_ci
        ELSE
          CONVERT(d.payment_method USING utf8mb4)
            COLLATE utf8mb4_0900_ai_ci
      END
    `;

    // Validate every individual receipt before aggregation.

    const [validation] = await connection.query(
      `SELECT COUNT(*) AS invalid_count
       FROM (
         SELECT p.id
         ${fromSql}

         GROUP BY p.id, p.amount

         HAVING
           ${tables.requireDetails
             ? "COUNT(d.payment_id) = 0 OR"
             : ""}
           p.amount IS NULL
           OR p.amount <= 0
           OR COALESCE(SUM(${amountSql}), 0) <> p.amount
           OR SUM(
             CASE
               WHEN d.payment_id IS NOT NULL
                AND (d.amount IS NULL OR d.amount <= 0)
               THEN 1
               ELSE 0
             END
           ) > 0
       ) invalid_receipts`,
      params
    );

    if (Number(validation[0]?.invalid_count ?? 0) > 0) {
      throw new Error(
        "One or more payment method totals do not reconcile."
      );
    }

    // Aggregate complete matching receipts in SQL.
    // No per-receipt queries and no pagination limit.

    const [rows] = await connection.query(
      `SELECT
         currency_code,
         method_code,
         SUM(method_amount) AS gross_amount
       FROM (
         SELECT
           p.currency_code,
           ${methodSql} AS method_code,
           ${amountSql} AS method_amount

         ${fromSql}
       ) method_entries

       GROUP BY currency_code, method_code

       ORDER BY currency_code, method_code`,
      params
    );

    for (const row of rows) {
      const currency = String(row.currency_code || "")
        .trim()
        .toUpperCase();

      const method = String(row.method_code || "")
        .trim()
        .toLowerCase();

      if (!/^[A-Z]{3}$/.test(currency)) {
        throw new Error("Invalid report currency.");
      }

      if (!reportPaymentLabels.has(method)) {
        throw new Error(
          "Unrecognized or incomplete payment method."
        );
      }

      const amount = reportMoneyToCents(
        row.gross_amount
      );

      const key = JSON.stringify([
        currency,
        method
      ]);

      const item = grouped.get(key) || {
        currency_code: currency,
        method,
        label: reportPaymentLabels.get(method),
        cents: 0n
      };

      item.cents += amount;

      grouped.set(key, item);

      currencyTotals.set(
        currency,
        (currencyTotals.get(currency) || 0n) + amount
      );
    }
  }

  // Final reconciliation against the main Collection Report.

  for (const summary of summaries) {
    const currency = String(summary.currency_code)
      .trim()
      .toUpperCase();

    const expected = reportMoneyToCents(
      summary.gross_received
    );

    const actual = currencyTotals.get(currency) || 0n;

    if (expected !== actual) {
      throw new Error(
        "Payment method totals differ from gross collections."
      );
    }

    currencyTotals.delete(currency);
  }

  if ([...currencyTotals.values()].some(
    (amount) => amount !== 0n
  )) {
    throw new Error(
      "Unexpected currency in payment method totals."
    );
  }

  const rows = [...grouped.values()];

  rows.sort((a, b) => {
    const currencyOrder = a.currency_code.localeCompare(
      b.currency_code
    );

    if (currencyOrder !== 0) {
      return currencyOrder;
    }

    if (a.cents === b.cents) {
      return a.label.localeCompare(b.label);
    }

    return a.cents > b.cents ? -1 : 1;
  });

  return {
    rows: rows.map((row) => ({
      currency_code: row.currency_code,
      method: row.method,
      label: row.label,
      amount: reportCentsToMoney(row.cents)
    })),
    error: null
  };
};

const loadPerformanceBreakdown = async (
  connection,
  config,
  dataset,
  params
) => {
  const staffMode =
    config.filters.group_by === "staff";

  const identity = staffMode
    ? "staff_id"
    : "branch_id";

  const [rows] = await connection.query(
    `SELECT
       currency_code,

       ${identity} AS group_id,

       ${config.group} AS label,

       category,

       COUNT(*) AS record_count,

       SUM(
         CASE WHEN event_type = 'payment'
         THEN amount ELSE 0 END
       ) AS gross_received,

       SUM(
         CASE WHEN event_type = 'refund'
         THEN ABS(amount) ELSE 0 END
       ) AS refunds,

       SUM(amount) AS collected_amount

     FROM (${dataset}) events

     GROUP BY
       currency_code,
       ${identity},
       ${config.group},
       category

     ORDER BY
       currency_code,
       label,
       category`,

    params
  );

  return rows.map(row => ({
    currency_code: row.currency_code,

    group_id: row.group_id == null
      ? null
      : Number(row.group_id),

    label: row.label,

    category: row.category,

    record_count: Number(row.record_count),

    gross_received: String(row.gross_received),

    refunds: staffMode
      ? null
      : String(row.refunds),

    net_collected: staffMode
      ? null
      : String(row.collected_amount),

    collected_amount: String(
      row.collected_amount
    )
  }));
};

const getFinancialReport = async (req, res) => {
  let connection;
  let started = false;

  try {
    const report = req.params.report;

    const isRevenueReport = report === "revenue";
    const isDuesReport = report === "dues";
    const isAdjustmentReport = report === "adjustments";
    const isPerformanceReport = report === "performance";

    const config = isRevenueReport
      ? getRevenueConfig(req.query)
      : isDuesReport
        ? getDuesConfig(req.query)
        : isAdjustmentReport
          ? getAdjustmentConfig(req.query)
          : isPerformanceReport
            ? getPerformanceConfig(req.query)
            : definitions.get(report);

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

    const exportAll = req.query.export_all === "1";

    const pageSize = exportAll ? 10000 : 50;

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

    const conditions = [];

    if (config.snapshot) {
      conditions.push("amount > 0");
    }

    if (
      isPerformanceReport &&
      config.staffId !== null
    ) {
      conditions.push("staff_id = ?");

      params.push(config.staffId);
    }

    const dataset = `
      SELECT *
      FROM (${union}) raw_events
      ${conditions.length
        ? "WHERE " + conditions.join(" AND ")
        : ""}
    `;

    connection = await db.getConnection();

    if (
      isRevenueReport ||
      isDuesReport ||
      isAdjustmentReport ||
      isPerformanceReport
    ) {
      await connection.query(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"
      );
    }

    await connection.beginTransaction();
    started = true;

    if (
      isDuesReport &&
      config.sources.includes("admission_due")
    ) {
      await validateAdmissionDueLedger(
        connection,
        scope
      );
    }

    const [summaries] = await connection.query(
      `SELECT
         currency_code,
         COUNT(*) AS record_count,
         SUM(CASE WHEN event_type = 'payment'
             THEN amount ELSE 0 END) AS gross_received,
         SUM(CASE WHEN event_type = 'refund'
             THEN ABS(amount) ELSE 0 END) AS refunds,
         SUM(CASE WHEN event_type = 'waiver'
             THEN amount ELSE 0 END) AS waived_amount,
         SUM(amount) AS total_amount
       FROM (${dataset}) events
       GROUP BY currency_code
       ORDER BY currency_code`,
      params
    );

    if (exportAll) {
      const exportCount = summaries.reduce(
        (sum, row) => sum + Number(row.record_count),
        0
      );

      if (page !== 1) {
        throw new ReportError(
          400,
          "Export requests must start at page one."
        );
      }

      if (exportCount > pageSize) {
        throw new ReportError(
          400,
          "This report exceeds 10,000 records. Narrow the reporting period before exporting."
        );
      }
    }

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

    let paymentMethodBreakdown = null;
    let paymentMethodError = null;

    if (
      ["daily", "monthly", "annual", "admission", "revenue"]
        .includes(report)
    ) {
      try {
        const breakdown = await buildPaymentMethodBreakdown(
          connection,
          scope,
          period,
          summaries,
          report,
          isRevenueReport ? config.sources : null
        );

        paymentMethodBreakdown = breakdown.rows;
        paymentMethodError = breakdown.error;
      } catch (error) {
        console.error(
          "PAYMENT_METHOD_REPORT_FAILED:",
          error.message
        );

        paymentMethodError =
          "Unable to reconcile the payment method breakdown.";
      }
    }

    let revenueCategoryTotals = null;

    if (isRevenueReport) {
      const [categoryRows] = await connection.query(
        `SELECT
           currency_code,
           category,

           COUNT(*) AS record_count,

           SUM(
             CASE WHEN event_type = 'payment'
             THEN amount ELSE 0 END
           ) AS gross_received,

           SUM(
             CASE WHEN event_type = 'refund'
             THEN ABS(amount) ELSE 0 END
           ) AS refunds,

           SUM(amount) AS net_collected

         FROM (${dataset}) events

         GROUP BY currency_code, category

         ORDER BY currency_code, category`,
        params
      );

      revenueCategoryTotals = categoryRows.map(
        row => ({
          currency_code: row.currency_code,
          category: row.category,
          record_count: Number(row.record_count),
          gross_received: String(row.gross_received),
          refunds: String(row.refunds),
          net_collected: String(row.net_collected)
        })
      );
    }

    let performanceBreakdown = null;

    if (isPerformanceReport) {
      performanceBreakdown =
        await loadPerformanceBreakdown(
          connection,
          config,
          dataset,
          params
        );
    }

    const reportSummaries = summaries.map((row) => ({
      ...row
    }));

    const isCollectionReport =
      isRevenueReport ||
      ["daily", "monthly", "annual"].includes(report);

    let outstandingStatus = "restricted";

    if (isCollectionReport) {
      const outstandingConfig = isRevenueReport
        ? getDuesConfig({
            category: config.filters.category
          })
        : definitions.get("outstanding");

      const canViewOutstanding =
        outstandingConfig.permissions.every(
          (permission) => permissions.has(permission)
        );

      if (canViewOutstanding) {
        try {
          if (
            outstandingConfig.sources.includes(
              "admission_due"
            )
          ) {
            await validateAdmissionDueLedger(
              connection,
              scope
            );
          }

          const outstandingSources =
            outstandingConfig.sources.map((source) =>
              buildSource(
                source,
                scope,
                { from: null, to: null },
                "outstanding",
                false,
                false
              )
            );

          const outstandingSql = outstandingSources
            .map((source) => source.sql)
            .join("\nUNION ALL\n");

          const outstandingParams = outstandingSources
            .flatMap((source) => source.params);

          const [outstandingRows] = await connection.query(
            `SELECT
               currency_code,
               SUM(amount) AS outstanding_amount
             FROM (${outstandingSql}) outstanding_events
             WHERE amount > 0
             GROUP BY currency_code
             ORDER BY currency_code`,
            outstandingParams
          );

          const outstandingByCurrency = new Map(
            outstandingRows.map((row) => [
              row.currency_code,
              String(row.outstanding_amount)
            ])
          );

          const existingCurrencies = new Set();

          for (const row of reportSummaries) {
            existingCurrencies.add(row.currency_code);

            row.outstanding_amount =
              outstandingByCurrency.get(row.currency_code)
              ?? "0.00";
          }

          // Show outstanding balances even when the selected
          // collection period contains no payments.

          for (const row of outstandingRows) {
            if (!existingCurrencies.has(row.currency_code)) {
              reportSummaries.push({
                currency_code: row.currency_code,
                record_count: 0,
                gross_received: "0.00",
                refunds: "0.00",
                total_amount: "0.00",
                outstanding_amount:
                  String(row.outstanding_amount)
              });
            }
          }

          outstandingStatus = "available";
        } catch (error) {
          outstandingStatus = "unavailable";

          for (const row of reportSummaries) {
            delete row.outstanding_amount;
          }

          console.error(
            "COLLECTION_OUTSTANDING_FAILED:",
            error.code || "",
            error.message
          );
        }
      }
    }

    reportSummaries.sort((a, b) =>
      String(a.currency_code).localeCompare(
        String(b.currency_code)
      )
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
        page,

        ...(isRevenueReport ||
            isDuesReport ||
            isAdjustmentReport ||
            isPerformanceReport ? {
          filters: config.filters,
          coverage: config.coverage
        } : {})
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

      ...(isPerformanceReport ? {
        report_filters: config.filters,

        coverage: config.coverage,

        performance_basis: config.basis,

        performance_breakdown: performanceBreakdown,

        attribution: {
          branch: "transaction_branch",

          staff: config.filters.group_by === "staff"
            ? "receiving_staff"
            : null,

          refunds_included:
            config.filters.group_by === "branch"
        }
      } : {}),

      ...(isAdjustmentReport ? {
        report_filters: config.filters,

        coverage: config.coverage,

        adjustment_types: config.adjustmentTypes,

        adjustment_basis: {
          branch: "transaction_branch",
          refunds: "posted_cash_refunds",
          waivers: "posted_liability_reductions",
          combined_total: "not_applicable"
        },

        unsupported_categories: [
          "program"
        ]
      } : {}),

      ...(isDuesReport ? {
        report_filters: config.filters,
        coverage: config.coverage,
        balance_basis: "invoice_branch",
        snapshot: true
      } : {}),

      ...(isRevenueReport ? {
        outstanding_status: outstandingStatus,
        outstanding_basis: "invoice_branch",
        outstanding_period: "current_snapshot",
        report_filters: config.filters,
        coverage: config.coverage,
        category_totals: revenueCategoryTotals,

        collection_basis: {
          gross: "posted_payments",
          refunds: "posted_refunds",
          net: "gross_minus_refunds",
          branch: "transaction_branch",
          payment_methods: "gross_posted_payments"
        }
      } : {}),

      member_details_visible: canViewMembers,
      staff_details_visible: canViewStaff,
      summary: reportSummaries.map((row) => ({
        currency_code: row.currency_code,
        record_count: Number(row.record_count),
        gross_received: String(row.gross_received),
        refunds: String(row.refunds),

        total_amount: isAdjustmentReport
          ? null
          : String(row.total_amount),

        ...(isAdjustmentReport ? {
          waived_amount: String(row.waived_amount)
        } : {}),

        ...(report === "category" ? {
          membership_net: String(
            chartRows.find((item) =>
              item.currency_code === row.currency_code &&
              item.label === "Membership"
            )?.amount ?? "0.00"
          ),

          program_net: String(
            chartRows.find((item) =>
              item.currency_code === row.currency_code &&
              item.label === "Fitness Programs"
            )?.amount ?? "0.00"
          )
        } : {}),
        ...(isCollectionReport ? {
          outstanding_amount:
            outstandingStatus === "available"
              ? String(row.outstanding_amount ?? "0.00")
              : null,
          outstanding_status: outstandingStatus
        } : {})
      })),
      payment_method_breakdown: paymentMethodBreakdown,
      payment_method_error: paymentMethodError,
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
      export_complete: exportAll,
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

module.exports = {
  getFinancialReport,
  buildSource,
  buildPaymentMethodBreakdown,
  resolveScope,
  parsePeriod,
  getRevenueConfig,
  getDuesConfig,
  validateAdmissionDueLedger,
  getAdjustmentConfig,
  getPerformanceConfig,
  loadPerformanceBreakdown
};