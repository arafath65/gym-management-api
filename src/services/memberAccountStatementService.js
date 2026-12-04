"use strict";

const db = require("../config/db");

const {
  writeAuditLog,
} = require("./gymAuditService");

const CATEGORIES = [
  "admission",
  "membership",
  "program",
];

const LABELS = Object.freeze({
  admission: "Admission Fees",
  membership: "Membership",
  program: "Fitness Programs",
});

const MAX_LEDGER_RECORDS = 50000;
const MAX_EXPORT_RECORDS = 10000;

const CATEGORY_PERMISSIONS = Object.freeze({
  admission: [
    "admission_fees.view",
    "admission_fees.reports.view",
  ],

  membership: [
    "member_billing.invoices.view",
    "member_billing.payments.view",
    "member_billing.refunds.view",
    "member_billing.waivers.view",
  ],

  program: [
    "member_program_billing.invoices.view",
    "member_program_billing.payments.view",
  ],
});

const BASE_PERMISSIONS = [
  "member_billing.reports.view",
  "member_billing.member_account.view",
  "members.view",
];

function positiveId(value) {
  if (
    !/^[1-9]\d*$/.test(String(value))
  ) {
    return null;
  }

  const id = Number(value);

  return Number.isSafeInteger(id) && id > 0
    ? id
    : null;
}

function parseStatementConfig(query, permissions, ReportError) {
  const allowed = new Set([
    "member_id",
    "category",
    "branch_id",
    "from",
    "to",
    "page",
    "export_all",
  ]);

  for (const key of Object.keys(query)) {
    if (!allowed.has(key)) {
      throw new ReportError(
        400,
        `Unsupported statement filter: ${key}`
      );
    }
  }

  const memberId =
    typeof query.member_id === "string"
      ? positiveId(query.member_id)
      : null;

  if (!memberId) {
    throw new ReportError(
      400,
      "A valid member ID is required."
    );
  }

  const category = query.category === undefined
    ? "all"
    : query.category;

  if (
    typeof category !== "string" ||
    !["all", ...CATEGORIES].includes(category)
  ) {
    throw new ReportError(
      400,
      "Invalid statement billing category."
    );
  }

  const coverage = category === "all"
    ? [...CATEGORIES]
    : [category];

  const required = [
    ...BASE_PERMISSIONS,

    ...coverage.flatMap(
      key => CATEGORY_PERMISSIONS[key]
    ),
  ];

  if (
    query.export_all !== undefined &&
    !["0", "1"].includes(query.export_all)
  ) {
    throw new ReportError(
      400,
      "Invalid export selection."
    );
  }

  const exportAll = query.export_all === "1";

  if (exportAll) {
    required.push(
      "member_billing.reports.export"
    );
  }

  for (const permission of required) {
    if (!permissions.has(permission)) {
      throw new ReportError(
        403,
        "Required statement permissions are missing."
      );
    }
  }

  const page = query.page === undefined
    ? 1
    : typeof query.page === "string"
      ? positiveId(query.page)
      : null;

  if (
    !page ||
    page > 100000 ||
    (exportAll && page !== 1)
  ) {
    throw new ReportError(
      400,
      "Invalid statement page."
    );
  }

  return {
    memberId,
    category,
    coverage,
    page,
    exportAll,
    pageSize: exportAll
      ? MAX_EXPORT_RECORDS
      : 50,
  };
}

function moneyToCents(value) {
  const match =
    /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(
      String(value)
    );

  if (!match) {
    throw new Error(
      "Invalid statement decimal amount."
    );
  }

  const cents =
    BigInt(match[2]) * 100n +
    BigInt(
      (match[3] || "").padEnd(2, "0")
    );

  return match[1] === "-"
    ? -cents
    : cents;
}

