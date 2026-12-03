"use strict";

const {
  AdmissionBillingError,
  positiveId,
  moneyToCents,
  centsToMoney,
  computeAdmissionBalance,
  nextAdmissionDocumentNumber,
  loadAdmissionAccount,
} = require("./admissionBillingService");

const {
  compatibilityStatus,
} = require("./admissionPaymentService");

const SPECS = Object.freeze({
  refund: {
    permission: "admission_fees.refunds.create",
    entityType: "member_admission_refund",
    action: "MEMBER_ADMISSION_REFUND_POSTED",
  },

  waiver: {
    permission: "admission_fees.waivers.create",
    entityType: "member_admission_waiver",
    action: "MEMBER_ADMISSION_WAIVER_POSTED",
  },

  void_payment: {
    permission: "admission_fees.payments.void",
    entityType: "member_admission_payment",
    action: "MEMBER_ADMISSION_PAYMENT_VOIDED",
  },

  void_refund: {
    permission: "admission_fees.refunds.void",
    entityType: "member_admission_refund",
    action: "MEMBER_ADMISSION_REFUND_VOIDED",
  },

  void_waiver: {
    permission: "admission_fees.waivers.void",
    entityType: "member_admission_waiver",
    action: "MEMBER_ADMISSION_WAIVER_VOIDED",
  },
});

const fail = (status, code, message) => {
  throw new AdmissionBillingError(
    status,
    code,
    message
  );
};

const REFUND_METHODS = new Set([
  "original_method",
  "cash",
  "bank_transfer",
  "other",
]);

const TABLES = Object.freeze({
  payment: {
    table: "member_admission_payments",
    amount: "amount",
    number: "payment_number",
  },

  refund: {
    table: "member_admission_refunds",
    amount: "refund_amount",
    number: "refund_number",
  },

  waiver: {
    table: "member_admission_invoice_waivers",
    amount: "waiver_amount",
    number: "waiver_number",
  },
});

const requireSpec = (kind) => {
  if (!Object.hasOwn(SPECS, kind)) {
    fail(
      400,
      "INVALID_ADMISSION_OPERATION",
      "Invalid admission billing operation."
    );
  }

  return SPECS[kind];
};

// ==========================================
// REQUEST VALIDATION
// ==========================================

const validateAdjustment = (kind, body) => {
  requireSpec(kind);

  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body)
  ) {
    fail(
      400,
      "INVALID_ADMISSION_ADJUSTMENT",
      "Invalid adjustment request."
    );
  }

  const creating =
    kind === "refund" || kind === "waiver";

  const allowed = new Set(["reason"]);

  if (creating) {
    allowed.add("amount");
    allowed.add("idempotency_key");
  }

  if (kind === "refund") {
    allowed.add("refund_method");
    allowed.add("refund_reference");
  }

  if (
    Object.keys(body).some(
      key => !allowed.has(key)
    )
  ) {
    fail(
      400,
      "UNSUPPORTED_ADJUSTMENT_FIELDS",
      "Unsupported admission adjustment fields."
    );
  }

  const reason =
    typeof body.reason === "string"
      ? body.reason.trim()
      : "";

  if (!reason || reason.length > 500) {
    fail(
      400,
      "ADJUSTMENT_REASON_REQUIRED",
      "Enter a reason containing up to 500 characters."
    );
  }

  if (!creating) {
    return { reason };
  }

  const amount = centsToMoney(
    moneyToCents(
      body.amount,
      { allowZero: false }
    )
  );

  const key =
    typeof body.idempotency_key === "string"
      ? body.idempotency_key.trim().toLowerCase()
      : "";

  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
      .test(key)
  ) {
    fail(
      400,
      "INVALID_ADJUSTMENT_REQUEST_ID",
      "A valid unique adjustment request ID is required."
    );
  }

  const input = {
    amount,
    reason,
    idempotencyKey: key,
  };

  if (kind === "refund") {
    const method =
      typeof body.refund_method === "string"
        ? body.refund_method.trim().toLowerCase()
        : "";

    if (!REFUND_METHODS.has(method)) {
      fail(
        400,
        "INVALID_ADMISSION_REFUND_METHOD",
        "Select a valid refund method."
      );
    }

    if (
      body.refund_reference != null &&
      (
        typeof body.refund_reference !== "string" ||
        body.refund_reference.length > 120
      )
    ) {
      fail(
        400,
        "INVALID_ADMISSION_REFUND_REFERENCE",
        "Refund reference must not exceed 120 characters."
      );
    }

    input.refundMethod = method;

    input.refundReference =
      typeof body.refund_reference === "string"
        ? body.refund_reference.trim() || null
        : null;
  }

  return input;
};

// ==========================================
// FINANCIAL RULES
// ==========================================

