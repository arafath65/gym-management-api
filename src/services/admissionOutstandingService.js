"use strict";

const {
  AdmissionBillingError,
  positiveId,
  computeAdmissionBalance,
} = require("./admissionBillingService");

const {
  parseSriLankanNic,
  createNicLookupHash,
} = require("./memberIdentityService");

const fail = (status, code, message) => {
  throw new AdmissionBillingError(
    status,
    code,
    message
  );
};

const getOutstandingContext = (staff) => {
  const organizationId = positiveId(
    staff?.organizationId
  );

  const branchId = positiveId(staff?.branchId);
  const userId = positiveId(staff?.userId);

  if (!organizationId || !branchId || !userId) {
    fail(
      401,
      "ADMISSION_SESSION_REQUIRED",
      "A valid Gym Staff session is required."
    );
  }

  const permissions = Array.isArray(
    staff.permissions
  ) ? staff.permissions : [];

  const branches = new Set(
    (staff.branches || []).map(
      branch => String(branch.id)
    )
  );

  if (!branches.has(String(branchId))) {
    fail(
      403,
      "ADMISSION_BRANCH_ACCESS_DENIED",
      "The active branch is not authorized."
    );
  }

  if (!permissions.includes("admission_fees.view")) {
    fail(
      403,
      "ADMISSION_VIEW_PERMISSION_REQUIRED",
      "Admission fee viewing permission is required."
    );
  }

  return {
    organizationId,
    branchId,
    userId,
    canViewContacts:
      permissions.includes("members.view"),
  };
};

const parseOutstandingQuery = (query = {}) => {
  const allowed = new Set([
    "page",
    "page_size",
    "q",
  ]);

  if (Object.keys(query).some(
    key => !allowed.has(key)
  )) {
    fail(
      400,
      "INVALID_ADMISSION_QUERY",
      "Unsupported admission outstanding filter."
    );
  }

  const parseInteger = (value, fallback) => {
    if (value === undefined) return fallback;

    if (
      !["string", "number"].includes(typeof value) ||
      !/^[1-9]\d*$/.test(String(value))
    ) {
      return null;
    }

    const number = Number(value);

    return Number.isSafeInteger(number)
      ? number
      : null;
  };

  const page = parseInteger(query.page, 1);
  const pageSize = parseInteger(query.page_size, 25);

  if (
    page === null ||
    pageSize === null ||
    page > 1000000 ||
    pageSize > 100
  ) {
    fail(
      400,
      "INVALID_ADMISSION_PAGINATION",
      "Invalid page or page size."
    );
  }

  if (
    query.q !== undefined &&
    typeof query.q !== "string"
  ) {
    fail(
      400,
      "INVALID_ADMISSION_SEARCH",
      "Invalid member search."
    );
  }

  const search = (query.q || "").trim();

  if (
    search.length > 100 ||
    (search.length > 0 && search.length < 2)
  ) {
    fail(
      400,
      "INVALID_ADMISSION_SEARCH",
      "Enter between 2 and 100 search characters."
    );
  }

  return {
    page,
    pageSize,
    search,
  };
};

const escapeLike = (value) =>
  value.replace(/[!%_]/g, c => `!${c}`);

const normalizePhoneSearch = (value) => {
  const digits = value.replace(/\D/g, "");

  if (
    digits.startsWith("0") &&
    digits.length >= 2 &&
    digits.length <= 10
  ) {
    return `94${digits.slice(1)}`;
  }

  return digits;
};

const buildOutstandingQuery = (
  context,
  options
) => {
  const params = [
    context.organizationId,
    context.branchId,
  ];

  let searchCondition = "";

  if (options.search) {
    const like = `%${escapeLike(options.search)}%`;

    const conditions = [
      "m.full_name LIKE ? ESCAPE '!'",
      "m.member_code LIKE ? ESCAPE '!'",
    ];

    params.push(like, like);

    const phone = normalizePhoneSearch(
      options.search
    );

    if (context.canViewContacts === true && phone.length >= 3) {
      conditions.push(
        "m.phone_primary_normalized LIKE ?",
        "m.phone_secondary_normalized LIKE ?"
      );

      params.push(`%${phone}%`, `%${phone}%`);
    }

    const nic = context.canViewContacts === true
      ? parseSriLankanNic(options.search)
      : null;

    if (nic) {
      conditions.push(
        "m.nic_lookup_hash = ?"
      );

      params.push(
        createNicLookupHash(nic.normalized)
      );
    }

    searchCondition =
      `AND (${conditions.join(" OR ")})`;
  }

  const contactColumns = context.canViewContacts
    ? "m.phone_primary, m.phone_secondary"
    : "NULL AS phone_primary, NULL AS phone_secondary";

  const cte = `
    WITH admission_amounts AS (
      SELECT
        i.id AS invoice_id,
        i.organization_id,
        i.member_id,
        i.branch_id,
        i.invoice_number,
        DATE_FORMAT(
          i.invoice_date, '%Y-%m-%d'
        ) AS invoice_date,
        DATE_FORMAT(
          i.due_date, '%Y-%m-%d'
        ) AS due_date,

        i.currency_code,
        i.total_amount,

        m.member_code,
        m.full_name AS member_name,
        m.status AS member_status,

        ${contactColumns},

        b.name AS branch_name,

        COALESCE((
          SELECT SUM(p.amount)
          FROM member_admission_payments p
          WHERE p.organization_id = i.organization_id
            AND p.invoice_id = i.id
            AND p.status = 'posted'
        ), 0.00) AS gross_paid,

        COALESCE((
          SELECT SUM(r.refund_amount)
          FROM member_admission_refunds r
          INNER JOIN member_admission_payments p
            ON p.organization_id = r.organization_id
           AND p.id = r.payment_id
          WHERE p.organization_id = i.organization_id
            AND p.invoice_id = i.id
            AND p.status = 'posted'
            AND r.status = 'posted'
        ), 0.00) AS refunded,

        COALESCE((
          SELECT SUM(w.waiver_amount)
          FROM member_admission_invoice_waivers w
          WHERE w.organization_id = i.organization_id
            AND w.invoice_id = i.id
            AND w.status = 'posted'
        ), 0.00) AS waived

      FROM member_admission_invoices i

      INNER JOIN members m
        ON m.organization_id = i.organization_id
       AND m.id = i.member_id

      INNER JOIN branches b
        ON b.organization_id = i.organization_id
       AND b.id = i.branch_id

      WHERE i.organization_id = ?
        AND i.branch_id = ?
        AND i.status = 'issued'
        ${searchCondition}
    ),

    admission_balances AS (
      SELECT
        admission_amounts.*,

        gross_paid - refunded AS net_paid,

        total_amount
          - gross_paid
          + refunded
          - waived AS outstanding,

        CASE
          WHEN refunded > gross_paid
            OR total_amount
              - gross_paid
              + refunded
              - waived < 0
          THEN 1
          ELSE 0
        END AS invalid_ledger

      FROM admission_amounts
    )
  `;

  return {
    cte,
    params,
  };
};

