"use strict";

const {
  buildOutstandingQuery,
} = require("./admissionOutstandingService");

const FIELDS = Object.freeze([
  "total_billed",
  "total_collected",
  "outstanding",
]);

const toCents = (value) => {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(
    String(value).trim()
  );

  if (!match) {
    throw new Error("Invalid combined collection amount.");
  }

  const cents =
    BigInt(match[2]) * 100n +
    BigInt((match[3] || "").padEnd(2, "0"));

  return match[1] === "-" ? -cents : cents;
};

const toDecimal = (cents) => {
  const absolute = cents < 0n ? -cents : cents;

  return (
    (cents < 0n ? "-" : "") +
    String(absolute / 100n) +
    "." +
    String(absolute % 100n).padStart(2, "0")
  );
};

const validateContext = (context) => {
  if (
    !Number.isSafeInteger(context?.organizationId) ||
    context.organizationId <= 0 ||
    !Number.isSafeInteger(context?.branchId) ||
    context.branchId <= 0
  ) {
    throw new Error("Invalid combined collection scope.");
  }
};

const getCombinedVisibility = (permissions = []) => {
  const keys = new Set(
    Array.isArray(permissions) ? permissions : []
  );

  const has = key => keys.has(key);

  const programs = [
    "member_billing.reports.view",
    "member_programs.view",
    "member_program_billing.invoices.view",
    "member_program_billing.payments.view",
  ].every(has);

  const admission =
    has("admission_fees.view") &&
    has("admission_fees.reports.view");

  const completeCoverage = programs && admission;

  return {
    programs,
    admission,

    admission_payment_methods:
      admission &&
      has(
        "member_billing.dashboard.collected_collection.view"
      ),

    metric_visibility: {
      total_billed:
        completeCoverage &&
        has(
          "member_billing.dashboard.expected_collection.view"
        ),

      total_collected:
        completeCoverage &&
        has(
          "member_billing.dashboard.collected_collection.view"
        ),

      outstanding:
        completeCoverage &&
        has(
          "member_billing.dashboard.outstanding_collection.view"
        ),
    },
  };
};

// Exact currency-specific accumulation.
//
// A missing currency group means that category has
// no transactions in that currency. It does not
// mean an unauthorized category has a zero balance.

const combineCurrencyTotals = (
  groups,
  visibility
) => {
  if (
    !Array.isArray(groups) ||
    groups.length !== 3
  ) {
    throw new Error(
      "All three billing categories are required."
    );
  }

  const totals = new Map();

  for (const group of groups) {
    if (!Array.isArray(group)) {
      throw new Error("Invalid financial category.");
    }

    const seen = new Set();

    for (const row of group) {
      const currency = row.currency_code;

      if (
        !/^[A-Z]{3}$/.test(currency) ||
        seen.has(currency)
      ) {
        throw new Error(
          "Invalid or duplicate currency group."
        );
      }

      seen.add(currency);

      const item = totals.get(currency) || {
        total_billed: 0n,
        total_collected: 0n,
        outstanding: 0n,
      };

      for (const field of FIELDS) {
        if (visibility[field] !== true) continue;

        const value = toCents(row[field]);

        if (
          field !== "total_collected" &&
          value < 0n
        ) {
          throw new Error(
            "Negative billed or outstanding balance."
          );
        }

        item[field] += value;
      }

      totals.set(currency, item);
    }
  }

  return [...totals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, item]) => ({
      currency_code: currency,

      ...Object.fromEntries(
        FIELDS.map(field => [
          field,
          visibility[field] === true
            ? toDecimal(item[field])
            : null,
        ])
      ),
    }));
};