function formatCents(value) {
  const absolute = value < 0n
    ? -value
    : value;

  return (
    (value < 0n ? "-" : "") +
    (absolute / 100n).toString() +
    "." +
    (absolute % 100n)
      .toString()
      .padStart(2, "0")
  );
}

// All identifiers below are internal constants,
// never values supplied by the API client.

const INVOICE_TABLES = Object.freeze({
  admission: "member_admission_invoices",
  membership: "member_membership_invoices",
  program: "member_program_invoices",
});

function buildStatementQueries(
  category,
  scope,
  memberId,
  to
) {
  if (!CATEGORIES.includes(category)) {
    throw new Error(
      "Unsupported internal statement category."
    );
  }

  if (
    !positiveId(scope.organizationId) ||
    !positiveId(memberId) ||
    !Array.isArray(scope.ids) ||
    scope.ids.length === 0 ||
    scope.ids.some(id => !positiveId(id))
  ) {
    throw new Error(
      "Invalid statement SQL scope."
    );
  }

  const invoiceTable =
    INVOICE_TABLES[category];

  const memberColumn =
    category === "membership"
      ? "primary_member_id"
      : "member_id";

  const placeholders = scope.ids
    .map(() => "?")
    .join(", ");

  const invoiceConditions = `
    i.organization_id = ?
    AND i.${memberColumn} = ?
    AND i.branch_id IN (${placeholders})
    AND i.status = 'issued'
    AND i.invoice_date < DATE_ADD(
      ?, INTERVAL 1 DAY
    )
  `;

  const baseParams = [
    scope.organizationId,
    memberId,
    ...scope.ids,
    to,
  ];

  const queries = [];

  function addEvent({
    type,
    joins = "",
    alias,
    id,
    date,
    reference,
    amount,
    currency,
    description,
    condition = "",
  }) {
    const dateFilter = type === "invoice"
      ? ""
      : `AND ${date} < DATE_ADD(
          ?, INTERVAL 1 DAY
        )`;

    queries.push({
      category,
      type,

      sql: `
        SELECT
          CAST(${id} AS CHAR) AS record_id,

          '${category}' AS category_key,

          '${type}' AS event_type,

          CAST(i.id AS CHAR) AS invoice_id,

          i.invoice_number,

          DATE_FORMAT(
            ${date},
            '%Y-%m-%d %H:%i:%s'
          ) AS event_date,

          ${reference} AS reference_number,

          ${currency} AS currency_code,

          i.currency_code AS invoice_currency,

          CAST(${amount} AS CHAR) AS amount,

          CAST(
            ${alias}.branch_id AS CHAR
          ) AS branch_id,

          CAST(
            i.branch_id AS CHAR
          ) AS invoice_branch_id,

          b.name AS branch_name,

          COALESCE(
            ${description},
            'Not recorded'
          ) AS detail

        FROM ${invoiceTable} i

        ${joins}

        INNER JOIN branches b
          ON b.organization_id = i.organization_id
         AND b.id = ${alias}.branch_id

        WHERE ${invoiceConditions}

          ${condition}

          ${dateFilter}

        LIMIT ${MAX_LEDGER_RECORDS + 1}
      `,

      params: [
        ...baseParams,

        ...(type === "invoice"
          ? []
          : [to]),
      ],
    });
  }

  addEvent({
    type: "invoice",
    alias: "i",
    id: "i.id",
    date: "i.invoice_date",
    reference: "i.invoice_number",
    amount: "i.total_amount",
    currency: "i.currency_code",

    description:
      category === "admission"
        ? "'Admission fee invoice'"
        : category === "membership"
          ? "i.plan_name_snapshot"
          : "i.program_name_snapshot",
  });

  if (category === "membership") {
    const allocationJoins = `
      INNER JOIN
        member_membership_payment_allocations a

        ON a.organization_id = i.organization_id
       AND a.invoice_id = i.id

      INNER JOIN member_membership_payments p

        ON p.organization_id = a.organization_id
       AND p.id = a.payment_id
       AND p.status = 'posted'
    `;

    addEvent({
      type: "payment",

      joins: allocationJoins,

      alias: "p",

      // An allocation is the invoice credit,
      // not the entire payment receipt.
      id: "a.id",

      date: "p.payment_date",
      reference: "p.payment_number",
      amount: "a.allocated_amount",
      currency: "p.currency_code",
      description: "p.payment_method",
    });

    addEvent({
      type: "refund",

      joins: `
        ${allocationJoins}

        INNER JOIN member_membership_refunds r

          ON r.organization_id = a.organization_id
         AND r.payment_allocation_id = a.id
         AND r.status = 'posted'
      `,

      alias: "r",
      id: "r.id",
      date: "r.refund_date",
      reference: "r.refund_number",
      amount: "r.refund_amount",
      currency: "r.currency_code",
      description: "r.reason",
    });

    addEvent({
      type: "waiver",

      joins: `
        INNER JOIN
          member_membership_invoice_waivers w

          ON w.organization_id = i.organization_id
         AND w.invoice_id = i.id
         AND w.status = 'posted'
      `,

      alias: "w",
      id: "w.id",
      date: "w.waiver_date",
      reference: "w.waiver_number",
      amount: "w.waiver_amount",
      currency: "w.currency_code",
      description: "w.reason",
    });

    return queries;
  }

  const paymentTable = category === "admission"
    ? "member_admission_payments"
    : "member_program_payments";

  const paymentJoins = `
    INNER JOIN ${paymentTable} p

      ON p.organization_id = i.organization_id
     AND p.invoice_id = i.id
     AND p.status = 'posted'
  `;

  addEvent({
    type: "payment",
    joins: paymentJoins,
    alias: "p",
    id: "p.id",
    date: "p.payment_date",
    reference: "p.payment_number",
    amount: "p.amount",
    currency: "p.currency_code",
    description: "p.payment_method",
  });

  if (category === "admission") {
    addEvent({
      type: "refund",

      joins: `
        ${paymentJoins}

        INNER JOIN member_admission_refunds r

          ON r.organization_id = p.organization_id
         AND r.payment_id = p.id
         AND r.status = 'posted'
      `,

      alias: "r",
      id: "r.id",
      date: "r.refund_date",
      reference: "r.refund_number",
      amount: "r.refund_amount",
      currency: "r.currency_code",
      description: "r.reason",
    });

    addEvent({
      type: "waiver",

      joins: `
        INNER JOIN
          member_admission_invoice_waivers w

          ON w.organization_id = i.organization_id
         AND w.invoice_id = i.id
         AND w.status = 'posted'
      `,

      alias: "w",
      id: "w.id",
      date: "w.waiver_date",
      reference: "w.waiver_number",
      amount: "w.waiver_amount",
      currency: "w.currency_code",
      description: "w.reason",
    });
  }

  return queries;
}