const assertAdjustmentAllowed = ({
  kind,
  account,
  amount,
  paymentAmount = "0.00",
  paymentRefunds = "0.00",
}) => {
  requireSpec(kind);

  const billed = moneyToCents(
    account.billed_amount
  );

  let paid = moneyToCents(
    account.gross_paid_amount
  );

  let refunded = moneyToCents(
    account.refunded_amount
  );

  let waived = moneyToCents(
    account.waived_amount
  );

  const adjustment = moneyToCents(
    amount,
    { allowZero: false }
  );

  const originalPayment = moneyToCents(
    paymentAmount
  );

  const existingRefunds = moneyToCents(
    paymentRefunds
  );

  switch (kind) {
    case "refund":
      if (
        adjustment >
        originalPayment - existingRefunds
      ) {
        fail(
          409,
          "ADMISSION_REFUND_EXCEEDS_PAYMENT",
          "Refund exceeds the remaining refundable payment amount."
        );
      }

      refunded += adjustment;
      break;

    case "waiver":
      if (
        adjustment >
        billed - paid + refunded - waived
      ) {
        fail(
          409,
          "ADMISSION_WAIVER_EXCEEDS_BALANCE",
          "Waiver cannot exceed the outstanding admission fee."
        );
      }

      waived += adjustment;
      break;

    case "void_payment":
      if (existingRefunds > 0n) {
        fail(
          409,
          "ADMISSION_PAYMENT_HAS_REFUNDS",
          "Reverse all posted refunds before voiding this payment."
        );
      }

      paid -= adjustment;
      break;

    case "void_refund":
      refunded -= adjustment;
      break;

    case "void_waiver":
      waived -= adjustment;
      break;
  }

  if (
    paid < 0n ||
    refunded < 0n ||
    waived < 0n ||
    refunded > paid ||
    billed - paid + refunded - waived < 0n
  ) {
    fail(
      409,
      "ADMISSION_ADJUSTMENT_INVALID_BALANCE",
      "This adjustment would create an invalid admission fee balance."
    );
  }

  return computeAdmissionBalance({
    totalAmount: centsToMoney(billed),
    grossPaid: centsToMoney(paid),
    refunded: centsToMoney(refunded),
    waived: centsToMoney(waived),
  });
};

const assertSameBranch = (
  activeBranchId,
  transactionBranchId
) => {
  if (
    String(activeBranchId) !==
    String(transactionBranchId)
  ) {
    fail(
      403,
      "ADMISSION_ADJUSTMENT_BRANCH_DENIED",
      "Switch to the original transaction branch before performing this operation."
    );
  }
};

// ==========================================
// LOAD LOCKED TRANSACTION
// ==========================================

const loadTarget = async (
  connection,
  type,
  organizationId,
  invoiceId,
  targetId
) => {
  let sql;

  if (type === "refund") {
    sql = `
      SELECT
        r.*,
        p.status AS parent_payment_status
      FROM member_admission_refunds r
      INNER JOIN member_admission_payments p
        ON p.organization_id = r.organization_id
       AND p.id = r.payment_id
      WHERE r.organization_id = ?
        AND p.invoice_id = ?
        AND r.id = ?
      LIMIT 1
      FOR UPDATE
    `;
  } else {
    const table = TABLES[type].table;

    sql = `
      SELECT *
      FROM ${table}
      WHERE organization_id = ?
        AND invoice_id = ?
        AND id = ?
      LIMIT 1
      FOR UPDATE
    `;
  }

  const [rows] = await connection.query(
    sql,
    [
      organizationId,
      invoiceId,
      targetId,
    ]
  );

  if (rows.length !== 1) {
    fail(
      404,
      "ADMISSION_TRANSACTION_NOT_FOUND",
      "Admission transaction was not found."
    );
  }

  return rows[0];
};

const loadPostedRefundTotal = async (
  connection,
  organizationId,
  paymentId
) => {
  const [rows] = await connection.query(
    `SELECT CAST(
       COALESCE(SUM(refund_amount), 0)
       AS CHAR
     ) AS amount
     FROM member_admission_refunds
     WHERE organization_id = ?
       AND payment_id = ?
       AND status = 'posted'`,
    [organizationId, paymentId]
  );

  return rows[0].amount;
};

const mapTransaction = (type, row) => ({
  id: String(row.id),

  transaction_type: type,

  transaction_number:
    row[TABLES[type].number],

  amount:
    String(row[TABLES[type].amount]),

  currency_code: row.currency_code,

  branch_id: String(row.branch_id),

  status: row.status,

  reason: row.reason || null,

  void_reason: row.void_reason || null,

  ...(type === "refund" ? {
    payment_id: String(row.payment_id),
    refund_method: row.refund_method,
    refund_reference: row.refund_reference || null,
  } : {}),
});