const mergeCategoryRows = (
  invoiceRows,
  collectionRows
) => {
  const currencies = new Map();

  const getItem = currency => {
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new Error("Invalid billing currency.");
    }

    if (!currencies.has(currency)) {
      currencies.set(currency, {
        currency_code: currency,
        total_billed: "0.00",
        total_collected: "0.00",
        outstanding: "0.00",
      });
    }

    return currencies.get(currency);
  };

  const invoiceCurrencies = new Set();

  for (const row of invoiceRows) {
    if (invoiceCurrencies.has(row.currency_code)) {
      throw new Error("Duplicate invoice currency.");
    }

    invoiceCurrencies.add(row.currency_code);

    const item = getItem(row.currency_code);

    item.total_billed = toDecimal(
      toCents(row.total_billed)
    );

    item.outstanding = toDecimal(
      toCents(row.outstanding)
    );
  }

  const paymentCurrencies = new Set();

  for (const row of collectionRows) {
    if (paymentCurrencies.has(row.currency_code)) {
      throw new Error("Duplicate payment currency.");
    }

    paymentCurrencies.add(row.currency_code);

    const item = getItem(row.currency_code);

    item.total_collected = toDecimal(
      toCents(row.total_collected)
    );
  }

  return [...currencies.values()];
};

// ==========================================
// ADMISSION FINANCIAL TOTALS
// ==========================================

const loadAdmissionFinancialTotals = async (
  connection,
  context
) => {
  validateContext(context);

  const { organizationId, branchId } = context;

  const { cte, params } = buildOutstandingQuery(
    {
      organizationId,
      branchId,
      canViewContacts: false,
    },
    {
      search: "",
    }
  );

  const [invoiceRows] = await connection.query(
    `${cte}
     SELECT
       currency_code,

       SUM(invalid_ledger) AS invalid_count,

       CAST(SUM(total_amount) AS CHAR)
         AS total_billed,

       CAST(SUM(outstanding) AS CHAR)
         AS outstanding

     FROM admission_balances

     GROUP BY currency_code
     ORDER BY currency_code`,
    params
  );

  if (invoiceRows.some(
    row => Number(row.invalid_count) !== 0
  )) {
    throw new Error(
      "Admission ledger reconciliation failed."
    );
  }

  const [collectionRows] = await connection.query(
    `SELECT
       currency_code,

       CAST(SUM(amount_delta) AS CHAR)
         AS total_collected

     FROM (
       SELECT
         currency_code,
         amount AS amount_delta

       FROM member_admission_payments

       WHERE organization_id = ?
         AND branch_id = ?
         AND status = 'posted'

       UNION ALL

       SELECT
         r.currency_code,
         -r.refund_amount AS amount_delta

       FROM member_admission_refunds r

       INNER JOIN member_admission_payments p
         ON p.organization_id = r.organization_id
        AND p.id = r.payment_id
        AND p.status = 'posted'

       WHERE r.organization_id = ?
         AND r.branch_id = ?
         AND r.status = 'posted'
     ) admission_events

     GROUP BY currency_code
     ORDER BY currency_code`,
    [
      organizationId,
      branchId,
      organizationId,
      branchId,
    ]
  );

  return mergeCategoryRows(
    invoiceRows,
    collectionRows
  );
};

// ==========================================
// FITNESS PROGRAM FINANCIAL TOTALS
// ==========================================

const loadProgramFinancialTotals = async (
  connection,
  context
) => {
  validateContext(context);

  const { organizationId, branchId } = context;

  const [invoiceRows] = await connection.query(
    `SELECT
       i.currency_code,

       CAST(SUM(i.total_amount) AS CHAR)
         AS total_billed,

       CAST(SUM(
         GREATEST(
           i.total_amount - COALESCE((
             SELECT SUM(p.amount)

             FROM member_program_payments p

             WHERE p.organization_id = i.organization_id
               AND p.invoice_id = i.id
               AND p.status = 'posted'
           ), 0.00),
           0.00
         )
       ) AS CHAR) AS outstanding

     FROM member_program_invoices i

     WHERE i.organization_id = ?
       AND i.branch_id = ?
       AND i.status = 'issued'

     GROUP BY i.currency_code
     ORDER BY i.currency_code`,
    [organizationId, branchId]
  );

  const [collectionRows] = await connection.query(
    `SELECT
       currency_code,

       CAST(SUM(amount) AS CHAR)
         AS total_collected

     FROM member_program_payments

     WHERE organization_id = ?
       AND branch_id = ?
       AND status = 'posted'

     GROUP BY currency_code
     ORDER BY currency_code`,
    [organizationId, branchId]
  );

  return mergeCategoryRows(
    invoiceRows,
    collectionRows
  );
};

// ==========================================
// COMBINED SUMMARY
// ==========================================

