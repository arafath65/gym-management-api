"use strict";

const {
  AdmissionBillingError,
  positiveId,
  moneyToCents,
  centsToMoney,
  nextAdmissionDocumentNumber,
  loadAdmissionAccount,
} = require("./admissionBillingService");

const {
  normalizePaymentMethods,
  getParentPaymentMethod,
  savePaymentMethods,
  loadPaymentMethods,
  samePaymentMethods,
} = require("./paymentMethodService");

const fail = (statusCode, code, message) => {
  throw new AdmissionBillingError(
    statusCode,
    code,
    message
  );
};

// ==========================================
// AUTHENTICATED PAYMENT CONTEXT
// ==========================================

const getPaymentContext = (staff, memberId) => {
  const organizationId = positiveId(
    staff?.organizationId
  );

  const branchId = positiveId(
    staff?.branchId
  );

  const userId = positiveId(
    staff?.userId
  );

  const validMemberId = positiveId(memberId);

  if (!organizationId || !branchId || !userId) {
    fail(
      401,
      "ADMISSION_SESSION_REQUIRED",
      "A valid Gym Staff session is required."
    );
  }

  if (!validMemberId) {
    fail(
      400,
      "INVALID_ADMISSION_MEMBER",
      "Select a valid member."
    );
  }

  const permissions = Array.isArray(
    staff.permissions
  ) ? staff.permissions : [];

  if (
    !permissions.includes(
      "admission_fees.payments.receive"
    )
  ) {
    fail(
      403,
      "ADMISSION_PAYMENT_PERMISSION_REQUIRED",
      "You do not have permission to collect admission fees."
    );
  }

  const authorizedBranches = new Set(
    (staff.branches || []).map(
      branch => String(branch.id)
    )
  );

  if (!authorizedBranches.has(String(branchId))) {
    fail(
      403,
      "ADMISSION_BRANCH_ACCESS_DENIED",
      "The active branch is not authorized."
    );
  }

  return {
    organizationId,
    branchId,
    userId,
    memberId: validMemberId,
    permissions,
  };
};

// ==========================================
// PAYMENT REQUEST VALIDATION
// ==========================================

const validatePaymentRequest = (
  body,
  permissions
) => {
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body)
  ) {
    fail(
      400,
      "INVALID_ADMISSION_PAYMENT",
      "Invalid admission payment request."
    );
  }

  const allowedFields = new Set([
    "amount",
    "payment_methods",
    "idempotency_key",
    "notes",
  ]);

  if (
    Object.keys(body).some(
      key => !allowedFields.has(key)
    )
  ) {
    fail(
      400,
      "UNSUPPORTED_ADMISSION_PAYMENT_FIELDS",
      "Unsupported payment request fields."
    );
  }

  const amountCents = moneyToCents(
    body.amount,
    { allowZero: false }
  );

  const idempotencyKey =
    typeof body.idempotency_key === "string"
      ? body.idempotency_key.trim().toLowerCase()
      : "";

  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
      .test(idempotencyKey)
  ) {
    fail(
      400,
      "INVALID_ADMISSION_IDEMPOTENCY_KEY",
      "A valid unique payment request ID is required."
    );
  }

  if (
    body.notes != null &&
    (
      typeof body.notes !== "string" ||
      body.notes.length > 500
    )
  ) {
    fail(
      400,
      "INVALID_ADMISSION_PAYMENT_NOTES",
      "Payment notes must not exceed 500 characters."
    );
  }

  const methods = normalizePaymentMethods({
    methods: body.payment_methods,
    totalCents: amountCents,
    permissions,
    ErrorClass: AdmissionBillingError,
  });

  return {
    amountCents,

    amount: centsToMoney(amountCents),

    idempotencyKey,

    methods,

    paymentMethod:
      getParentPaymentMethod(methods),

    paymentReference:
      methods.length === 1
        ? methods[0].payment_reference
        : null,

    notes:
      typeof body.notes === "string"
        ? body.notes.trim() || null
        : null,
  };
};

// ==========================================
// PAYMENT BUSINESS RULES
// ==========================================

