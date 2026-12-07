"use strict";

const db = require("../config/db");

const {
  writeAuditLog,
} = require("../services/gymAuditService");

const {
  AdmissionBillingError,
  positiveId,
  moneyToCents,
  loadAdmissionAccount,
} = require("../services/admissionBillingService");

const {
  receiveAdmissionPayment,
  verifySavedAdmissionPayment,
} = require("../services/admissionPaymentService");

const {
  loadSettings,
} = require("./admissionFeeSettingsController");

const {
  loadPaymentMethods,
} = require("../services/paymentMethodService");

const {
  billingReady,
} = require("../services/admissionBillingRollout");

const fail = (statusCode, code, message) => {
  throw new AdmissionBillingError(
    statusCode,
    code,
    message
  );
};

const handleError = (res, error) => {
  if (error instanceof AdmissionBillingError) {
    return res.status(error.statusCode).json({
      success: false,
      code: error.code,
      message: error.message,
    });
  }

  if (error.code === "ER_DUP_ENTRY") {
    return res.status(409).json({
      success: false,
      code: "ADMISSION_REQUEST_CONFLICT",
      message:
        "This request conflicts with an existing admission transaction. Reload the account before retrying.",
    });
  }

  if (
    error.code === "ER_LOCK_DEADLOCK" ||
    error.code === "ER_LOCK_WAIT_TIMEOUT"
  ) {
    return res.status(409).json({
      success: false,
      code: "ADMISSION_TRANSACTION_RETRY",
      message:
        "The account is being updated. Retry using the same payment request ID.",
    });
  }

  console.error(
    "ADMISSION_BILLING_ERROR:",
    error.code || "",
    error.message
  );

  return res.status(500).json({
    success: false,
    code: "ADMISSION_BILLING_FAILED",
    message:
      "Unable to process admission billing. Verify the account before retrying.",
  });
};

// ==========================================
// AUTHENTICATED CONTEXT
// ==========================================

const getContext = (req) => {
  const staff = req.gymStaff;

  const organizationId = positiveId(
    staff?.organizationId
  );

  const branchId = positiveId(
    staff?.branchId
  );

  const userId = positiveId(
    staff?.userId
  );

  const memberId = positiveId(
    req.params.memberId
  );

  if (!organizationId || !branchId || !userId) {
    fail(
      401,
      "ADMISSION_SESSION_REQUIRED",
      "A valid Gym Staff session is required."
    );
  }

  if (!memberId) {
    fail(
      400,
      "INVALID_ADMISSION_MEMBER",
      "A valid member is required."
    );
  }

  const permissions = Array.isArray(staff.permissions)
    ? staff.permissions
    : [];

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
    memberId,
    permissions,
    authorizedBranches,
  };
};

const canCollectCrossBranch = (context) => (
  context.permissions.includes(
    "admission_fees.payments.receive"
  ) &&
  context.permissions.includes(
    "member_billing.payments.receive"
  )
);

const getAuthorizedAccount = async (
  connection,
  context
) => {
  const account = await loadAdmissionAccount(
    connection,
    context.organizationId,
    context.memberId
  );

  if (
    !context.authorizedBranches.has(
      String(account.branch_id)
    ) &&
    !canCollectCrossBranch(context)
  ) {
    fail(
      404,
      "ADMISSION_MEMBER_NOT_FOUND",
      "Member admission account was not found."
    );
  }

  return account;
};

// ==========================================
// ADMISSION ACCOUNT
// ==========================================

const getAdmissionAccount = async (req, res) => {
  let connection;
  let transactionStarted = false;

  try {
    const context = getContext(req);

    connection = await db.getConnection();

    await connection.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"
    );

    await connection.query("START TRANSACTION READ ONLY");

    transactionStarted = true;

    const account = await getAuthorizedAccount(
      connection,
      context
    );

    const invoiceManagement =
      await loadInvoiceManagementState(
        connection,
        context,
        account,
        billingReady
      );

    const settings = await loadSettings(
      connection,
      context.organizationId
    );

    const canCollect =
      context.permissions.includes(
        "admission_fees.payments.receive"
      ) &&
      (
        String(account.branch_id) ===
          String(context.branchId) ||
        canCollectCrossBranch(context)
      );

    const hasOutstanding =
      account.outstanding_amount != null &&
      moneyToCents(
        account.outstanding_amount
      ) > 0n;

    await connection.commit();

    transactionStarted = false;

    return res.json({
      success: true,

      account,

      invoice_management:
        invoiceManagement,

      allow_partial_payments:
        settings.allow_partial_payments,

      billing_ready: billingReady,

      payment_collection_enabled:
        billingReady &&
        canCollect &&
        account.invoice_status === "issued" &&
        hasOutstanding,
    });

  } catch (error) {
    if (connection && transactionStarted) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error(
          "ADMISSION_ACCOUNT_ROLLBACK_ERROR:",
          rollbackError.message
        );
      }
    }

    return handleError(res, error);

  } finally {
    if (connection) {
      connection.release();
    }
  }
};