function validateStatementInvoiceBalances(events) {
  const invoices = new Map();

  for (const event of events) {
    const key = JSON.stringify([
      event.category_key,
      String(event.invoice_id),
    ]);

    const totals = invoices.get(key) || {
      invoiceCount: 0,
      billed: 0n,
      paid: 0n,
      refunded: 0n,
      waived: 0n,
    };

    const amount = moneyToCents(
      event.amount
    );

    switch (event.event_type) {
      case "invoice":
        totals.invoiceCount++;

        if (
          String(event.record_id) !==
          String(event.invoice_id)
        ) {
          throw new Error(
            "Invalid statement invoice identity."
          );
        }

        totals.billed += amount;
        break;

      case "payment":
        totals.paid += amount;
        break;

      case "refund":
        totals.refunded += amount;
        break;

      case "waiver":
        totals.waived += amount;
        break;

      default:
        throw new Error(
          "Unsupported statement transaction."
        );
    }

    invoices.set(key, totals);
  }

  for (const totals of invoices.values()) {
    const netPaid =
      totals.paid - totals.refunded;

    const outstanding =
      totals.billed -
      netPaid -
      totals.waived;

    if (
      totals.invoiceCount !== 1 ||
      totals.billed < 0n ||
      totals.paid < 0n ||
      totals.refunded < 0n ||
      totals.waived < 0n ||
      netPaid < 0n ||
      outstanding < 0n
    ) {
      throw new Error(
        "Statement invoice ledger could not be reconciled."
      );
    }
  }
}