const assertPaymentAllowed = ({
  outstandingAmount,
  paymentAmount,
  allowPartial,
}) => {
  const outstanding = moneyToCents(
    outstandingAmount
  );

  const payment = moneyToCents(
    paymentAmount,
    { allowZero: false }
  );

  if (outstanding === 0n) {
    fail(
      409,
      "ADMISSION_ALREADY_SETTLED",
      "This admission fee is already settled."
    );
  }

  if (payment > outstanding) {
    fail(
      409,
      "ADMISSION_OVERPAYMENT",
      "Payment cannot exceed the outstanding admission fee."
    );
  }

  if (!allowPartial && payment !== outstanding) {
    fail(
      409,
      "ADMISSION_PARTIAL_PAYMENT_DISABLED",
      "The full outstanding admission fee must be paid."
    );
  }
};

const assertCollectionBranch = (
  context,
  invoiceBranchId
) => {
  const sameBranch =
    String(context.branchId) ===
    String(invoiceBranchId);

  const crossBranchAllowed =
    context.permissions.includes(
      "member_billing.payments.receive"
    );

  if (!sameBranch && !crossBranchAllowed) {
    fail(
      403,
      "ADMISSION_CROSS_BRANCH_DENIED",
      "You do not have permission to collect admission fees for another branch."
    );
  }
};

// Preserve the existing members table ENUM.
// Detailed settlement statuses remain in the ledger.

const compatibilityStatus = (status) => {
  switch (status) {
    case "paid":
    case "settled":
      return "paid";

    case "waived":
      return "waived";

    case "pending":
    case "partially_settled":
      return "pending";

    default:
      throw new Error(
        "Unsupported admission compatibility status."
      );
  }
};

// ==========================================
// RECEIVE ADMISSION PAYMENT
// ==========================================
//
// The caller MUST:
// 1. Authenticate the device and Gym Staff.
// 2. Open a READ COMMITTED database transaction.
// 3. Call this service inside that transaction.
// 4. Write the financial audit record.
// 5. Commit only after all operations succeed.
//
// No HTTP route is enabled in this phase.