const mapOutstandingRow = (row) => {
  const financials = computeAdmissionBalance({
    totalAmount: row.total_amount,
    grossPaid: row.gross_paid,
    refunded: row.refunded,
    waived: row.waived,
  });

  return {
    member_id: String(row.member_id),
    member_name: row.member_name,
    member_code: row.member_code,
    member_status: row.member_status,

    branch_id: String(row.branch_id),
    branch_name: row.branch_name,

    phone_primary: row.phone_primary,
    phone_secondary: row.phone_secondary,

    invoice_id: String(row.invoice_id),
    invoice_number: row.invoice_number,
    invoice_date: row.invoice_date,
    due_date: row.due_date,

    invoice_status: "issued",
    currency_code: row.currency_code,

    ...financials,

    // Common aliases for the existing Payments
    // and outstanding PDF interfaces.
    billing_state: "invoice_created",
    fee: financials.billed_amount,
    total_billed: financials.billed_amount,
    net_paid: financials.net_paid_amount,
    outstanding: financials.outstanding_amount,
  };
};

// Caller supplies a consistent read transaction.
const loadAdmissionOutstanding = async (
  connection,
  context,
  options
) => {
  const { cte, params } =
    buildOutstandingQuery(context, options);

  const [summaryRows] = await connection.query(
    `${cte}
     SELECT
       currency_code,

       SUM(invalid_ledger) AS invalid_count,

       SUM(
         CASE
           WHEN invalid_ledger = 0
             AND outstanding > 0
           THEN 1
           ELSE 0
         END
       ) AS due_members,

       CAST(SUM(
         CASE
           WHEN invalid_ledger = 0
             AND outstanding > 0
           THEN outstanding
           ELSE 0.00
         END
       ) AS CHAR) AS outstanding_amount

     FROM admission_balances
     GROUP BY currency_code
     ORDER BY currency_code`,
    params
  );

  if (summaryRows.some(
    row => Number(row.invalid_count) > 0
  )) {
    fail(
      409,
      "ADMISSION_LEDGER_INCONSISTENT",
      "Admission billing contains an inconsistent balance."
    );
  }

  const totals = summaryRows
    .filter(row => Number(row.due_members) > 0)
    .map(row => ({
      currency_code: row.currency_code,
      due_members: Number(row.due_members),
      outstanding_amount:
        String(row.outstanding_amount),
    }));

  const total = totals.reduce(
    (sum, row) => sum + row.due_members,
    0
  );

  const totalPages = Math.max(
    1,
    Math.ceil(total / options.pageSize)
  );

  const page = Math.min(
    options.page,
    totalPages
  );

  let rows = [];

  if (total > 0) {
    const [pageRows] = await connection.query(
      `${cte}
       SELECT
         CAST(invoice_id AS CHAR) AS invoice_id,
         CAST(member_id AS CHAR) AS member_id,
         CAST(branch_id AS CHAR) AS branch_id,

         invoice_number,
         invoice_date,
         due_date,
         currency_code,
         member_name,
         member_code,
         member_status,
         phone_primary,
         phone_secondary,
         branch_name,

         CAST(total_amount AS CHAR) AS total_amount,
         CAST(gross_paid AS CHAR) AS gross_paid,
         CAST(refunded AS CHAR) AS refunded,
         CAST(waived AS CHAR) AS waived

       FROM admission_balances

       WHERE invalid_ledger = 0
         AND outstanding > 0

       ORDER BY member_name ASC, invoice_id ASC

       LIMIT ? OFFSET ?`,
      [
        ...params,
        options.pageSize,
        (page - 1) * options.pageSize,
      ]
    );

    rows = pageRows.map(mapOutstandingRow);
  }

  return {
    report_scope: "active_branch",

    branch_id: context.branchId,

    visibility: {
      member_contacts: context.canViewContacts,
    },

    filters: {
      q: options.search,
      due_only: true,
    },

    summary: {
      total_due_members: total,
      financial_totals: totals,
    },

    collections: rows,

    pagination: {
      page,
      page_size: options.pageSize,
      total,
      total_pages: totalPages,
      has_more: page < totalPages,
    },
  };
};

module.exports = {
  getOutstandingContext,
  parseOutstandingQuery,
  buildOutstandingQuery,
  mapOutstandingRow,
  loadAdmissionOutstanding,
};