// ==========================================
// CANONICAL PAYMENT RECEIPT DATA
// ==========================================

const loadAdmissionPayment = async (
  connection,
  organizationId,
  memberId,
  paymentId
) => {
  const [rows] = await connection.query(
    `SELECT
       CAST(p.id AS CHAR) AS payment_id,
       CAST(p.invoice_id AS CHAR) AS invoice_id,
       CAST(p.payer_member_id AS CHAR) AS member_id,
       CAST(p.branch_id AS CHAR) AS branch_id,
       b.name AS branch_name,
       p.payment_number,
       DATE_FORMAT(
         p.payment_date,
         '%Y-%m-%d %H:%i:%s'
       ) AS payment_date,
       CAST(p.amount AS CHAR) AS amount,
       p.currency_code,
       p.payment_method,
       p.payment_reference,
       p.status,
       p.notes,
       p.void_reason,
       DATE_FORMAT(
         p.voided_at,
         '%Y-%m-%d %H:%i:%s'
       ) AS voided_at
     FROM member_admission_payments p
     INNER JOIN branches b
       ON b.organization_id = p.organization_id
      AND b.id = p.branch_id
     WHERE p.organization_id = ?
       AND p.payer_member_id = ?
       AND p.id = ?
     LIMIT 1`,
    [
      organizationId,
      memberId,
      paymentId,
    ]
  );

  if (rows.length !== 1) {
    fail(
      404,
      "ADMISSION_PAYMENT_NOT_FOUND",
      "Admission payment was not found."
    );
  }

  const payment = rows[0];

  const methods = await loadPaymentMethods(
    connection,
    "admission",
    organizationId,
    payment.payment_id
  );

  return {
    ...payment,
    payment_methods: methods,
  };
};

// ==========================================
// GET ADMISSION PAYMENT HISTORY
// ==========================================

const listAdmissionPayments = async (
  req,
  res
) => {
  let connection;
  let transactionStarted = false;

  try {
    const context = getContext(req);

    const limit = req.query.limit == null
      ? 25
      : Number(req.query.limit);

    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 50
    ) {
      fail(
        400,
        "INVALID_ADMISSION_HISTORY_LIMIT",
        "History limit must be between 1 and 50."
      );
    }

    const beforeId =
      req.query.before_id == null
        ? null
        : positiveId(req.query.before_id);

    if (
      req.query.before_id != null &&
      !beforeId
    ) {
      fail(
        400,
        "INVALID_ADMISSION_HISTORY_CURSOR",
        "Invalid payment history cursor."
      );
    }

    connection = await db.getConnection();

    await connection.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"
    );

    await connection.beginTransaction();

    transactionStarted = true;

    const account = await getAuthorizedAccount(
      connection,
      context
    );

    const params = [
      context.organizationId,
      context.memberId,
    ];

    let cursorCondition = "";

    if (beforeId !== null) {
      cursorCondition = "AND id < ?";
      params.push(beforeId);
    }

    params.push(limit + 1);

    const [rows] = await connection.query(
      `SELECT CAST(id AS CHAR) AS payment_id
       FROM member_admission_payments
       WHERE organization_id = ?
         AND payer_member_id = ?
         ${cursorCondition}
       ORDER BY id DESC
       LIMIT ?`,
      params
    );

    const hasMore = rows.length > limit;

    const selectedRows = rows.slice(0, limit);

    const payments = [];

    for (const row of selectedRows) {
      payments.push(
        await loadAdmissionPayment(
          connection,
          context.organizationId,
          context.memberId,
          row.payment_id
        )
      );
    }

    await connection.commit();

    transactionStarted = false;

    return res.json({
      success: true,

      account,

      payments,

      pagination: {
        limit,

        has_more: hasMore,

        next_before_id:
          hasMore && payments.length
            ? payments[payments.length - 1]
                .payment_id
            : null,
      },
    });

  } catch (error) {
    if (connection && transactionStarted) {
      await connection.rollback();
    }

    return handleError(res, error);

  } finally {
    if (connection) {
      connection.release();
    }
  }
};

