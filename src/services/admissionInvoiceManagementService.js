"use strict";

const {
  AdmissionBillingError,
  positiveId,
  moneyToCents,
  centsToMoney,
  nextAdmissionDocumentNumber,
  loadAdmissionAccount,
} = require("./admissionBillingService");

const fail = (status, code, message) => {
  throw new AdmissionBillingError(
    status,
    code,
    message
  );
};

const PERMISSIONS = Object.freeze({
  create: "admission_fees.invoices.create",
  void: "admission_fees.invoices.void",
});

const validateInvoiceRequest = (kind, body) => {
  if (
    !Object.hasOwn(PERMISSIONS, kind) ||
    !body ||
    typeof body !== "object" ||
    Array.isArray(body)
  ) {
    fail(
      400,
      "INVALID_ADMISSION_INVOICE_REQUEST",
      "Invalid admission invoice request."
    );
  }

  const allowed = new Set(
    kind === "create"
      ? ["amount", "currency_code", "reason"]
      : ["reason"]
  );

  if (Object.keys(body).some(
    key => !allowed.has(key)
  )) {
    fail(
      400,
      "UNSUPPORTED_ADMISSION_INVOICE_FIELDS",
      "Unsupported admission invoice fields."
    );
  }

  const reason =
    typeof body.reason === "string"
      ? body.reason.trim()
      : "";

  if (!reason || reason.length > 500) {
    fail(
      400,
      "ADMISSION_INVOICE_REASON_REQUIRED",
      "Enter a reason containing up to 500 characters."
    );
  }

  if (kind === "void") {
    return { reason };
  }

  const amount = centsToMoney(
    moneyToCents(
      body.amount,
      { allowZero: false }
    )
  );

  const currency =
    typeof body.currency_code === "string"
      ? body.currency_code.trim().toUpperCase()
      : "";

  if (!["LKR", "USD", "SAR"].includes(currency)) {
    fail(
      400,
      "INVALID_ADMISSION_INVOICE_CURRENCY",
      "Select a supported currency."
    );
  }

  return {
    amount,
    currency,
    reason,
  };
};

const assertManualInvoiceAllowed = (member) => {
  if (
    member.admission_fee_status !== "not_charged" ||
    moneyToCents(member.admission_fee_amount) !== 0n
  ) {
    fail(
      409,
      "ADMISSION_EXISTING_FEE_REQUIRES_REVIEW",
      "This member already has admission fee details. Review the existing account."
    );
  }
};

const assertInvoiceVoidAllowed = ({
  paymentCount,
  waiverCount,
}) => {
  if (
    BigInt(paymentCount) !== 0n ||
    BigInt(waiverCount) !== 0n
  ) {
    fail(
      409,
      "ADMISSION_INVOICE_HAS_HISTORY",
      "An admission invoice with financial transaction history cannot be cancelled."
    );
  }
};

const validateContext = (context, kind) => {
  if (
    !positiveId(context.organizationId) ||
    !positiveId(context.branchId) ||
    !positiveId(context.userId) ||
    !positiveId(context.memberId)
  ) {
    fail(
      401,
      "ADMISSION_SESSION_REQUIRED",
      "A valid staff session is required."
    );
  }

  if (
    !Array.isArray(context.permissions) ||
    !context.permissions.includes(PERMISSIONS[kind])
  ) {
    fail(
      403,
      "ADMISSION_INVOICE_PERMISSION_DENIED",
      "You do not have permission for this operation."
    );
  }

  if (
    !context.authorizedBranches ||
    !context.authorizedBranches.has(
      String(context.branchId)
    )
  ) {
    fail(
      403,
      "ADMISSION_BRANCH_ACCESS_DENIED",
      "The active branch is not authorized."
    );
  }
};

// Caller must open a READ COMMITTED transaction.
// Lock order: member, invoice, then sequence.

