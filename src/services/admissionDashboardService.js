"use strict";

const {
  buildOutstandingQuery,
} = require("./admissionOutstandingService");

const toCents = (value) => {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(
    String(value).trim()
  );

  if (!match) {
    throw new Error("Invalid admission dashboard amount.");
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

const canViewAdmissionDashboard = (permissions) => (
  Array.isArray(permissions) &&
  permissions.includes("admission_fees.view") &&
  permissions.includes("admission_fees.reports.view")
);

const validateScope = (organizationId, branchIds) => {
  if (
    !Number.isSafeInteger(organizationId) ||
    organizationId <= 0 ||
    !Array.isArray(branchIds) ||
    branchIds.length === 0 ||
    branchIds.some(
      id => !Number.isSafeInteger(id) || id <= 0
    ) ||
    new Set(branchIds).size !== branchIds.length
  ) {
    throw new Error("Invalid admission dashboard scope.");
  }
};

const loadAdmissionDashboardMetrics = async (
  connection,
  context,
  scope,
  period
) => {
  const organizationId = context.organizationId;
  const branchIds = scope.branchIds;

  validateScope(organizationId, branchIds);

  const outstandingTotals = new Map();

  let dueMembers = 0;

  // Reuse the verified admission outstanding
  // ledger calculation for every authorized branch.

  for (const branchId of branchIds) {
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

    const [rows] = await connection.query(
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

    for (const row of rows) {
      if (Number(row.invalid_count) > 0) {
        throw new Error(
          "Admission ledger reconciliation failed."
        );
      }

      const currency = row.currency_code;
      const count = Number(row.due_members);
      const outstanding = toCents(
        row.outstanding_amount
      );

      if (
        !/^[A-Z]{3}$/.test(currency) ||
        !Number.isSafeInteger(count) ||
        count < 0 ||
        outstanding < 0n ||
        (count === 0 && outstanding !== 0n) ||
        (count > 0 && outstanding === 0n)
      ) {
        throw new Error(
          "Invalid admission outstanding summary."
        );
      }

      if (count === 0) continue;

      const existing = outstandingTotals.get(
        currency
      ) || {
        due_members: 0,
        cents: 0n,
      };

      existing.due_members += count;
      existing.cents += outstanding;

      outstandingTotals.set(currency, existing);

      dueMembers += count;
    }
  }

  // Revenue uses the actual transaction branch
  // rather than the invoice registration branch.
  //
  // Payments are positive collection events.
  // Refunds are negative collection events on
  // their actual refund date.
  //
  // Waivers are excluded from cash collections.

  const inSql = branchIds.map(() => "?").join(", ");

  const [collectionRows] = await connection.query(
    `WITH admission_collection_events AS (
       SELECT
         p.currency_code,
         p.payment_date AS event_date,
         p.amount AS gross_amount,
         CAST(0.00 AS DECIMAL(12,2)) AS refund_amount

       FROM member_admission_payments p

       WHERE p.organization_id = ?
         AND p.branch_id IN (${inSql})
         AND p.status = 'posted'
         AND p.payment_date >= ?
         AND p.payment_date < ?

       UNION ALL

       SELECT
         r.currency_code,
         r.refund_date AS event_date,
         CAST(0.00 AS DECIMAL(12,2)) AS gross_amount,
         r.refund_amount

       FROM member_admission_refunds r

       INNER JOIN member_admission_payments p
         ON p.organization_id = r.organization_id
        AND p.id = r.payment_id
        AND p.status = 'posted'

       WHERE r.organization_id = ?
         AND r.branch_id IN (${inSql})
         AND r.status = 'posted'
         AND r.refund_date >= ?
         AND r.refund_date < ?
     )

     SELECT
       currency_code,

       CAST(SUM(
         CASE
           WHEN event_date >= ?
             AND event_date < ?
           THEN gross_amount
           ELSE 0.00
         END
       ) AS CHAR) AS month_gross,

       CAST(SUM(
         CASE
           WHEN event_date >= ?
             AND event_date < ?
           THEN refund_amount
           ELSE 0.00
         END
       ) AS CHAR) AS month_refunds,

       CAST(SUM(gross_amount) AS CHAR)
         AS year_gross,

       CAST(SUM(refund_amount) AS CHAR)
         AS year_refunds

     FROM admission_collection_events
     GROUP BY currency_code
     ORDER BY currency_code`,
    [
      organizationId,
      ...branchIds,
      period.yearStart,
      period.yearEnd,

      organizationId,
      ...branchIds,
      period.yearStart,
      period.yearEnd,

      period.monthStart,
      period.monthEnd,

      period.monthStart,
      period.monthEnd,
    ]
  );

  const monthly = [];
  const yearly = [];

  const collectionCurrencies = new Set();

  for (const row of collectionRows) {
    const currency = row.currency_code;

    if (
      !/^[A-Z]{3}$/.test(currency) ||
      collectionCurrencies.has(currency)
    ) {
      throw new Error(
        "Invalid admission collection currency."
      );
    }

    collectionCurrencies.add(currency);

    const monthGross = toCents(row.month_gross);
    const monthRefunds = toCents(row.month_refunds);
    const yearGross = toCents(row.year_gross);
    const yearRefunds = toCents(row.year_refunds);

    if (
      monthGross < 0n ||
      monthRefunds < 0n ||
      yearGross < monthGross ||
      yearRefunds < monthRefunds
    ) {
      throw new Error(
        "Invalid admission collection totals."
      );
    }

    monthly.push({
      currency_code: currency,
      gross_collected: toDecimal(monthGross),
      refund_amount: toDecimal(monthRefunds),
      net_collected: toDecimal(
        monthGross - monthRefunds
      ),
    });

    yearly.push({
      currency_code: currency,
      gross_collected: toDecimal(yearGross),
      refund_amount: toDecimal(yearRefunds),
      net_collected: toDecimal(
        yearGross - yearRefunds
      ),
    });
  }

  return {
    status: "available",

    scope: {
      branch_ids: [...branchIds],
      outstanding_basis: "invoice_branch",
      collection_basis: "transaction_branch",
    },

    period: {
      month: period.month,
      year: period.year,
    },

    due_members: dueMembers,

    outstanding: {
      by_currency: [...outstandingTotals.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([currency, item]) => ({
          currency_code: currency,
          due_members: item.due_members,
          outstanding_amount: toDecimal(item.cents),
        })),
    },

    monthly: {
      by_currency: monthly,
    },

    yearly: {
      by_currency: yearly,
    },
  };
};

module.exports = {
  canViewAdmissionDashboard,
  loadAdmissionDashboardMetrics,
};