// ==========================================
// RECEIVE ADMISSION PAYMENT HANDLER
// ==========================================
//
// Dependencies are injectable for unit testing.
// Production uses the real database and services.

const executeAdmissionPayment = async (
  connection,
  req,
  context,
  {
    receive = receiveAdmissionPayment,
    audit = writeAuditLog,
    loadReceipt = loadAdmissionPayment,
  } = {}
) => {
      const result = await receive(
        connection,
        req.gymStaff,
        context.memberId,
        req.body
      );

      // Load the same canonical receipt structure
      // for both new and repeated payment requests.

      const payment = await loadReceipt(
        connection,
        context.organizationId,
        context.memberId,
        result.payment_id
      );

      if (result.created) {
        await audit(
          connection,
          req,
          {
            organizationId:
              context.organizationId,

            branchId:
              context.branchId,

            userId:
              context.userId,
          },
          {
            action:
              "MEMBER_ADMISSION_PAYMENT_RECEIVED",

            entityType:
              "member_admission_payment",

            entityId:
              Number(result.payment_id),

            description:
              "Received admission fee payment " +
              result.payment_number + ".",

            oldValues: {
              outstanding_amount:
                result.previous_account
                  .outstanding_amount,

              payment_status:
                result.previous_account
                  .payment_status,
            },

            newValues: {
              payment_number:
                result.payment_number,

              amount: result.amount,

              currency_code:
                result.currency_code,

              payment_method:
                result.payment_method,

              outstanding_amount:
                result.account
                  .outstanding_amount,

              payment_status:
                result.account
                  .payment_status,
            },

            metadata: {
              member_id: context.memberId,

              invoice_id: result.invoice_id,

              collecting_branch_id:
                context.branchId,
            },
          }
        );
      }

  return { result, payment };
};

const createPaymentHandler = ({
  pool = db,
  receive = receiveAdmissionPayment,
  audit = writeAuditLog,
  loadReceipt = loadAdmissionPayment,
  ready = billingReady,
} = {}) => {
  return async (req, res) => {
    let connection;
    let transactionStarted = false;

    try {
      const context = getContext(req);

      if (
        !context.permissions.includes(
          "admission_fees.payments.receive"
        )
      ) {
        fail(
          403,
          "ADMISSION_PAYMENT_PERMISSION_REQUIRED",
          "You do not have permission to receive admission fees."
        );
      }

      if (!ready) {
        fail(
          409,
          "ADMISSION_BILLING_NOT_READY",
          "Admission payment collection is not enabled yet."
        );
      }

      connection = await pool.getConnection();

      // A fresh consistent read is required after
      // acquiring the member and invoice row locks.

      await connection.query(
        "SET TRANSACTION ISOLATION LEVEL READ COMMITTED"
      );

      await connection.beginTransaction();

      transactionStarted = true;

      const { result, payment } =
        await executeAdmissionPayment(
          connection,
          req,
          context,
          {
            receive,
            audit,
            loadReceipt,
          }
        );

      await connection.commit();

      transactionStarted = false;

      return res.status(
        result.created ? 201 : 200
      ).json({
        success: true,

        message: result.created
          ? "Admission payment received successfully."
          : "Existing admission payment returned.",

        idempotent: !result.created,

        payment,

        account: result.account,
      });

    } catch (error) {
      if (connection && transactionStarted) {
        try {
          await connection.rollback();
        } catch (rollbackError) {
          console.error(
            "ADMISSION_ROLLBACK_ERROR:",
            rollbackError.code || "",
            rollbackError.message
          );
        }
      }

      return handleError(res, error);

    } finally {
      if (connection) {
        connection.release();
      }
    }
  };
};

const {
  verifySavedAdjustment,
} = require("../services/admissionAdjustmentRecoveryService");