const receiveAdmissionPayment = async (
  connection,
  staff,
  memberId,
  body
) => {
  const context = getPaymentContext(
    staff,
    memberId
  );

  const input = validatePaymentRequest(
    body,
    context.permissions
  );

  const {
    organizationId,
    branchId,
    userId,
  } = context;

  // Always lock the member first. All admission
  // financial operations must use this lock order.

  const [members] = await connection.query(
    `SELECT
       id,
       DATE_FORMAT(
         CURRENT_TIMESTAMP,
         '%Y-%m-%d %H:%i:%s'
       ) AS transaction_date
     FROM members
     WHERE organization_id = ?
       AND id = ?
     LIMIT 1
     FOR UPDATE`,
    [
      organizationId,
      context.memberId,
    ]
  );

  if (members.length !== 1) {
    fail(
      404,
      "ADMISSION_MEMBER_NOT_FOUND",
      "Member was not found."
    );
  }

  const [invoices] = await connection.query(
    `SELECT
       id,
       branch_id,
       currency_code,
       status
     FROM member_admission_invoices
     WHERE organization_id = ?
       AND member_id = ?
     LIMIT 1
     FOR UPDATE`,
    [
      organizationId,
      context.memberId,
    ]
  );

  if (invoices.length !== 1) {
    fail(
      409,
      "ADMISSION_INVOICE_REQUIRED",
      "An admission fee invoice is required before receiving payment."
    );
  }

  const invoice = invoices[0];

  assertCollectionBranch(
    context,
    invoice.branch_id
  );

  if (invoice.status !== "issued") {
    fail(
      409,
      "ADMISSION_INVOICE_NOT_ISSUED",
      "This admission invoice cannot receive payments."
    );
  }

  // Check idempotency before checking the balance.
  // A retry after a successful full payment must
  // return the existing receipt, not create another.

  const [existingPayments] =
    await connection.query(
      `SELECT
         id,
         invoice_id,
         payer_member_id,
         branch_id,
         payment_number,
         CAST(amount AS CHAR) AS amount,
         currency_code,
         notes,
         status
       FROM member_admission_payments
       WHERE organization_id = ?
         AND idempotency_key = ?
       LIMIT 1
       FOR UPDATE`,
      [
        organizationId,
        input.idempotencyKey,
      ]
    );

  if (existingPayments.length) {
    const existing = existingPayments[0];

    const sameRequest =
      String(existing.invoice_id) ===
        String(invoice.id) &&

      String(existing.payer_member_id) ===
        String(context.memberId) &&

      String(existing.branch_id) ===
        String(branchId) &&

      existing.currency_code ===
        invoice.currency_code &&

      moneyToCents(existing.amount) ===
        input.amountCents &&

      (existing.notes || null) === input.notes;

    if (!sameRequest) {
      fail(
        409,
        "ADMISSION_IDEMPOTENCY_CONFLICT",
        "This payment request ID has already been used."
      );
    }

    if (existing.status !== "posted") {
      fail(
        409,
        "ADMISSION_PAYMENT_ALREADY_VOIDED",
        "The existing payment has been voided."
      );
    }

    const existingMethods =
      await loadPaymentMethods(
        connection,
        "admission",
        organizationId,
        existing.id
      );

    if (
      !samePaymentMethods(
        existingMethods,
        input.methods
      )
    ) {
      fail(
        409,
        "ADMISSION_IDEMPOTENCY_CONFLICT",
        "The payment methods differ from the original payment."
      );
    }

    return {
      created: false,

      idempotent: true,

      payment_id: String(existing.id),

      payment_number: existing.payment_number,

      amount: existing.amount,

      currency_code: existing.currency_code,

      account: await loadAdmissionAccount(
        connection,
        organizationId,
        context.memberId
      ),
    };
  }

  const previousAccount =
    await loadAdmissionAccount(
      connection,
      organizationId,
      context.memberId
    );

  if (
    previousAccount.invoice_status !== "issued" ||
    String(previousAccount.invoice_id) !==
      String(invoice.id)
  ) {
    fail(
      409,
      "ADMISSION_ACCOUNT_CHANGED",
      "Admission account has changed. Reload and try again."
    );
  }

  const [settingsRows] = await connection.query(
    `SELECT allow_partial_payments
     FROM admission_fee_settings
     WHERE organization_id = ?
     LIMIT 1`,
    [organizationId]
  );

  const allowPartial =
    settingsRows.length === 0 ||
    Number(
      settingsRows[0].allow_partial_payments
    ) === 1;

  assertPaymentAllowed({
    outstandingAmount:
      previousAccount.outstanding_amount,

    paymentAmount: input.amount,

    allowPartial,
  });

  const transactionDate =
    members[0].transaction_date;

  const documentYear = Number(
    transactionDate.substring(0, 4)
  );

  const paymentNumber =
    await nextAdmissionDocumentNumber(
      connection,
      organizationId,
      "payment",
      documentYear
    );

  const [result] = await connection.query(
    `INSERT INTO member_admission_payments (
       organization_id,
       invoice_id,
       payer_member_id,
       branch_id,
       payment_number,
       idempotency_key,
       payment_date,
       amount,
       currency_code,
       payment_method,
       payment_reference,
       status,
       notes,
       received_by_user_id
     )
     VALUES (
       ?, ?, ?, ?, ?, ?, ?,
       ?, ?, ?, ?, 'posted', ?, ?
     )`,
    [
      organizationId,
      invoice.id,
      context.memberId,
      branchId,
      paymentNumber,
      input.idempotencyKey,
      transactionDate,
      input.amount,
      invoice.currency_code,
      input.paymentMethod,
      input.paymentReference,
      input.notes,
      userId,
    ]
  );

  const paymentId = result.insertId;

  await savePaymentMethods(
    connection,
    "admission",
    organizationId,
    paymentId,
    input.methods
  );

  const updatedAccount =
    await loadAdmissionAccount(
      connection,
      organizationId,
      context.memberId
    );

  // Update the compatibility fields without
  // changing the original billed admission amount.

  const memberStatus = compatibilityStatus(
    updatedAccount.payment_status
  );

  await connection.query(
    `UPDATE members
     SET
       admission_fee_status = ?,

       admission_fee_recorded_at = CASE
         WHEN ? IN ('paid', 'waived')
           THEN CURRENT_TIMESTAMP
         ELSE NULL
       END,

       updated_by_user_id = ?

     WHERE organization_id = ?
       AND id = ?`,
    [
      memberStatus,
      memberStatus,
      userId,
      organizationId,
      context.memberId,
    ]
  );

  return {
    created: true,

    idempotent: false,

    payment_id: String(paymentId),

    payment_number: paymentNumber,

    payment_date: transactionDate,

    invoice_id: String(invoice.id),

    member_id: String(context.memberId),

    branch_id: String(branchId),

    amount: input.amount,

    currency_code: invoice.currency_code,

    payment_method: input.paymentMethod,

    payment_methods: input.methods,

    previous_account: previousAccount,

    account: {
      ...updatedAccount,
      legacy_status: memberStatus,
    },
  };
};