function calculateStatement(
  events,
  period,
  authorizedBranches,
  ReportError
) {
  const order = {
    invoice: 0,
    payment: 1,
    refund: 2,
    waiver: 3,
  };

  const seen = new Set();
  const invoices = new Map();

  for (const event of events) {
    if (
      !CATEGORIES.includes(
        event.category_key
      ) ||
      !Object.hasOwn(
        order,
        event.event_type
      ) ||
      !/^\d+$/.test(
        String(event.record_id)
      ) ||
      !/^\d+$/.test(
        String(event.invoice_id)
      ) ||
      !/^[A-Z]{3}$/.test(
        event.currency_code
      ) ||
      event.currency_code !==
        event.invoice_currency ||
      !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/
        .test(event.event_date)
    ) {
      throw new Error(
        "Invalid statement ledger record."
      );
    }

    if (
      !authorizedBranches.has(
        Number(event.branch_id)
      ) ||
      !authorizedBranches.has(
        Number(event.invoice_branch_id)
      )
    ) {
      throw new ReportError(
        403,
        "A linked transaction belongs to an unauthorized branch."
      );
    }

    const key = [
      event.category_key,
      event.event_type,
      event.record_id,
    ].join(":");

    if (seen.has(key)) {
      throw new Error(
        "Duplicate statement ledger record."
      );
    }

    seen.add(key);

    const amount = moneyToCents(
      event.amount
    );

    // Zero-value issued invoices may exist.
    // Other posted financial events must be positive.
    if (
      amount < 0n ||
      (
        amount === 0n &&
        event.event_type !== "invoice"
      )
    ) {
      throw new Error(
        "Invalid statement ledger amount."
      );
    }

    if (
      event.event_date.slice(0, 10) >
      period.to
    ) {
      throw new Error(
        "Statement contains an out-of-period event."
      );
    }

    if (event.event_type === "invoice") {
      const invoiceKey =
        `${event.category_key}:${event.invoice_id}`;

      invoices.set(invoiceKey, event);
    }
  }

  for (const event of events) {
    const invoiceKey =
      `${event.category_key}:${event.invoice_id}`;

    const invoice =
      invoices.get(invoiceKey);

    if (
      !invoice ||
      event.currency_code !==
        invoice.currency_code ||
      event.invoice_branch_id !==
        invoice.invoice_branch_id
    ) {
      throw new Error(
        "Statement event has no matching invoice."
      );
    }
  }

  // Validate each invoice independently.
  // A negative balance on one invoice must never
  // be concealed by debt on another invoice.

  validateStatementInvoiceBalances(events);

  const sorted = [...events].sort(
    (a, b) =>
      a.event_date.localeCompare(
        b.event_date
      ) ||

      order[a.event_type] -
        order[b.event_type] ||

      a.category_key.localeCompare(
        b.category_key
      ) ||

      (
        BigInt(a.record_id) <
          BigInt(b.record_id)
          ? -1
          : BigInt(a.record_id) >
              BigInt(b.record_id)
            ? 1
            : 0
      )
  );

  const byCurrency = new Map();

  const byCategory = new Map();

  const rows = [];

  function emptyTotals() {
    return {
      opening: 0n,
      billed: 0n,
      paid: 0n,
      refunded: 0n,
      waived: 0n,
      debits: 0n,
      credits: 0n,
      balance: 0n,
      count: 0,
    };
  }

  function getTotals(map, key) {
    if (!map.has(key)) {
      map.set(
        key,
        emptyTotals()
      );
    }

    return map.get(key);
  }

  function apply(
    totals,
    event,
    amount,
    delta,
    beforePeriod
  ) {
    totals.balance += delta;

    if (beforePeriod) {
      totals.opening += delta;
      return;
    }

    totals.count++;

    if (event.event_type === "invoice") {
      totals.billed += amount;
      totals.debits += amount;
    }

    if (event.event_type === "payment") {
      totals.paid += amount;
      totals.credits += amount;
    }

    if (event.event_type === "refund") {
      totals.refunded += amount;
      totals.debits += amount;
    }

    if (event.event_type === "waiver") {
      totals.waived += amount;
      totals.credits += amount;
    }
  }

  for (const event of sorted) {
    const amount =
      moneyToCents(event.amount);

    const isDebit =
      event.event_type === "invoice" ||
      event.event_type === "refund";

    const delta = isDebit
      ? amount
      : -amount;

    const beforePeriod =
      event.event_date.slice(0, 10) <
        period.from;

    const currency =
      event.currency_code;

    const currencyTotals =
      getTotals(
        byCurrency,
        currency
      );

    const categoryKey =
      `${currency}:${event.category_key}`;

    const categoryTotals =
      getTotals(
        byCategory,
        categoryKey
      );

    apply(
      currencyTotals,
      event,
      amount,
      delta,
      beforePeriod
    );

    apply(
      categoryTotals,
      event,
      amount,
      delta,
      beforePeriod
    );

    if (!beforePeriod) {
      const {
        invoice_currency,
        ...publicEvent
      } = event;

      rows.push({
        ...publicEvent,

        category:
          LABELS[event.category_key],

        debit_amount: formatCents(
          isDebit ? amount : 0n
        ),

        credit_amount: formatCents(
          isDebit ? 0n : amount
        ),

        running_balance: formatCents(
          currencyTotals.balance
        ),

        category_running_balance: formatCents(
          categoryTotals.balance
        ),
      });
    }
  }

  function serialize(totals) {
    if (
      totals.opening +
      totals.debits -
      totals.credits !== totals.balance
    ) {
      throw new Error(
        "Statement totals do not reconcile."
      );
    }

    return {
      opening_balance:
        formatCents(totals.opening),

      billed_amount:
        formatCents(totals.billed),

      paid_amount:
        formatCents(totals.paid),

      refunded_amount:
        formatCents(totals.refunded),

      waived_amount:
        formatCents(totals.waived),

      total_debits:
        formatCents(totals.debits),

      total_credits:
        formatCents(totals.credits),

      closing_balance:
        formatCents(totals.balance),

      record_count:
        totals.count,
    };
  }

  const summary = [
    ...byCurrency.entries(),
  ].map(([currency, totals]) => ({
    currency_code: currency,
    ...serialize(totals),
  }));

  const categoryTotals = [
    ...byCategory.entries(),
  ].map(([key, totals]) => {
    const [currency, category] =
      key.split(":");

    return {
      currency_code: currency,
      category_key: category,
      category: LABELS[category],
      ...serialize(totals),
    };
  });

  // Keep debit and credit movements separate
  // in the financial analysis chart.

  const chart = categoryTotals
    .flatMap(row => [
      {
        currency_code:
          row.currency_code,

        label:
          `${row.category} - Debits`,

        amount:
          row.total_debits,
      },
      {
        currency_code:
          row.currency_code,

        label:
          `${row.category} - Credits`,

        amount:
          row.total_credits,
      },
    ])
    .filter(
      row =>
        moneyToCents(row.amount) !== 0n
    );

  return {
    summary,
    category_totals: categoryTotals,
    chart,
    rows,
  };
}