const checkSavedAdmissionAdjustment = async (
  req,
  res
) => {
  let connection;
  let started = false;

  try {
    const context = getContext(req);

    if (!context.permissions.includes("admission_fees.view")) {
      fail(
        403,
        "ADMISSION_VIEW_PERMISSION_REQUIRED",
        "Admission account access is required."
      );
    }

    connection = await db.getConnection();

    await connection.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"
    );

    await connection.query("START TRANSACTION READ ONLY");

    started = true;

    const account =
      await getAuthorizedAccount(
        connection,
        context
      );

    const recovery =
      await verifySavedAdjustment(
        connection,
        context,
        req.body,
        account
      );

    await connection.commit();

    started = false;

    return res.json({
      success: true,
      ...recovery,
    });

  } catch (error) {
    if (connection && started) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error(
          "ADMISSION_ADJUSTMENT_RECOVERY_ROLLBACK:",
          rollbackError.message
        );
      }
    }

    return handleError(res, error);

  } finally {
    if (connection) {
      connection.release();
    }
  }
};

const checkSavedAdmissionPayment = async (
  req,
  res
) => {
  let connection;
  let transactionStarted = false;

  try {
    const context = getContext(req);

    if (
      !context.permissions.includes(
        "admission_fees.view"
      ) ||
      !context.permissions.includes(
        "admission_fees.payments.receive"
      )
    ) {
      fail(
        403,
        "ADMISSION_RECOVERY_PERMISSION_REQUIRED",
        "You do not have permission to verify admission payments."
      );
    }

    // Read-only recovery remains available even
    // when admission billing mutations are disabled.

    connection = await db.getConnection();

    await connection.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"
    );

    await connection.query("START TRANSACTION READ ONLY");

    transactionStarted = true;

    const account =
      await getAuthorizedAccount(
        connection,
        context
      );

    const verification =
      await verifySavedAdmissionPayment(
        connection,
        req.gymStaff,
        context.memberId,
        req.body,
        account
      );

    let payment = null;

    if (verification.payment_id !== null) {
      payment = await loadAdmissionPayment(
        connection,
        context.organizationId,
        context.memberId,
        verification.payment_id
      );

      if (
        payment.status !==
          verification.recovery_status ||

        String(payment.branch_id) !==
          String(context.branchId) ||

        String(payment.invoice_id) !==
          String(account.invoice_id)
      ) {
        throw new Error(
          "Saved admission payment verification failed."
        );
      }
    }

    await connection.commit();

    transactionStarted = false;

    return res.json({
      success: true,

      organization_id: String(context.organizationId),
      member_id: String(context.memberId),
      branch_id: String(context.branchId),

      recovery_status:
        verification.recovery_status,

      idempotency_key:
        verification.idempotency_key,

      payment,

      account,
    });

  } catch (error) {
    if (connection && transactionStarted) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error(
          "ADMISSION_RECOVERY_ROLLBACK_ERROR:",
          rollbackError.message
        );
      }
    }

    return handleError(res, error);

  } finally {
    if (connection) {
      connection.release();
    }
  }
};

const postAdmissionPayment =
  createPaymentHandler();


const {
  SPECS: ADJUSTMENT_SPECS,
  performAdmissionAdjustment,
} = require("../services/admissionAdjustmentService");

// ==========================================
// FINANCIAL ADJUSTMENT CONTROLLER
// ==========================================

const createAdjustmentHandler = (
  kind
) => {
  return async (req, res) => {
    let connection;
    let transactionStarted = false;

    try {
      const context = getContext(req);

      const spec = ADJUSTMENT_SPECS[kind];

      if (
        !context.permissions.includes(
          spec.permission
        )
      ) {
        fail(
          403,
          "ADMISSION_ADJUSTMENT_PERMISSION_DENIED",
          "You do not have permission for this operation."
        );
      }

      if (!billingReady) {
        fail(
          409,
          "ADMISSION_BILLING_NOT_READY",
          "Admission billing is not enabled yet."
        );
      }

      const targetId =
        req.params.paymentId ??
        req.params.refundId ??
        req.params.waiverId ??
        null;

      connection = await db.getConnection();

      await connection.query(
        "SET TRANSACTION ISOLATION LEVEL READ COMMITTED"
      );

      await connection.beginTransaction();

      transactionStarted = true;

      const result =
        await performAdmissionAdjustment(
          connection,
          context,
          kind,
          targetId,
          req.body
        );

      if (result.created) {
        await writeAuditLog(
          connection,
          req,
          {
            organizationId:
              context.organizationId,

            branchId:
              context.branchId,

            userId:
              context.userId,
          },
          {
            action: spec.action,

            entityType: spec.entityType,

            entityId:
              Number(result.transaction.id),

            description:
              "Processed admission billing operation: " +
              kind + ".",

            oldValues: {
              outstanding_amount:
                result.previous_account
                  .outstanding_amount,

              payment_status:
                result.previous_account
                  .payment_status,
            },

            newValues: {
              transaction_number:
                result.transaction
                  .transaction_number,

              amount:
                result.transaction.amount,

              status:
                result.transaction.status,

              outstanding_amount:
                result.account
                  .outstanding_amount,

              payment_status:
                result.account
                  .payment_status,

              reason:
                result.transaction.void_reason ||
                result.transaction.reason,
            },

            metadata: {
              member_id: context.memberId,

              invoice_id: result.invoice_id,

              operation: kind,
            },
          }
        );
      }

      await connection.commit();

      transactionStarted = false;

      const statusCode =
        result.created &&
        !kind.startsWith("void_")
          ? 201
          : 200;

      return res.status(statusCode).json({
        success: true,

        idempotent: !result.created,

        transaction: result.transaction,

        account: result.account,
      });

    } catch (error) {
      if (connection && transactionStarted) {
        try {
          await connection.rollback();
        } catch (rollbackError) {
          console.error(
            "ADMISSION_ADJUSTMENT_ROLLBACK_ERROR:",
            rollbackError.message
          );
        }
      }

      return handleError(res, error);

    } finally {
      if (connection) {
        connection.release();
      }
    }
  };
};