const manageAdmissionInvoice = async (
  connection,
  context,
  kind,
  body
) => {
  const input = validateInvoiceRequest(kind, body);

  validateContext(context, kind);

  const {
    organizationId,
    branchId,
    userId,
    memberId,
  } = context;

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
    [organizationId, memberId]
  );

  if (members.length !== 1) {
    fail(
      404,
      "ADMISSION_MEMBER_NOT_FOUND",
      "Member was not found."
    );
  }

  const member = members[0];

  const [invoices] = await connection.query(
    `SELECT *
     FROM member_admission_invoices
     WHERE organization_id = ?
       AND member_id = ?
     LIMIT 1
     FOR UPDATE`,
    [organizationId, memberId]
  );

  const invoice = invoices[0] || null;

  const invoiceBranch = invoice
    ? invoice.branch_id
    : member.registration_branch_id;

  if (String(invoiceBranch) !== String(branchId)) {
    fail(
      403,
      "ADMISSION_INVOICE_BRANCH_DENIED",
      "Switch to the admission invoice or registration branch."
    );
  }

  const previousAccount =
    await loadAdmissionAccount(
      connection,
      organizationId,
      memberId
    );

  let invoiceId;
  let invoiceNumber;

  // ========================================
  // MANUALLY ASSIGN ADMISSION FEE
  // ========================================

  if (kind === "create") {

    if (invoice) {
      const sameRequest =
        invoice.source === "manual" &&
        invoice.status === "issued" &&
        moneyToCents(invoice.total_amount) ===
          moneyToCents(input.amount) &&
        invoice.currency_code === input.currency &&
        invoice.notes === input.reason;

      if (sameRequest) {
        return {
          changed: false,
          invoice_id: String(invoice.id),
          invoice_number: invoice.invoice_number,
          account: previousAccount,
        };
      }

      fail(
        409,
        "ADMISSION_INVOICE_ALREADY_EXISTS",
        "This member already has an admission invoice."
      );
    }

    assertManualInvoiceAllowed(member);

    invoiceNumber =
      await nextAdmissionDocumentNumber(
        connection,
        organizationId,
        "invoice",
        Number(member.invoice_date.substring(0, 4))
      );

    const [inserted] = await connection.query(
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
       VALUES (
         ?, ?, ?, ?, ?, ?, ?,
         'manual', 'issued', ?, ?
       )`,
      [
        organizationId,
        memberId,
        branchId,
        invoiceNumber,
        member.invoice_date,
        input.amount,
        input.currency,
        input.reason,
        userId,
      ]
    );

    invoiceId = String(inserted.insertId);

    await connection.query(
      `UPDATE members
       SET
         admission_fee_status = 'pending',
         admission_fee_amount = ?,
         admission_fee_currency = ?,
         admission_fee_recorded_at = NULL,
         updated_by_user_id = ?
       WHERE organization_id = ?
         AND id = ?`,
      [
        input.amount,
        input.currency,
        userId,
        organizationId,
        memberId,
      ]
    );

  // ========================================
  // CANCEL AN ADMISSION INVOICE
  // ========================================

  } else {

    if (!invoice) {
      fail(
        404,
        "ADMISSION_INVOICE_NOT_FOUND",
        "Admission invoice was not found."
      );
    }

    invoiceId = String(invoice.id);
    invoiceNumber = invoice.invoice_number;

    if (invoice.status === "void") {
      if (invoice.void_reason !== input.reason) {
        fail(
          409,
          "ADMISSION_INVOICE_ALREADY_VOID",
          "This admission invoice is already cancelled."
        );
      }

      return {
        changed: false,
        invoice_id: invoiceId,
        invoice_number: invoiceNumber,
        account: previousAccount,
      };
    }

    if (invoice.status !== "issued") {
      fail(
        409,
        "ADMISSION_INVOICE_NOT_ISSUED",
        "Only issued admission invoices can be cancelled."
      );
    }

    // All transactions count, even voided ones.
    // A historical receipt must never disappear
    // through invoice cancellation.

    const [counts] = await connection.query(
      `SELECT
         (
           SELECT COUNT(*)
           FROM member_admission_payments
           WHERE organization_id = ?
             AND invoice_id = ?
         ) AS payment_count,
         (
           SELECT COUNT(*)
           FROM member_admission_invoice_waivers
           WHERE organization_id = ?
             AND invoice_id = ?
         ) AS waiver_count`,
      [
        organizationId,
        invoice.id,
        organizationId,
        invoice.id,
      ]
    );

    assertInvoiceVoidAllowed({
      paymentCount: counts[0].payment_count,
      waiverCount: counts[0].waiver_count,
    });

    const [updated] = await connection.query(
      `UPDATE member_admission_invoices
       SET
         status = 'void',
         voided_at = CURRENT_TIMESTAMP,
         voided_by_user_id = ?,
         void_reason = ?,
         updated_by_user_id = ?
       WHERE organization_id = ?
         AND id = ?
         AND status = 'issued'`,
      [
        userId,
        input.reason,
        userId,
        organizationId,
        invoice.id,
      ]
    );

    if (updated.affectedRows !== 1) {
      fail(
        409,
        "ADMISSION_INVOICE_CHANGED",
        "Admission invoice changed. Reload and try again."
      );
    }

    // Reset compatibility fields only.
    // Original billed amount remains preserved
    // in the cancelled invoice.

    await connection.query(
      `UPDATE members
       SET
         admission_fee_status = 'not_charged',
         admission_fee_amount = 0.00,
         admission_fee_recorded_at = NULL,
         updated_by_user_id = ?
       WHERE organization_id = ?
         AND id = ?`,
      [
        userId,
        organizationId,
        memberId,
      ]
    );
  }

  const account = await loadAdmissionAccount(
    connection,
    organizationId,
    memberId
  );

  if (
    String(account.invoice_id) !== invoiceId ||
    (
      kind === "create" &&
      (
        account.invoice_status !== "issued" ||
        account.outstanding_amount !== input.amount
      )
    ) ||
    (
      kind === "void" &&
      (
        account.invoice_status !== "void" ||
        account.outstanding_amount !== "0.00"
      )
    )
  ) {
    fail(
      409,
      "ADMISSION_INVOICE_VERIFICATION_FAILED",
      "Invoice verification failed. The operation was cancelled."
    );
  }

  return {
    changed: true,

    invoice_id: invoiceId,

    invoice_number: invoiceNumber,

    reason: input.reason,

    previous_account: previousAccount,

    account,
  };
};

const loadInvoiceManagementState = async (
  connection,
  context,
  account,
  ready
) => {
  if (
    !positiveId(context.organizationId) ||
    !positiveId(context.memberId) ||
    !positiveId(context.branchId) ||
    !Array.isArray(context.permissions) ||
    !context.authorizedBranches?.has(
      String(context.branchId)
    ) ||
    String(account.member_id) !==
      String(context.memberId)
  ) {
    throw new Error(
      "Invalid admission invoice eligibility context."
    );
  }

  const sameBranch =
    String(account.branch_id) ===
    String(context.branchId);

  const state = {
    can_create: false,
    can_void: false,

    same_branch: sameBranch,

    has_transaction_history: false,

    void_reason: null,
    voided_at: null,

    create_block_reason: null,
    void_block_reason: null,
  };

  // A new invoice may be created only for
  // a genuinely uncharged legacy account.

  if (!account.invoice_id) {
    const uncharged =
      account.ledger_state === "not_charged" &&
      account.payment_status === "not_charged" &&
      account.legacy_status === "not_charged" &&
      moneyToCents(
        account.legacy_recorded_amount
      ) === 0n;

    state.can_create =
      ready === true &&
      sameBranch &&
      uncharged &&
      context.permissions.includes(
        PERMISSIONS.create
      );

    state.create_block_reason =
      state.can_create
        ? null
        : !ready
          ? "billing_disabled"
          : !sameBranch
            ? "different_branch"
            : !uncharged
              ? "legacy_review_required"
              : "permission_required";

    state.void_block_reason = "no_invoice";

    return state;
  }

  // Read the original invoice together with
  // all transaction history, including voided
  // payments and voided waivers.

  const [rows] = await connection.query(
    `SELECT
       i.status,

       i.void_reason,

       DATE_FORMAT(
         i.voided_at,
         '%Y-%m-%d %H:%i:%s'
       ) AS voided_at,

       EXISTS (
         SELECT 1
         FROM member_admission_payments p
         WHERE p.organization_id = i.organization_id
           AND p.invoice_id = i.id
       ) AS has_payments,

       EXISTS (
         SELECT 1
         FROM member_admission_invoice_waivers w
         WHERE w.organization_id = i.organization_id
           AND w.invoice_id = i.id
       ) AS has_waivers

     FROM member_admission_invoices i

     WHERE i.organization_id = ?
       AND i.member_id = ?
       AND i.id = ?
       AND i.branch_id = ?

     LIMIT 1`,

    [
      context.organizationId,
      context.memberId,
      account.invoice_id,
      account.branch_id,
    ]
  );

  if (
    rows.length !== 1 ||
    rows[0].status !== account.invoice_status ||
    !["0", "1"].includes(
      String(rows[0].has_payments)
    ) ||
    !["0", "1"].includes(
      String(rows[0].has_waivers)
    )
  ) {
    throw new Error(
      "Admission invoice eligibility could not be verified."
    );
  }

  const invoice = rows[0];

  state.has_transaction_history =
    Number(invoice.has_payments) === 1 ||
    Number(invoice.has_waivers) === 1;

  state.void_reason =
    invoice.void_reason ?? null;

  state.voided_at =
    invoice.voided_at ?? null;

  state.create_block_reason =
    "invoice_already_exists";

  state.can_void =
    ready === true &&
    sameBranch &&
    invoice.status === "issued" &&
    !state.has_transaction_history &&
    context.permissions.includes(
      PERMISSIONS.void
    );

  state.void_block_reason =
    state.can_void
      ? null
      : invoice.status === "void"
        ? "already_void"
        : state.has_transaction_history
          ? "transaction_history_exists"
          : !ready
            ? "billing_disabled"
            : !sameBranch
              ? "different_branch"
              : invoice.status !== "issued"
                ? "invoice_not_issued"
                : "permission_required";

  return state;
};

module.exports = {
  PERMISSIONS,
  validateInvoiceRequest,
  assertManualInvoiceAllowed,
  assertInvoiceVoidAllowed,
  loadInvoiceManagementState,
  manageAdmissionInvoice,
};