async function loadStatementEvents(
  connection,
  config,
  scope,
  period,
  ReportError
) {
  const events = [];

  for (const category of config.coverage) {
    const queries =
      buildStatementQueries(
        category,
        scope,
        config.memberId,
        period.to
      );

    for (const query of queries) {
      const [rows] =
        await connection.query(
          query.sql,
          query.params
        );

      if (
        events.length + rows.length >
        MAX_LEDGER_RECORDS
      ) {
        throw new ReportError(
          400,
          "Account history exceeds the supported statement size."
        );
      }

      events.push(...rows);
    }
  }

  return events;
}

async function getMemberStatement(
  req,
  res,
  helpers
) {
  const {
    ReportError,
    resolveScope,
    parsePeriod,
  } = helpers;

  const permissions = new Set(
    Array.isArray(
      req.gymStaff?.permissions
    )
      ? req.gymStaff.permissions
      : []
  );

  const config = parseStatementConfig(
    req.query,
    permissions,
    ReportError
  );

  const scope = resolveScope(req);

  const period = parsePeriod(
    req,
    false,
    "statement"
  );

  const authorizedBranches = new Set(
    (req.gymStaff.branches || [])
      .map(branch => positiveId(branch.id))
      .filter(id => id !== null)
  );

  let connection;
  let started = false;

  try {
    connection = await db.getConnection();

    await connection.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"
    );

    await connection.beginTransaction();

    started = true;

    const [members] =
      await connection.query(
        `SELECT
           CAST(id AS CHAR) AS member_id,

           member_code,

           full_name AS member_name,

           registration_branch_id,

           COALESCE(
             NULLIF(TRIM(phone_primary), ''),
             NULLIF(TRIM(phone_secondary), '')
           ) AS member_contact

         FROM members

         WHERE organization_id = ?
           AND id = ?

         LIMIT 1`,

        [
          scope.organizationId,
          config.memberId,
        ]
      );

    if (members.length !== 1) {
      throw new ReportError(
        404,
        "Member account was not found."
      );
    }

    const member = members[0];

    const events =
      await loadStatementEvents(
        connection,
        config,
        scope,
        period,
        ReportError
      );

    // Do not expose another branch's member
    // identity solely through an arbitrary ID.
    // A registration-branch authorization or
    // a selected-branch invoice is required.

    if (
      !authorizedBranches.has(
        Number(
          member.registration_branch_id
        )
      ) &&
      !events.some(
        event =>
          event.event_type === "invoice"
      )
    ) {
      throw new ReportError(
        404,
        "Member account was not found."
      );
    }

    const statement =
      calculateStatement(
        events,
        period,
        authorizedBranches,
        ReportError
      );

    const totalRecords =
      statement.rows.length;

    if (
      config.exportAll &&
      totalRecords > MAX_EXPORT_RECORDS
    ) {
      throw new ReportError(
        400,
        "Statement export exceeds 10,000 records. Select a shorter period."
      );
    }

    const totalPages = Math.max(
      1,
      Math.ceil(
        totalRecords /
        config.pageSize
      )
    );

    const page = Math.min(
      config.page,
      totalPages
    );

    const offset =
      (page - 1) * config.pageSize;

    const rows = statement.rows.slice(
      offset,
      offset + config.pageSize
    );

    const pageBalances =
      buildStatementPageBalances(
        statement,
        offset,
        config.pageSize
      );

    await writeAuditLog(
      connection,
      req,
      {
        organizationId:
          scope.organizationId,

        branchId:
          scope.activeBranchId,

        userId:
          scope.userId,
      },
      {
        action:
          "FINANCIAL_REPORT_VIEWED",

        entityType:
          "financial_report",

        entityId:
          null,

        description:
          "Viewed member account statement.",

        metadata: {
          report:
            "statement",

          member_id:
            config.memberId,

          category:
            config.category,

          branch_ids:
            scope.ids,

          from:
            period.from,

          to:
            period.to,

          export_all:
            config.exportAll,

          page,
        },
      }
    );

    await connection.commit();

    started = false;

    return res.json({
      success: true,

      report: "statement",

      member: {
        member_id:
          member.member_id,

        member_code:
          member.member_code,

        member_name:
          member.member_name,

        member_contact:
          member.member_contact,
      },

      report_filters: {
        member_id:
          String(config.memberId),

        category:
          config.category,
      },

      coverage:
        config.coverage,

      statement_basis: {
        account_owner:
          "invoice_primary_member",

        membership_payments:
          "invoice_allocations",

        branch:
          "invoice_branch",

        linked_transactions:
          "authorized_transaction_branches",

        history:
          "currently_issued_and_posted",

        balance:
          "opening_plus_debits_minus_credits",

        currency:
          "separate",
      },

      branch_scope: {
        type:
          scope.type,

        branch_id:
          scope.branchId,

        branches:
          scope.branches,
      },

      period,

      summary:
        statement.summary,

      category_totals:
        statement.category_totals,

      page_balances:
        pageBalances,

      chart:
        statement.chart,

      rows,

      export_complete:
        config.exportAll,

      pagination: {
        page,
        page_size:
          config.pageSize,

        total:
          totalRecords,

        total_pages:
          totalPages,
      },
    });

  } catch (error) {
    if (connection && started) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error(
          "Statement rollback failed:",
          rollbackError.message
        );
      }
    }

    throw error;

  } finally {
    if (connection) {
      connection.release();
    }
  }
}