const postAdmissionRefund =
  createAdjustmentHandler("refund");

const postAdmissionWaiver =
  createAdjustmentHandler("waiver");

const voidAdmissionPayment =
  createAdjustmentHandler("void_payment");

const voidAdmissionRefund =
  createAdjustmentHandler("void_refund");

const voidAdmissionWaiver =
  createAdjustmentHandler("void_waiver");

// ==========================================
// REFUND AND WAIVER HISTORY
// ==========================================

const listAdmissionAdjustments = async (
  req,
  res
) => {
  try {
    const context = getContext(req);

    const type = req.query.type;

    if (
      type !== "refund" &&
      type !== "waiver"
    ) {
      fail(
        400,
        "INVALID_ADMISSION_HISTORY_TYPE",
        "Select refund or waiver history."
      );
    }

    const limit = req.query.limit == null
      ? 25
      : Number(req.query.limit);

    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 50
    ) {
      fail(
        400,
        "INVALID_ADMISSION_HISTORY_LIMIT",
        "History limit must be between 1 and 50."
      );
    }

    const beforeId =
      req.query.before_id == null
        ? null
        : positiveId(req.query.before_id);

    if (
      req.query.before_id != null &&
      !beforeId
    ) {
      fail(
        400,
        "INVALID_ADMISSION_HISTORY_CURSOR",
        "Invalid history cursor."
      );
    }

    const account = await getAuthorizedAccount(
      db,
      context
    );

    if (!account.invoice_id) {
      return res.json({
        success: true,
        adjustments: [],
        pagination: {
          limit,
          has_more: false,
          next_before_id: null,
        },
      });
    }

    const params = [
      context.organizationId,
      account.invoice_id,
    ];

    const cursor = beforeId !== null
      ? "AND a.id < ?"
      : "";

    if (beforeId !== null) {
      params.push(beforeId);
    }

    params.push(limit + 1);

    const sql = type === "refund"
      ? `
        SELECT
          CAST(a.id AS CHAR) AS id,
          a.refund_number AS transaction_number,
          CAST(a.refund_amount AS CHAR) AS amount,
          a.currency_code,
          CAST(a.payment_id AS CHAR) AS payment_id,
          p.payment_number,
          a.refund_method,
          a.refund_reference,
          a.refund_date AS transaction_date,
          CAST(a.branch_id AS CHAR) AS branch_id,
          b.name AS branch_name,
          a.reason,
          a.status,
          a.void_reason,
          a.voided_at
        FROM member_admission_refunds a
        INNER JOIN member_admission_payments p
          ON p.organization_id = a.organization_id
         AND p.id = a.payment_id
        INNER JOIN branches b
          ON b.organization_id = a.organization_id
         AND b.id = a.branch_id
        WHERE a.organization_id = ?
          AND p.invoice_id = ?
          ${cursor}
        ORDER BY a.id DESC
        LIMIT ?
      `
      : `
        SELECT
          CAST(a.id AS CHAR) AS id,
          a.waiver_number AS transaction_number,
          CAST(a.waiver_amount AS CHAR) AS amount,
          a.currency_code,
          a.waiver_date AS transaction_date,
          CAST(a.branch_id AS CHAR) AS branch_id,
          b.name AS branch_name,
          a.reason,
          a.status,
          a.void_reason,
          a.voided_at
        FROM member_admission_invoice_waivers a
        INNER JOIN branches b
          ON b.organization_id = a.organization_id
         AND b.id = a.branch_id
        WHERE a.organization_id = ?
          AND a.invoice_id = ?
          ${cursor}
        ORDER BY a.id DESC
        LIMIT ?
      `;

    const [rows] = await db.query(
      sql,
      params
    );

    const hasMore = rows.length > limit;

    const adjustments = rows.slice(0, limit);

    return res.json({
      success: true,

      adjustments,

      pagination: {
        limit,

        has_more: hasMore,

        next_before_id:
          hasMore && adjustments.length
            ? adjustments[
                adjustments.length - 1
              ].id
            : null,
      },
    });

  } catch (error) {
    return handleError(res, error);
  }
};