const verifySavedAdmissionPayment = async (
  connection,
  staff,
  memberId,
  body,
  account,
  {
    loadMethods = loadPaymentMethods,
  } = {}
) => {
  const context = getPaymentContext(
    staff,
    memberId
  );

  if (
    !context.permissions.includes(
      "admission_fees.view"
    )
  ) {
    fail(
      403,
      "ADMISSION_VIEW_PERMISSION_REQUIRED",
      "Admission account access is required."
    );
  }

  const input = validatePaymentRequest(
    body,
    context.permissions
  );

  if (
    !account ||
    String(account.member_id) !==
      String(context.memberId)
  ) {
    fail(
      404,
      "ADMISSION_MEMBER_NOT_FOUND",
      "Admission account was not found."
    );
  }

  assertCollectionBranch(
    context,
    account.branch_id
  );

  // This operation never inserts, updates,
  // deletes or voids any financial records.

  const [rows] = await connection.query(
    `SELECT
       CAST(id AS CHAR) AS payment_id,

       CAST(invoice_id AS CHAR) AS invoice_id,

       CAST(payer_member_id AS CHAR) AS member_id,

       CAST(branch_id AS CHAR) AS branch_id,

       CAST(amount AS CHAR) AS amount,

       currency_code,

       notes,

       status

     FROM member_admission_payments

     WHERE organization_id = ?
       AND idempotency_key = ?

     LIMIT 2`,

    [
      context.organizationId,
      input.idempotencyKey,
    ]
  );

  if (rows.length === 0) {
    return {
      recovery_status: "not_found",

      idempotency_key:
        input.idempotencyKey,

      payment_id: null,
    };
  }

  if (rows.length !== 1) {
    throw new Error(
      "Duplicate admission payment request identity."
    );
  }

  const payment = rows[0];

  const sameRequest =
    String(payment.invoice_id) ===
      String(account.invoice_id) &&

    String(payment.member_id) ===
      String(context.memberId) &&

    String(payment.branch_id) ===
      String(context.branchId) &&

    payment.currency_code ===
      account.currency_code &&

    moneyToCents(payment.amount) ===
      input.amountCents &&

    (payment.notes || null) ===
      input.notes;

  if (!sameRequest) {
    fail(
      409,
      "ADMISSION_IDEMPOTENCY_CONFLICT",
      "The saved request does not match the existing payment."
    );
  }

  const originalMethods =
    await loadMethods(
      connection,
      "admission",
      context.organizationId,
      payment.payment_id
    );

  if (
    !samePaymentMethods(
      originalMethods,
      input.methods
    )
  ) {
    fail(
      409,
      "ADMISSION_IDEMPOTENCY_CONFLICT",
      "The saved payment methods do not match."
    );
  }

  if (
    !["posted", "voided"].includes(
      payment.status
    )
  ) {
    throw new Error(
      "Unsupported saved admission payment status."
    );
  }

  return {
    recovery_status:
      payment.status,

    idempotency_key:
      input.idempotencyKey,

    payment_id:
      String(payment.payment_id),
  };
};

module.exports = {
  getPaymentContext,
  validatePaymentRequest,
  assertPaymentAllowed,
  assertCollectionBranch,
  compatibilityStatus,
  receiveAdmissionPayment,
  verifySavedAdmissionPayment,
};