function buildStatementPageBalances(
  statement,
  offset,
  pageSize
) {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(pageSize) ||
    pageSize <= 0 ||
    !Array.isArray(statement.rows) ||
    !Array.isArray(statement.category_totals) ||
    offset > statement.rows.length
  ) {
    throw new Error(
      "Invalid statement page boundary."
    );
  }

  const balances = new Map();

  function keyOf(row) {
    return JSON.stringify([
      row.currency_code,
      row.category_key,
    ]);
  }

  for (const category of statement.category_totals) {
    const key = keyOf(category);

    if (balances.has(key)) {
      throw new Error(
        "Duplicate statement category balance."
      );
    }

    const opening = moneyToCents(
      category.opening_balance
    );

    balances.set(key, {
      currency_code:
        category.currency_code,

      category_key:
        category.category_key,

      opening,

      closing: opening,

      debit: 0n,
      credit: 0n,

      count: 0,
    });
  }

  const end = Math.min(
    statement.rows.length,
    offset + pageSize
  );

  for (let index = 0; index < end; index++) {
    const row = statement.rows[index];

    const balance = balances.get(
      keyOf(row)
    );

    if (!balance) {
      throw new Error(
        "Statement page contains an unknown category."
      );
    }

    const debit = moneyToCents(
      row.debit_amount
    );

    const credit = moneyToCents(
      row.credit_amount
    );

    if (debit < 0n || credit < 0n) {
      throw new Error(
        "Invalid statement page movement."
      );
    }

    const delta = debit - credit;

    balance.closing += delta;

    if (index < offset) {
      balance.opening += delta;

    } else {
      balance.debit += debit;
      balance.credit += credit;
      balance.count++;
    }

    if (
      balance.closing !==
        moneyToCents(
          row.category_running_balance
        )
    ) {
      throw new Error(
        "Statement page category balance mismatch."
      );
    }
  }

  return [...balances.values()]
    .map(balance => ({
      currency_code:
        balance.currency_code,

      category_key:
        balance.category_key,

      opening_balance:
        formatCents(balance.opening),

      closing_balance:
        formatCents(balance.closing),

      total_debits:
        formatCents(balance.debit),

      total_credits:
        formatCents(balance.credit),

      record_count:
        balance.count,
    }));
}