const {
  PERMISSIONS: INVOICE_PERMISSIONS,
  loadInvoiceManagementState,
  manageAdmissionInvoice,
} = require("../services/admissionInvoiceManagementService");

const createInvoiceManagementHandler = (kind) => {
  return async (req, res) => {
    let connection;
    let transactionStarted = false;

    try {
      const context = getContext(req);

      if (
        !context.permissions.includes(
          INVOICE_PERMISSIONS[kind]
        )
      ) {
        fail(
          403,
          "ADMISSION_INVOICE_PERMISSION_DENIED",
          "You do not have permission for this operation."
        );
      }

      if (!billingReady) {
        fail(
          409,
          "ADMISSION_BILLING_NOT_READY",
          "Admission billing is not enabled yet."
        );
      }

      connection = await db.getConnection();

      await connection.query(
        "SET TRANSACTION ISOLATION LEVEL READ COMMITTED"
      );

      await connection.beginTransaction();

      transactionStarted = true;

      const result = await manageAdmissionInvoice(
        connection,
        context,
        kind,
        req.body
      );

      if (result.changed) {
        await writeAuditLog(
          connection,
          req,
          {
            organizationId: context.organizationId,
            branchId: context.branchId,
            userId: context.userId,
          },
          {
            action: kind === "create"
              ? "MEMBER_ADMISSION_INVOICE_ISSUED"
              : "MEMBER_ADMISSION_INVOICE_VOIDED",

            entityType:
              "member_admission_invoice",

            entityId:
              Number(result.invoice_id),

            description:
              "Processed admission invoice: " +
              kind + ".",

            oldValues: {
              billed_amount:
                result.previous_account.billed_amount,

              outstanding_amount:
                result.previous_account.outstanding_amount,

              payment_status:
                result.previous_account.payment_status,
            },

            newValues: {
              invoice_number:
                result.invoice_number,

              billed_amount:
                result.account.billed_amount,

              outstanding_amount:
                result.account.outstanding_amount,

              invoice_status:
                result.account.invoice_status,

              reason: result.reason,
            },

            metadata: {
              member_id: context.memberId,

              branch_id: context.branchId,

              operation: kind,
            },
          }
        );
      }

      await connection.commit();

      transactionStarted = false;

      return res.status(
        kind === "create" && result.changed
          ? 201
          : 200
      ).json({
        success: true,

        idempotent: !result.changed,

        invoice_id: result.invoice_id,

        invoice_number: result.invoice_number,

        account: result.account,
      });

    } catch (error) {
      if (connection && transactionStarted) {
        try {
          await connection.rollback();
        } catch (rollbackError) {
          console.error(
            "ADMISSION_INVOICE_ROLLBACK_ERROR:",
            rollbackError.message
          );
        }
      }

      return handleError(res, error);

    } finally {
      if (connection) {
        connection.release();
      }
    }
  };
};

const postManualAdmissionInvoice =
  createInvoiceManagementHandler("create");

const voidAdmissionInvoice =
  createInvoiceManagementHandler("void");

module.exports = {
  executeAdmissionPayment,
  getAdmissionAccount,
  listAdmissionPayments,
  postAdmissionPayment,
  checkSavedAdmissionPayment,
  checkSavedAdmissionAdjustment,
  createPaymentHandler,
  loadAdmissionPayment,
  postAdmissionRefund,
  postAdmissionWaiver,
  voidAdmissionPayment,
  voidAdmissionRefund,
  voidAdmissionWaiver,
  listAdmissionAdjustments,
  postManualAdmissionInvoice,
  voidAdmissionInvoice,
};