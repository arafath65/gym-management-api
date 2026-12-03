"use strict";

const {
  AdmissionBillingError,
  positiveId,
  moneyToCents,
  centsToMoney,
  nextAdmissionDocumentNumber,
} = require("./admissionBillingService");

const sameAdmissionSnapshot = (left, right) => {
  if (!left || !right) {
    return false;
  }

  return (
    left.admission_fee_status ===
      right.admission_fee_status &&

    moneyToCents(left.admission_fee_amount) ===
      moneyToCents(right.admission_fee_amount) &&

    String(left.admission_fee_currency) ===
      String(right.admission_fee_currency)
  );
};

// The caller MUST run this function inside an
// existing database transaction.
//
// Locking the member serializes invoice creation
// with member updates and future financial actions.

const issuePendingAdmissionInvoice = async (
  connection,
  {
    organizationId,
    memberId,
    userId = null,
    source = "registration",
  }
) => {
  const orgId = positiveId(organizationId);

  const validMemberId = positiveId(memberId);

  const actorId =
    userId === null ? null : positiveId(userId);

  if (
    !orgId ||
    !validMemberId ||
    (userId !== null && !actorId) ||
    !["registration", "legacy_pending"].includes(source) ||
    (source === "registration" && !actorId)
  ) {
    throw new AdmissionBillingError(
      400,
      "INVALID_ADMISSION_INVOICE_CONTEXT",
      "Invalid admission invoice context."
    );
  }

  const [members] = await connection.query(
    `SELECT
       id,
       registration_branch_id,
       admission_fee_status,
       CAST(admission_fee_amount AS CHAR)
         AS admission_fee_amount,
       admission_fee_currency,
       DATE_FORMAT(CURRENT_DATE(), '%Y-%m-%d')
         AS invoice_date
     FROM members
     WHERE organization_id = ?
       AND id = ?
     LIMIT 1
     FOR UPDATE`,
    [orgId, validMemberId]
  );

  if (members.length !== 1) {
    throw new AdmissionBillingError(
      404,
      "ADMISSION_MEMBER_NOT_FOUND",
      "Member was not found."
    );
  }

  const member = members[0];

  const amountCents = moneyToCents(
    member.admission_fee_amount
  );

  const currency = String(
    member.admission_fee_currency
  ).trim().toUpperCase();

  const branchId = positiveId(
    member.registration_branch_id
  );

  if (
    !branchId ||
    !/^[A-Z]{3}$/.test(currency)
  ) {
    throw new AdmissionBillingError(
      409,
      "INVALID_MEMBER_ADMISSION_DETAILS",
      "Member admission details require review."
    );
  }

  const [existingInvoices] = await connection.query(
    `SELECT
       id,
       invoice_number,
       status,
       branch_id,
       CAST(total_amount AS CHAR) AS total_amount,
       currency_code
     FROM member_admission_invoices
     WHERE organization_id = ?
       AND member_id = ?
     LIMIT 1
     FOR UPDATE`,
    [orgId, validMemberId]
  );

  // Idempotent invoice creation.
  // Never create a duplicate invoice.

  if (existingInvoices.length) {
    const existing = existingInvoices[0];

    if (
      existing.status !== "issued" ||
      moneyToCents(existing.total_amount) !== amountCents ||
      existing.currency_code !== currency ||
      String(existing.branch_id) !== String(branchId)
    ) {
      throw new AdmissionBillingError(
        409,
        "ADMISSION_INVOICE_CONFLICT",
        "The existing admission invoice requires review."
      );
    }

    return {
      created: false,
      invoice_id: String(existing.id),
      invoice_number: existing.invoice_number,
      total_amount: centsToMoney(amountCents),
      currency_code: currency,
    };
  }

  if (
    member.admission_fee_status !== "pending" ||
    amountCents <= 0n
  ) {
    throw new AdmissionBillingError(
      409,
      "ADMISSION_INVOICE_NOT_REQUIRED",
      "Only a positive pending admission fee can be invoiced."
    );
  }

  const invoiceDate = member.invoice_date;

  if (
    typeof invoiceDate !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate)
  ) {
    throw new Error("Invalid database invoice date.");
  }

  const documentYear = Number(
    invoiceDate.substring(0, 4)
  );

  const invoiceNumber =
    await nextAdmissionDocumentNumber(
      connection,
      orgId,
      "invoice",
      documentYear
    );

  const amount = centsToMoney(amountCents);

  const notes = source === "legacy_pending"
    ? "Migrated existing pending admission fee. No payment recorded."
    : null;

  const [result] = await connection.query(
    `INSERT INTO member_admission_invoices (
       organization_id,
       member_id,
       branch_id,
       invoice_number,
       invoice_date,
       total_amount,
       currency_code,
       source,
       status,
       notes,
       created_by_user_id
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'issued', ?, ?)`,
    [
      orgId,
      validMemberId,
      branchId,
      invoiceNumber,
      invoiceDate,
      amount,
      currency,
      source,
      notes,
      actorId,
    ]
  );

  return {
    created: true,

    invoice_id: String(result.insertId),

    invoice_number: invoiceNumber,

    invoice_date: invoiceDate,

    branch_id: String(branchId),

    total_amount: amount,

    currency_code: currency,
  };
};

module.exports = {
  sameAdmissionSnapshot,
  issuePendingAdmissionInvoice,
};