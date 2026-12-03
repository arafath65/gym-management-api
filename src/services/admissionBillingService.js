"use strict";

class AdmissionBillingError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const DOCUMENT_PREFIXES = Object.freeze({
  invoice: "ADM-INV",
  payment: "ADM-PAY",
  refund: "ADM-REF",
  waiver: "ADM-WVR",
});

const positiveId = (value) => {
  const id = Number(value);

  return Number.isSafeInteger(id) && id > 0
    ? id
    : null;
};

// Use integer cents internally to avoid
// floating-point currency calculation errors.

const moneyToCents = (
  value,
  { allowZero = true } = {}
) => {
  if (
    typeof value !== "number" &&
    typeof value !== "string"
  ) {
    throw new AdmissionBillingError(
      400,
      "INVALID_ADMISSION_AMOUNT",
      "A valid monetary amount is required."
    );
  }

  const raw = String(value).trim();

  if (!/^\d{1,10}(\.\d{1,2})?$/.test(raw)) {
    throw new AdmissionBillingError(
      400,
      "INVALID_ADMISSION_AMOUNT",
      "Enter a valid monetary amount."
    );
  }

  const [whole, decimal = ""] = raw.split(".");

  const cents =
    BigInt(whole) * 100n +
    BigInt(decimal.padEnd(2, "0"));

  if (!allowZero && cents === 0n) {
    throw new AdmissionBillingError(
      400,
      "POSITIVE_ADMISSION_AMOUNT_REQUIRED",
      "Amount must be greater than zero."
    );
  }

  return cents;
};

const centsToMoney = (cents) => {
  if (typeof cents !== "bigint") {
    throw new TypeError("Integer cents are required.");
  }

  const negative = cents < 0n;

  const absolute = negative ? -cents : cents;

  return (
    (negative ? "-" : "") +
    (absolute / 100n).toString() +
    "." +
    (absolute % 100n).toString().padStart(2, "0")
  );
};

const computeAdmissionBalance = ({
  totalAmount,
  grossPaid = "0.00",
  refunded = "0.00",
  waived = "0.00",
}) => {
  const billedCents = moneyToCents(totalAmount);

  const paidCents = moneyToCents(grossPaid);

  const refundedCents = moneyToCents(refunded);

  const waivedCents = moneyToCents(waived);

  const netPaidCents = paidCents - refundedCents;

  const balanceCents =
    billedCents - netPaidCents - waivedCents;

  if (
    refundedCents > paidCents ||
    balanceCents < 0n
  ) {
    throw new AdmissionBillingError(
      409,
      "ADMISSION_LEDGER_INCONSISTENT",
      "Admission billing records contain an inconsistent balance."
    );
  }

  let status;

  if (billedCents === 0n) {
    status = "not_charged";

  } else if (balanceCents === 0n) {
    if (waivedCents === billedCents) {
      status = "waived";

    } else if (waivedCents > 0n) {
      status = "settled";

    } else {
      status = "paid";
    }

  } else if (
    netPaidCents > 0n ||
    waivedCents > 0n
  ) {
    status = "partially_settled";

  } else {
    status = "pending";
  }

  return {
    billed_amount: centsToMoney(billedCents),

    gross_paid_amount: centsToMoney(paidCents),

    refunded_amount: centsToMoney(refundedCents),

    net_paid_amount: centsToMoney(netPaidCents),

    waived_amount: centsToMoney(waivedCents),

    outstanding_amount: centsToMoney(balanceCents),

    payment_status: status,
  };
};

// Must run inside the caller's existing database
// transaction. Sequence updates are rolled back
// together with failed billing transactions.

const nextAdmissionDocumentNumber = async (
  connection,
  organizationId,
  documentType,
  documentYear
) => {
  const orgId = positiveId(organizationId);

  const year = Number(documentYear);

  if (
    !orgId ||
    !Object.hasOwn(DOCUMENT_PREFIXES, documentType) ||
    !Number.isInteger(year) ||
    year < 2000 ||
    year > 2100
  ) {
    throw new AdmissionBillingError(
      400,
      "INVALID_ADMISSION_SEQUENCE",
      "Invalid admission document sequence."
    );
  }

  await connection.query(
    `INSERT INTO member_admission_billing_sequences (
       organization_id,
       document_type,
       document_year,
       sequence_value
     )
     VALUES (?, ?, ?, 1)
     ON DUPLICATE KEY UPDATE
       sequence_value = sequence_value + 1`,
    [orgId, documentType, year]
  );

  const [rows] = await connection.query(
    `SELECT CAST(sequence_value AS CHAR) AS sequence_value
     FROM member_admission_billing_sequences
     WHERE organization_id = ?
       AND document_type = ?
       AND document_year = ?
     FOR UPDATE`,
    [orgId, documentType, year]
  );

  if (rows.length !== 1) {
    throw new AdmissionBillingError(
      500,
      "ADMISSION_SEQUENCE_FAILED",
      "Unable to generate admission document number."
    );
  }

  const sequence = BigInt(rows[0].sequence_value);

  if (sequence <= 0n) {
    throw new Error("Invalid admission sequence value.");
  }

  return (
    DOCUMENT_PREFIXES[documentType] +
    "-" +
    year +
    "-" +
    sequence.toString().padStart(6, "0")
  );
};