const loadCombinedCollectionsSummary = async (
  connection,
  context,
  membershipTotals,
  permissions
) => {
  validateContext(context);

  const access = getCombinedVisibility(
    permissions
  );

  const visibility = access.metric_visibility;

  const result = {
    status: "restricted",

    branch_id: context.branchId,

    period: "all_time",

    coverage: [
      "admission",
      "membership",
      "program",
    ],

    metric_visibility: visibility,

    scope_basis: {
      membership_balances: "registration_branch",
      admission_balances: "invoice_branch",
      program_balances: "invoice_branch",
      collections: "transaction_branch",
    },

    financial_totals: null,
  };

  if (!Object.values(visibility).some(Boolean)) {
    return result;
  }

  const admissionTotals =
    await loadAdmissionFinancialTotals(
      connection,
      context
    );

  const programTotals =
    await loadProgramFinancialTotals(
      connection,
      context
    );

  result.financial_totals = combineCurrencyTotals(
    [
      membershipTotals,
      admissionTotals,
      programTotals,
    ],
    visibility
  );

  result.status = "available";

  return result;
};

// ==========================================
// ADMISSION PAYMENT METHOD BREAKDOWN
// ==========================================

const loadAdmissionPaymentMethods = async (
  connection,
  context
) => {
  validateContext(context);

  const { organizationId, branchId } = context;

  // All newly created admission receipts must have
  // their split-payment child entries.
  //
  // Unlike old membership receipts, admission
  // receipts do not require a legacy parent fallback.

  const [invalidRows] = await connection.query(
    `SELECT p.id AS payment_id

     FROM member_admission_payments p

     LEFT JOIN member_admission_payment_methods d
       ON d.organization_id = p.organization_id
      AND d.payment_id = p.id

     WHERE p.organization_id = ?
       AND p.branch_id = ?
       AND p.status = 'posted'

     GROUP BY p.id, p.amount

     HAVING COUNT(d.payment_id) = 0
       OR COALESCE(SUM(d.amount), 0.00) <> p.amount
       OR SUM(
         CASE
           WHEN d.amount <= 0
           THEN 1
           ELSE 0
         END
       ) > 0

     LIMIT 1`,
    [organizationId, branchId]
  );

  if (invalidRows.length > 0) {
    throw new Error(
      "Admission payment methods do not reconcile."
    );
  }

  const [rows] = await connection.query(
    `SELECT
       p.currency_code,

       d.payment_method,
       d.card_type,

       CAST(SUM(d.amount) AS CHAR)
         AS gross_amount,

       COUNT(DISTINCT p.id)
         AS receipt_count,

       COUNT(*)
         AS method_entry_count

     FROM member_admission_payments p

     INNER JOIN member_admission_payment_methods d
       ON d.organization_id = p.organization_id
      AND d.payment_id = p.id

     WHERE p.organization_id = ?
       AND p.branch_id = ?
       AND p.status = 'posted'

     GROUP BY
       p.currency_code,
       d.payment_method,
       d.card_type

     ORDER BY
       p.currency_code,
       d.payment_method,
       d.card_type`,
    [organizationId, branchId]
  );

  return rows.map(row => {
    const currency = row.currency_code;

    const amount = toCents(
      row.gross_amount
    );

    const receiptCount = Number(
      row.receipt_count
    );

    const entryCount = Number(
      row.method_entry_count
    );

    if (
      !/^[A-Z]{3}$/.test(currency) ||
      amount <= 0n ||
      !Number.isSafeInteger(receiptCount) ||
      receiptCount <= 0 ||
      !Number.isSafeInteger(entryCount) ||
      entryCount < receiptCount
    ) {
      throw new Error(
        "Invalid admission payment method totals."
      );
    }

    return {
      payment_scope: "admission",

      currency_code: currency,

      payment_method: row.payment_method,

      card_type: row.card_type || null,

      gross_amount: toDecimal(amount),

      receipt_count: receiptCount,

      method_entry_count: entryCount,
    };
  });
};

module.exports = {
  getCombinedVisibility,
  combineCurrencyTotals,
  loadAdmissionFinancialTotals,
  loadProgramFinancialTotals,
  loadCombinedCollectionsSummary,
  loadAdmissionPaymentMethods,
};