function buildStatementMemberSearch(
  scope,
  coverage,
  search
) {
  if (
    !positiveId(scope.organizationId) ||
    !Array.isArray(scope.ids) ||
    !scope.ids.length ||
    scope.ids.some(id => !positiveId(id)) ||
    new Set(scope.ids).size !== scope.ids.length ||
    !Array.isArray(coverage) ||
    !coverage.length ||
    coverage.some(key => !CATEGORIES.includes(key)) ||
    typeof search !== "string" ||
    search.trim().length < 2 ||
    search.trim().length > 100
  ) {
    throw new Error("Invalid statement member search scope.");
  }

  const placeholders = scope.ids
    .map(() => "?")
    .join(", ");

  const match = "%" +
    search.trim().replace(/[!%_]/g, value => "!" + value) +
    "%";

  const branchConditions = [
    `m.registration_branch_id IN (${placeholders})`,
  ];

  const params = [
    scope.organizationId,
    match,
    match,
    ...scope.ids,
  ];

  for (const category of coverage) {
    const table = INVOICE_TABLES[category];

    const memberColumn = category === "membership"
      ? "primary_member_id"
      : "member_id";

    branchConditions.push(`
      EXISTS (
        SELECT 1
        FROM ${table} i
        WHERE i.organization_id = m.organization_id
          AND i.${memberColumn} = m.id
          AND i.status = 'issued'
          AND i.branch_id IN (${placeholders})
      )
    `);

    params.push(...scope.ids);
  }

  return {
    sql: `
      SELECT
        CAST(m.id AS CHAR) AS member_id,
        m.member_code,
        m.full_name AS member_name,
        m.status,
        b.name AS registration_branch_name

      FROM members m

      LEFT JOIN branches b
        ON b.organization_id = m.organization_id
       AND b.id = m.registration_branch_id

      WHERE m.organization_id = ?

        AND (
          m.full_name LIKE ? ESCAPE '!'
          OR m.member_code LIKE ? ESCAPE '!'
        )

        AND (
          ${branchConditions.join(" OR ")}
        )

      ORDER BY m.full_name, m.id

      LIMIT 51
    `,

    params,
  };
}