// Read the invoice and financial totals in one
// consistent SQL statement.
//
// Admission invoices belong to their assigned branch.
// Payment and refund records retain their actual
// transaction branches.
//
// All relationships remain organization scoped.

const loadAdmissionAccount = async (
  connection,
  organizationId,
  memberId
) => {
  const orgId = positiveId(organizationId);

  const validMemberId = positiveId(memberId);

  if (!orgId || !validMemberId) {
    throw new AdmissionBillingError(
      400,
      "INVALID_ADMISSION_ACCOUNT",
      "Invalid member admission account."
    );
  }

  const [rows] = await connection.query(
    `SELECT
       m.id AS member_id,

       m.registration_branch_id,

       m.admission_fee_status AS legacy_status,

       CAST(
         m.admission_fee_amount AS CHAR
       ) AS legacy_amount,

       m.admission_fee_currency AS legacy_currency,

       i.id AS invoice_id,

       i.branch_id AS invoice_branch_id,

       i.invoice_number,

       DATE_FORMAT(
         i.invoice_date,
         '%Y-%m-%d'
       ) AS invoice_date,

       DATE_FORMAT(
         i.due_date,
         '%Y-%m-%d'
       ) AS due_date,

       CAST(i.total_amount AS CHAR) AS total_amount,

       i.currency_code,

       i.status AS invoice_status,

       i.source AS invoice_source,

       CAST(
         COALESCE((
           SELECT SUM(p.amount)
           FROM member_admission_payments p
           WHERE p.organization_id = i.organization_id
             AND p.invoice_id = i.id
             AND p.status = 'posted'
         ), 0)
         AS CHAR
       ) AS gross_paid,

       CAST(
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
         ), 0)
         AS CHAR
       ) AS refunded,

       CAST(
         COALESCE((
           SELECT SUM(w.waiver_amount)
           FROM member_admission_invoice_waivers w
           WHERE w.organization_id = i.organization_id
             AND w.invoice_id = i.id
             AND w.status = 'posted'
         ), 0)
         AS CHAR
       ) AS waived

     FROM members m

     LEFT JOIN member_admission_invoices i
       ON i.organization_id = m.organization_id
      AND i.member_id = m.id

     WHERE m.organization_id = ?
       AND m.id = ?

     LIMIT 1`,
    [orgId, validMemberId]
  );

  if (rows.length !== 1) {
    throw new AdmissionBillingError(
      404,
      "ADMISSION_MEMBER_NOT_FOUND",
      "Member admission account was not found."
    );
  }

  const row = rows[0];

  const base = {
    member_id: String(row.member_id),

    registration_branch_id:
      String(row.registration_branch_id),

    branch_id: String(
      row.invoice_branch_id ??
      row.registration_branch_id
    ),

    legacy_status: row.legacy_status,

    legacy_recorded_amount: row.legacy_amount,

    currency_code:
      row.currency_code ??
      row.legacy_currency,
  };

  // Legacy admission records are not payment
  // transactions. Never fabricate historical receipts.

  if (!row.invoice_id) {
    const amount = moneyToCents(row.legacy_amount);

    if (
      row.legacy_status === "pending" &&
      amount > 0n
    ) {
      return {
        ...base,

        invoice_id: null,

        ledger_state: "legacy_pending",

        ...computeAdmissionBalance({
          totalAmount: row.legacy_amount,
        }),
      };
    }

    if (
      row.legacy_status === "not_charged" &&
      amount === 0n
    ) {
      return {
        ...base,

        invoice_id: null,

        ledger_state: "not_charged",

        ...computeAdmissionBalance({
          totalAmount: "0.00",
        }),
      };
    }

    // Paid/waived legacy flags or inconsistent old
    // amounts must be reviewed before ledger migration.

    return {
      ...base,

      invoice_id: null,

      ledger_state: "legacy_review_required",

      billed_amount: null,

      gross_paid_amount: null,

      refunded_amount: null,

      net_paid_amount: null,

      waived_amount: null,

      outstanding_amount: null,

      payment_status: "unverified",
    };
  }

  const financials = computeAdmissionBalance({
    totalAmount: row.total_amount,
    grossPaid: row.gross_paid,
    refunded: row.refunded,
    waived: row.waived,
  });

  if (row.invoice_status === "void") {
    if (
      moneyToCents(row.gross_paid) !== 0n ||
      moneyToCents(row.refunded) !== 0n ||
      moneyToCents(row.waived) !== 0n
    ) {
      throw new AdmissionBillingError(
        409,
        "VOID_ADMISSION_LEDGER_INCONSISTENT",
        "A void admission invoice has posted transactions."
      );
    }

    financials.outstanding_amount = "0.00";

    financials.payment_status = "void";
  }

  return {
    ...base,

    invoice_id: String(row.invoice_id),

    invoice_number: row.invoice_number,

    invoice_date: row.invoice_date,

    due_date: row.due_date,

    invoice_status: row.invoice_status,

    invoice_source: row.invoice_source,

    ledger_state: "invoice_created",

    ...financials,
  };
};

module.exports = {
  AdmissionBillingError,
  positiveId,
  moneyToCents,
  centsToMoney,
  computeAdmissionBalance,
  nextAdmissionDocumentNumber,
  loadAdmissionAccount,
};