// ==========================================
// ADMISSION FINANCIAL ADJUSTMENT
// ==========================================
//
// Caller must open a READ COMMITTED transaction.
// All operations lock member first, invoice second.

const performAdmissionAdjustment = async (
  connection,
  context,
  kind,
  targetId,
  body
) => {
  const spec = requireSpec(kind);

  const {
    organizationId,
    branchId,
    userId,
    memberId,
    permissions,
    authorizedBranches,
  } = context;

  if (
    !positiveId(organizationId) ||
    !positiveId(branchId) ||
    !positiveId(userId) ||
    !positiveId(memberId)
  ) {
    fail(
      401,
      "ADMISSION_SESSION_REQUIRED",
      "A valid staff session is required."
    );
  }

  if (
    !Array.isArray(permissions) ||
    !permissions.includes(spec.permission)
  ) {
    fail(
      403,
      "ADMISSION_ADJUSTMENT_PERMISSION_DENIED",
      "You do not have permission for this operation."
    );
  }

  if (
    !authorizedBranches ||
    !authorizedBranches.has(String(branchId))
  ) {
    fail(
      403,
      "ADMISSION_BRANCH_ACCESS_DENIED",
      "The active branch is not authorized."
    );
  }

  const input = validateAdjustment(
    kind,
    body
  );

  const creating =
    kind === "refund" || kind === "waiver";

  if (
    kind !== "waiver" &&
    !positiveId(targetId)
  ) {
    fail(
      400,
      "INVALID_ADMISSION_TRANSACTION_ID",
      "Select a valid admission transaction."
    );
  }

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
    [organizationId, memberId]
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
    [organizationId, memberId]
  );

  if (
    invoices.length !== 1 ||
    invoices[0].status !== "issued"
  ) {
    fail(
      409,
      "ADMISSION_ISSUED_INVOICE_REQUIRED",
      "An issued admission invoice is required."
    );
  }

  const invoice = invoices[0];

  const previousAccount =
    await loadAdmissionAccount(
      connection,
      organizationId,
      memberId
    );

  const type =
    kind === "refund"
      ? "refund"
      : kind === "waiver"
        ? "waiver"
        : kind.substring(5);

  const table = TABLES[type].table;

  let target = null;
  let transaction;
  let expected;
  let amount;

  // ========================================
  // REFUND OR WAIVER CREATION
  // ========================================

  if (creating) {
    let paymentRefunds = "0.00";

    if (kind === "refund") {
      target = await loadTarget(
        connection,
        "payment",
        organizationId,
        invoice.id,
        targetId
      );

      assertSameBranch(
        branchId,
        target.branch_id
      );

      if (target.status !== "posted") {
        fail(
          409,
          "ADMISSION_PAYMENT_NOT_POSTED",
          "Only posted payments can be refunded."
        );
      }
    } else {
      assertSameBranch(
        branchId,
        invoice.branch_id
      );
    }

    const [existingRows] =
      await connection.query(
        `SELECT *
         FROM ${table}
         WHERE organization_id = ?
           AND idempotency_key = ?
         LIMIT 1
         FOR UPDATE`,
        [
          organizationId,
          input.idempotencyKey,
        ]
      );

    if (existingRows.length) {
      const existing = existingRows[0];

      const matchingTarget =
        kind === "refund"
          ? String(existing.payment_id) ===
              String(target.id)
          : String(existing.invoice_id) ===
              String(invoice.id);

      const matchingRefund =
        kind !== "refund" ||
        (
          existing.refund_method ===
            input.refundMethod &&

          (existing.refund_reference || null) ===
            input.refundReference
        );

      if (
        !matchingTarget ||
        !matchingRefund ||
        existing.status !== "posted" ||
        String(existing.branch_id) !==
          String(branchId) ||
        existing.currency_code !==
          invoice.currency_code ||
        moneyToCents(
          existing[TABLES[type].amount]
        ) !== moneyToCents(input.amount) ||
        existing.reason !== input.reason
      ) {
        fail(
          409,
          "ADMISSION_ADJUSTMENT_IDEMPOTENCY_CONFLICT",
          "This adjustment request ID has already been used."
        );
      }

      return {
        created: false,
        transaction: mapTransaction(
          type,
          existing
        ),
        account: previousAccount,
      };
    }

    if (kind === "refund") {
      paymentRefunds =
        await loadPostedRefundTotal(
          connection,
          organizationId,
          target.id
        );
    }

    expected = assertAdjustmentAllowed({
      kind,
      account: previousAccount,
      amount: input.amount,
      paymentAmount:
        target ? target.amount : "0.00",
      paymentRefunds,
    });

    amount = input.amount;

    const date = members[0].transaction_date;

    const documentNumber =
      await nextAdmissionDocumentNumber(
        connection,
        organizationId,
        kind,
        Number(date.substring(0, 4))
      );

    let inserted;

    if (kind === "refund") {
      [inserted] = await connection.query(
        `INSERT INTO member_admission_refunds (
           organization_id,
           payment_id,
           branch_id,
           refund_number,
           idempotency_key,
           refund_amount,
           currency_code,
           refund_method,
           refund_reference,
           refund_date,
           reason,
           status,
           created_by_user_id
         )
         VALUES (
           ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, 'posted', ?
         )`,
        [
          organizationId,
          target.id,
          branchId,
          documentNumber,
          input.idempotencyKey,
          amount,
          invoice.currency_code,
          input.refundMethod,
          input.refundReference,
          date,
          input.reason,
          userId,
        ]
      );
    } else {
      [inserted] = await connection.query(
        `INSERT INTO member_admission_invoice_waivers (
           organization_id,
           invoice_id,
           branch_id,
           waiver_number,
           idempotency_key,
           waiver_amount,
           currency_code,
           waiver_date,
           reason,
           status,
           created_by_user_id
         )
         VALUES (
           ?, ?, ?, ?, ?, ?, ?, ?, ?,
           'posted', ?
         )`,
        [
          organizationId,
          invoice.id,
          branchId,
          documentNumber,
          input.idempotencyKey,
          amount,
          invoice.currency_code,
          date,
          input.reason,
          userId,
        ]
      );
    }

    const createdRow = await loadTarget(
      connection,
      type,
      organizationId,
      invoice.id,
      inserted.insertId
    );

    transaction = mapTransaction(
      type,
      createdRow
    );

  // ========================================
  // VOID AN EXISTING TRANSACTION
  // ========================================

  } else {
    target = await loadTarget(
      connection,
      type,
      organizationId,
      invoice.id,
      targetId
    );

    assertSameBranch(
      branchId,
      target.branch_id
    );

    if (target.status === "voided") {
      if (
        target.void_reason !== input.reason
      ) {
        fail(
          409,
          "ADMISSION_TRANSACTION_ALREADY_VOIDED",
          "This admission transaction has already been voided."
        );
      }

      return {
        created: false,
        transaction: mapTransaction(
          type,
          target
        ),
        account: previousAccount,
      };
    }

    if (target.status !== "posted") {
      fail(
        409,
        "ADMISSION_TRANSACTION_NOT_POSTED",
        "Only posted admission transactions can be reversed."
      );
    }

    if (
      type === "refund" &&
      target.parent_payment_status !== "posted"
    ) {
      fail(
        409,
        "ADMISSION_PARENT_PAYMENT_NOT_POSTED",
        "The original payment is not posted."
      );
    }

    const paymentRefunds =
      type === "payment"
        ? await loadPostedRefundTotal(
            connection,
            organizationId,
            target.id
          )
        : "0.00";

    amount = String(
      target[TABLES[type].amount]
    );

    expected = assertAdjustmentAllowed({
      kind,
      account: previousAccount,
      amount,
      paymentRefunds,
    });

    const [updated] = await connection.query(
      `UPDATE ${table}
       SET
         status = 'voided',
         voided_at = CURRENT_TIMESTAMP,
         voided_by_user_id = ?,
         void_reason = ?
       WHERE organization_id = ?
         AND id = ?
         AND status = 'posted'`,
      [
        userId,
        input.reason,
        organizationId,
        target.id,
      ]
    );

    if (updated.affectedRows !== 1) {
      fail(
        409,
        "ADMISSION_TRANSACTION_CHANGED",
        "Transaction changed. Reload and try again."
      );
    }

    transaction = mapTransaction(
      type,
      {
        ...target,
        status: "voided",
        void_reason: input.reason,
      }
    );
  }

  // ========================================
  // VERIFY THE RESULTING LEDGER
  // ========================================

  const updatedAccount =
    await loadAdmissionAccount(
      connection,
      organizationId,
      memberId
    );

  for (const field of [
    "billed_amount",
    "gross_paid_amount",
    "refunded_amount",
    "net_paid_amount",
    "waived_amount",
    "outstanding_amount",
    "payment_status",
  ]) {
    if (
      updatedAccount[field] !== expected[field]
    ) {
      fail(
        409,
        "ADMISSION_LEDGER_VERIFICATION_FAILED",
        "Admission ledger verification failed. The operation was cancelled."
      );
    }
  }

  const status = compatibilityStatus(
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
      status,
      status,
      userId,
      organizationId,
      memberId,
    ]
  );

  return {
    created: true,

    transaction,

    invoice_id: String(invoice.id),

    previous_account: previousAccount,

    account: {
      ...updatedAccount,
      legacy_status: status,
    },
  };
};

module.exports = {
  SPECS,
  validateAdjustment,
  assertAdjustmentAllowed,
  assertSameBranch,
  performAdmissionAdjustment,
};