async function searchStatementMembers(
  req,
  res,
  helpers
) {
  const {
    ReportError,
    resolveScope,
  } = helpers;

  for (const key of Object.keys(req.query)) {
    if (!["q", "category", "branch_id"].includes(key)) {
      throw new ReportError(
        400,
        "Unsupported member search filter."
      );
    }
  }

  const search = typeof req.query.q === "string"
    ? req.query.q.trim()
    : "";

  if (search.length < 2 || search.length > 100) {
    throw new ReportError(
      400,
      "Enter between 2 and 100 characters."
    );
  }

  const permissions = new Set(
    Array.isArray(req.gymStaff?.permissions)
      ? req.gymStaff.permissions
      : []
  );

  // Reuse the statement permission rules.
  // The placeholder ID is never queried.

  const config = parseStatementConfig(
    {
      member_id: "1",
      category: req.query.category,
    },
    permissions,
    ReportError
  );

  const scope = resolveScope(req);

  const query = buildStatementMemberSearch(
    scope,
    config.coverage,
    search
  );

  const [rows] = await db.query(
    query.sql,
    query.params
  );

  return res.json({
    success: true,
    report: "statement-members",

    report_filters: {
      q: search,
      category: config.category,
    },

    branch_scope: {
      type: scope.type,
      branch_id: scope.branchId,
      branches: scope.branches,
    },

    members: rows.slice(0, 50),

    truncated: rows.length > 50,
  });
}

module.exports = {
  BASE_PERMISSIONS,
  CATEGORY_PERMISSIONS,
  parseStatementConfig,
  buildStatementQueries,
  calculateStatement,
  validateStatementInvoiceBalances,
  buildStatementPageBalances,
  loadStatementEvents,
  getMemberStatement,
  buildStatementMemberSearch,
  searchStatementMembers,
};