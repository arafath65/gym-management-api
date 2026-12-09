"use strict";

const crypto = require("node:crypto");

const db = require("../config/db");

const {
  AdmissionBillingError,
  moneyToCents,
  centsToMoney,
  loadAdmissionAccount,
} = require("../services/admissionBillingService");

const {
  normalizePaymentMethods,
  samePaymentMethods,
} = require("../services/paymentMethodService");

const {
  runCombinedPaymentTransaction,
} = require("../services/combinedPaymentTransactionService");

const {
  executeMembershipPayment,
} = require("./memberMembershipPaymentController");

const {
  executeProgramPayment,
} = require("./memberProgramBillingController");

const {
  executeAdmissionPayment,
} = require("./admissionBillingController");

const {
  assertPaymentAllowed,
} = require("../services/admissionPaymentService");

const {
  billingReady,
} = require("../services/admissionBillingRollout");

const {
  writeAuditLog,
} = require("../services/gymAuditService");

const PAYMENT_TABLES = Object.freeze({
  admission: "member_admission_payments",
  membership: "member_membership_payments",
  program: "member_program_payments",
});

const MAX_CENTS = 999999999999n;

function fail(status, code, message) {
  throw new AdmissionBillingError(
    status,
    code,
    message
  );
}

function positiveId(value) {
  if (!/^[1-9]\d*$/.test(String(value))) {
    return null;
  }

  const id = Number(value);

  return Number.isSafeInteger(id)
    ? id
    : null;
}

function parseCheckoutRequest(req) {
  const staff = req.gymStaff || {};

  const organizationId =
    positiveId(staff.organizationId);

  const branchId =
    positiveId(staff.branchId);

  const userId =
    positiveId(staff.userId);

  const memberId =
    positiveId(req.params?.memberId);

  if (
    !organizationId ||
    !branchId ||
    !userId ||
    !memberId
  ) {
    fail(
      401,
      "COMBINED_SESSION_REQUIRED",
      "A valid staff session and member are required."
    );
  }

  const permissions = Array.isArray(
    staff.permissions
  ) ? staff.permissions : [];

  const authorizedBranches = new Set(
    (Array.isArray(staff.branches)
      ? staff.branches
      : []
    ).map(branch => String(branch.id))
  );

  if (!authorizedBranches.has(String(branchId))) {
    fail(
      403,
      "COMBINED_BRANCH_DENIED",
      "The active branch is not authorized."
    );
  }

  const body = req.body;

  const fields = new Set([
    "category",
    "target_id",
    "branch_id",
    "currency_code",
    "admission_amount",
    "plan_amount",
    "payment_methods",
    "notes",
    "idempotency_key",
  ]);

  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).some(key => !fields.has(key))
  ) {
    fail(
      400,
      "INVALID_COMBINED_REQUEST",
      "Invalid combined payment request."
    );
  }

  if (positiveId(body.branch_id) !== branchId) {
    fail(
      409,
      "COMBINED_BRANCH_CHANGED",
      "Return to the original collection branch."
    );
  }

  const category = body.category;

  if (!["membership", "program"].includes(category)) {
    fail(
      400,
      "INVALID_COMBINED_CATEGORY",
      "Select a membership or fitness program."
    );
  }

  const targetId = positiveId(body.target_id);

  if (!targetId) {
    fail(
      400,
      "INVALID_COMBINED_TARGET",
      "Select a valid membership or program."
    );
  }

  const requiredPermission =
    category === "membership"
      ? "member_billing.payments.receive"
      : "member_program_billing.payments.receive";

  if (!permissions.includes(requiredPermission)) {
    fail(
      403,
      "COMBINED_PAYMENT_PERMISSION_REQUIRED",
      "Payment receiving permission is required."
    );
  }

  const currency = body.currency_code;

  if (
    typeof currency !== "string" ||
    !/^[A-Z]{3}$/.test(currency)
  ) {
    fail(
      400,
      "INVALID_COMBINED_CURRENCY",
      "Select a valid payment currency."
    );
  }

  const admissionCents = moneyToCents(
    body.admission_amount
  );

  const planCents = moneyToCents(
    body.plan_amount,
    { allowZero: false }
  );

  const totalCents =
    admissionCents + planCents;

  if (totalCents > MAX_CENTS) {
    fail(
      400,
      "COMBINED_AMOUNT_TOO_LARGE",
      "The combined amount exceeds the supported limit."
    );
  }

  if (
    admissionCents > 0n &&
    (
      !permissions.includes("admission_fees.view") ||
      !permissions.includes("admission_fees.payments.receive")
    )
  ) {
    fail(
      403,
      "COMBINED_ADMISSION_PERMISSION_REQUIRED",
      "Admission fee collection permission is required."
    );
  }

  const key =
    typeof body.idempotency_key === "string"
      ? body.idempotency_key.trim().toLowerCase()
      : "";

  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      .test(key)
  ) {
    fail(
      400,
      "INVALID_COMBINED_REQUEST_ID",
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
      "INVALID_COMBINED_NOTES",
      "Payment notes must not exceed 500 characters."
    );
  }

  const notes = body.notes?.trim() || null;

  const methods = normalizePaymentMethods({
    methods: body.payment_methods,
    totalCents,
    permissions,
    ErrorClass: AdmissionBillingError,
  });

  // Include all collection details in the immutable
  // request fingerprint, including method order.

  const fingerprint = {
    organizationId,
    branchId,
    memberId,
    category,
    targetId,
    currency,
    admissionAmount: centsToMoney(admissionCents),
    planAmount: centsToMoney(planCents),
    methods,
    notes,
    key,
  };

  const hash = crypto
    .createHash("sha256")
    .update(JSON.stringify(fingerprint))
    .digest("hex");

  return {
    ...fingerprint,
    hash,
    userId,
    permissions,
    authorizedBranches,
    admissionCents,
    planCents,
    totalCents,
  };
}

// ============================================================
// EXACT PAYMENT METHOD ALLOCATION
// ============================================================

function splitCombinedPaymentMethods(
  methods,
  admissionCents,
  planCents
) {
  let remainingAdmission = admissionCents;

  const admission = [];
  const plan = [];

  for (const method of methods) {
    const amount = moneyToCents(
      method.amount,
      { allowZero: false }
    );

    const admissionPart =
      amount < remainingAdmission
        ? amount
        : remainingAdmission;

    const planPart = amount - admissionPart;

    if (admissionPart > 0n) {
      admission.push({
        ...method,
        amount: centsToMoney(admissionPart),
      });

      remainingAdmission -= admissionPart;
    }

    if (planPart > 0n) {
      plan.push({
        ...method,
        amount: centsToMoney(planPart),
      });
    }
  }

  const sum = rows => rows.reduce(
    (total, row) =>
      total + moneyToCents(row.amount),
    0n
  );

  if (
    remainingAdmission !== 0n ||
    sum(admission) !== admissionCents ||
    sum(plan) !== planCents
  ) {
    throw new Error(
      "Combined payment methods do not reconcile."
    );
  }

  return {
    admission,
    plan,
  };
}

// ============================================================
// SERVER-SIDE ADMISSION BALANCE VALIDATION
// ============================================================

function assertAdmissionQuote(account, input) {
  if (
    account.ledger_state === "legacy_pending" ||
    account.ledger_state === "legacy_review_required" ||
    account.outstanding_amount == null
  ) {
    fail(
      409,
      "ADMISSION_ACCOUNT_REVIEW_REQUIRED",
      "Review the member's admission account before collecting payment."
    );
  }

  const outstanding = moneyToCents(
    account.outstanding_amount
  );

  if (outstanding !== input.admissionCents) {
    fail(
      409,
      "COMBINED_ADMISSION_BALANCE_CHANGED",
      "Admission outstanding has changed. Refresh the member account."
    );
  }

  if (outstanding > 0n) {
    if (
      !account.invoice_id ||
      account.invoice_status !== "issued"
    ) {
      fail(
        409,
        "ADMISSION_INVOICE_REQUIRED",
        "An issued admission invoice is required."
      );
    }

    if (account.currency_code !== input.currency) {
      fail(
        409,
        "COMBINED_CURRENCY_MISMATCH",
        "Admission and plan currencies differ. Collect them separately."
      );
    }

    if (
      String(account.branch_id) !== String(input.branchId) &&
      !input.permissions.includes(
        "member_billing.payments.receive"
      )
    ) {
      fail(
        403,
        "COMBINED_ADMISSION_BRANCH_DENIED",
        "Admission collection is not permitted for this branch."
      );
    }
  }
}

// ============================================================
// OPERATION REGISTRY
// ============================================================

async function lockMember(connection, input) {
  const [rows] = await connection.query(
    `SELECT id
     FROM members
     WHERE organization_id = ?
       AND id = ?
     LIMIT 1
     FOR UPDATE`,
    [
      input.organizationId,
      input.memberId,
    ]
  );

  if (rows.length !== 1) {
    fail(
      404,
      "COMBINED_MEMBER_NOT_FOUND",
      "Member was not found."
    );
  }
}

async function loadOperation(
  connection,
  input,
  lock = false
) {
  const [rows] = await connection.query(
    `SELECT
       member_id,
       branch_id,
       request_hash,
       state,
       receipt_json
     FROM member_combined_payment_operations
     WHERE organization_id = ?
       AND operation_key = ?
     LIMIT 1${lock ? " FOR UPDATE" : ""}`,
    [
      input.organizationId,
      input.key,
    ]
  );

  if (!rows.length) {
    return null;
  }

  const operation = rows[0];

  if (
    String(operation.member_id) !== String(input.memberId) ||
    String(operation.branch_id) !== String(input.branchId) ||
    operation.request_hash !== input.hash
  ) {
    fail(
      409,
      "COMBINED_REQUEST_CONFLICT",
      "This request ID belongs to a different payment."
    );
  }

  return operation;
}

async function assertUnusedPaymentKey(
  connection,
  input
) {
  // The table names are fixed internal constants.
  // Never accept a table name from a request.

  for (const table of Object.values(PAYMENT_TABLES)) {
    const [rows] = await connection.query(
      `SELECT id
       FROM ${table}
       WHERE organization_id = ?
         AND idempotency_key = ?
       LIMIT 1`,
      [
        input.organizationId,
        input.key,
      ]
    );

    if (rows.length) {
      fail(
        409,
        "COMBINED_EXISTING_COMPONENT",
        "An existing payment uses this request ID. Review payment history."
      );
    }
  }
}

async function insertOperation(
  connection,
  input,
  state
) {
  await connection.query(
    `INSERT INTO member_combined_payment_operations
     (
       organization_id,
       operation_key,
       member_id,
       branch_id,
       request_hash,
       state
     )
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      input.organizationId,
      input.key,
      input.memberId,
      input.branchId,
      input.hash,
      state,
    ]
  );
}

function baseResponse(input, state) {
  return {
    success: true,

    operation_status: state,

    organization_id: String(input.organizationId),

    member_id: String(input.memberId),

    branch_id: String(input.branchId),

    idempotency_key: input.key,

    category: input.category,

    target_id: String(input.targetId),

    currency_code: input.currency,

    admission_amount: input.admissionAmount,

    plan_amount: input.planAmount,

    total_amount: centsToMoney(input.totalCents),
  };
}

// ============================================================
// COMPONENT RECEIPT VALIDATION
// ============================================================

function verifyComponent(
  payment,
  category,
  input,
  methods
) {
  const isAdmission = category === "admission";

  const paymentId = positiveId(
    isAdmission
      ? payment?.payment_id
      : payment?.id
  );

  const memberId =
    isAdmission
      ? payment?.member_id
      : payment?.payer_member_id;

  const expectedAmount =
    isAdmission
      ? input.admissionCents
      : input.planCents;

  if (
    !paymentId ||
    String(memberId) !== String(input.memberId) ||
    String(payment.branch_id) !== String(input.branchId) ||
    (
      !isAdmission &&
      String(payment.organization_id) !==
        String(input.organizationId)
    ) ||
    payment.currency_code !== input.currency ||
    payment.status !== "posted" ||
    moneyToCents(payment.amount) !== expectedAmount ||
    !samePaymentMethods(
      payment.payment_methods,
      methods
    )
  ) {
    throw new Error(
      "Combined component receipt reconciliation failed."
    );
  }

  if (category === "membership") {
    if (
      !Array.isArray(payment.allocations) ||
      !payment.allocations.length ||
      payment.allocations.some(allocation =>
        String(allocation.membership_id) !==
          String(input.targetId)
      )
    ) {
      throw new Error(
        "Membership receipt allocation identity mismatch."
      );
    }

    const allocated = payment.allocations.reduce(
      (total, allocation) =>
        total + moneyToCents(
          allocation.allocated_amount
        ),
      0n
    );

    if (allocated !== expectedAmount) {
      throw new Error(
        "Membership receipt amount does not reconcile."
      );
    }
  }

  return {
    category,
    payment_id: String(paymentId),
    payment_number: payment.payment_number,
    payment_date: payment.payment_date,
    amount: centsToMoney(expectedAmount),
    currency_code: input.currency,
    payment_methods: methods,
    invoice_id: payment.invoice_id || null,

    ...(category === "membership"
      ? { allocations: payment.allocations }
      : {}),
  };
}

async function verifySavedComponents(
  connection,
  input,
  receipt
) {
  const expected = baseResponse(
    input,
    "committed"
  );

  for (const field of Object.keys(expected)) {
    if (receipt[field] !== expected[field]) {
      throw new Error(
        "Stored combined receipt identity mismatch."
      );
    }
  }

  const expectedCategories = [
    ...(input.admissionCents > 0n
      ? ["admission"]
      : []),

    input.category,
  ];

  const components = receipt.components;

  if (
    !Array.isArray(components) ||
    components.length !== expectedCategories.length
  ) {
    throw new Error(
      "Stored combined receipt components are invalid."
    );
  }

  const statuses = [];

  for (let i = 0; i < components.length; i++) {
    const component = components[i];
    const category = expectedCategories[i];

    if (component.category !== category) {
      throw new Error(
        "Stored combined component category mismatch."
      );
    }

    const table = PAYMENT_TABLES[category];

    const [rows] = await connection.query(
      `SELECT
         id,
         amount,
         currency_code,
         status
       FROM ${table}
       WHERE organization_id = ?
         AND id = ?
         AND idempotency_key = ?
         AND payer_member_id = ?
         AND branch_id = ?
       LIMIT 1`,
      [
        input.organizationId,
        component.payment_id,
        input.key,
        input.memberId,
        input.branchId,
      ]
    );

    if (
      rows.length !== 1 ||
      rows[0].currency_code !== input.currency ||
      moneyToCents(rows[0].amount) !==
        moneyToCents(component.amount) ||
      !["posted", "voided"].includes(rows[0].status)
    ) {
      fail(
        409,
        "COMBINED_RECEIPT_REVIEW_REQUIRED",
        "A saved payment requires financial reconciliation."
      );
    }

    statuses.push({
      category,
      payment_id: component.payment_id,
      status: rows[0].status,
    });
  }

  return statuses;
}

async function operationResponse(
  connection,
  input,
  operation
) {
  if (operation.state === "cancelled") {
    return {
      ...baseResponse(input, "cancelled"),
      idempotent_replay: true,
    };
  }

  if (operation.state !== "committed") {
    fail(
      409,
      "COMBINED_OPERATION_UNRESOLVED",
      "The payment request requires reconciliation."
    );
  }

  const receipt =
    typeof operation.receipt_json === "string"
      ? JSON.parse(operation.receipt_json)
      : operation.receipt_json;

  const statuses = await verifySavedComponents(
    connection,
    input,
    receipt
  );

  return {
    ...receipt,
    component_statuses: statuses,
    idempotent_replay: true,
  };
}

// ============================================================
// REQUEST FOR AN EXISTING PAYMENT WORKER
// ============================================================

function componentRequest(
  req,
  input,
  amount,
  methods
) {
  return Object.assign(
    Object.create(req),
    {
      params: {
        memberId: String(input.memberId),
        membershipId: String(input.targetId),
        assignmentId: String(input.targetId),
      },

      body: {
        amount,
        payment_methods: methods,
        notes: input.notes,
        idempotency_key: input.key,
      },
    }
  );
}

// ============================================================
// ATOMIC CHECKOUT AND CANCELLATION
// ============================================================

async function performCombinedCheckout(
  req,
  {
    pool = db,
    ready = billingReady,
    action = "receive",
    loadAccount = loadAdmissionAccount,
    admissionWorker = executeAdmissionPayment,
    membershipWorker = executeMembershipPayment,
    programWorker = executeProgramPayment,
    audit = writeAuditLog,
  } = {}
) {
  const input = parseCheckoutRequest(req);

  const methods = splitCombinedPaymentMethods(
    input.methods,
    input.admissionCents,
    input.planCents
  );

  let existingResponse = null;

  return runCombinedPaymentTransaction({
    pool,

    admission: async connection => {
      // All new combined operations for one member
      // serialize on the same member row.

      await lockMember(connection, input);

      const existing = await loadOperation(
        connection,
        input,
        true
      );

      if (existing) {
        existingResponse =
          await operationResponse(
            connection,
            input,
            existing
          );

        return null;
      }

      if (action === "receive" && !ready) {
        fail(
          409,
          "COMBINED_PAYMENT_NOT_READY",
          "Combined payment collection is not enabled."
        );
      }

      await assertUnusedPaymentKey(
        connection,
        input
      );

      if (action === "cancel") {
        // The same transaction lock protects
        // cancellation from a delayed payment request.

        await insertOperation(
          connection,
          input,
          "cancelled"
        );

        await audit(
          connection,
          req,
          input,
          {
            action: "COMBINED_PAYMENT_REQUEST_CANCELLED",
            entityType: "combined_payment_operation",
            entityId: null,

            description:
              "Cancelled an unprocessed payment request.",

            metadata: {
              member_id: input.memberId,
              idempotency_key: input.key,
            },
          }
        );

        existingResponse = {
          ...baseResponse(input, "cancelled"),
          idempotent_replay: false,
        };

        return null;
      }

      const account = await loadAccount(
        connection,
        input.organizationId,
        input.memberId
      );

      assertAdmissionQuote(
        account,
        input
      );

      await insertOperation(
        connection,
        input,
        "pending"
      );

      if (input.admissionCents === 0n) {
        return null;
      }

      const result = await admissionWorker(
        connection,

        componentRequest(
          req,
          input,
          input.admissionAmount,
          methods.admission
        ),

        input
      );

      if (
        result.result?.created !== true ||
        moneyToCents(
          result.result.account.outstanding_amount
        ) !== 0n
      ) {
        fail(
          409,
          "COMBINED_ADMISSION_NOT_SETTLED",
          "Admission collection requires reconciliation."
        );
      }

      return verifyComponent(
        result.payment,
        "admission",
        input,
        methods.admission
      );
    },

    plan: async connection => {
      if (existingResponse) {
        return null;
      }

      const worker =
        input.category === "membership"
          ? membershipWorker
          : programWorker;

      const result = await worker(
        connection,

        componentRequest(
          req,
          input,
          input.planAmount,
          methods.plan
        )
      );

      if (
        result.status !== 201 ||
        result.body?.success !== true ||
        result.body?.idempotent_replay !== false
      ) {
        fail(
          409,
          "COMBINED_PLAN_PAYMENT_CONFLICT",
          "Plan payment requires reconciliation."
        );
      }

      return verifyComponent(
        result.body.payment,
        input.category,
        input,
        methods.plan
      );
    },

    verify: async (
      connection,
      admission,
      plan
    ) => {
      if (existingResponse) {
        return existingResponse;
      }

      if (!plan) {
        throw new Error(
          "Combined plan receipt is missing."
        );
      }

      const components = [
        ...(admission ? [admission] : []),
        plan,
      ];

      const total = components.reduce(
        (sum, item) =>
          sum + moneyToCents(item.amount),
        0n
      );

      if (total !== input.totalCents) {
        throw new Error(
          "Combined receipt total does not reconcile."
        );
      }

      const receipt = {
        ...baseResponse(input, "committed"),

        payment_methods: input.methods,

        components,

        notes: input.notes,

        received_by_user_id:
          String(input.userId),
      };

      const [updated] = await connection.query(
        `UPDATE member_combined_payment_operations
         SET state = 'committed',
             receipt_json = ?
         WHERE organization_id = ?
           AND operation_key = ?
           AND request_hash = ?
           AND state = 'pending'`,
        [
          JSON.stringify(receipt),
          input.organizationId,
          input.key,
          input.hash,
        ]
      );

      if (updated.affectedRows !== 1) {
        throw new Error(
          "Unable to finalize combined payment request."
        );
      }

      await audit(
        connection,
        req,
        input,
        {
          action: "COMBINED_PAYMENT_RECEIVED",

          entityType: "combined_payment_operation",

          entityId: null,

          description:
            "Received combined member payment.",

          newValues: {
            currency_code: input.currency,
            total_amount: receipt.total_amount,
            admission_amount: input.admissionAmount,
            plan_amount: input.planAmount,
          },

          metadata: {
            member_id: input.memberId,
            idempotency_key: input.key,

            components: components.map(item => ({
              category: item.category,
              payment_id: item.payment_id,
              payment_number: item.payment_number,
            })),
          },
        }
      );

      const statuses = await verifySavedComponents(
        connection,
        input,
        receipt
      );

      return {
        ...receipt,
        component_statuses: statuses,
        idempotent_replay: false,
      };
    },
  });
}

// ============================================================
// READ-ONLY SAVED REQUEST VERIFICATION
// ============================================================

async function checkCombinedCheckout(
  req,
  {
    pool = db,
  } = {}
) {
  const input = parseCheckoutRequest(req);

  const connection =
    await pool.getConnection();

  let started = false;

  try {
    await connection.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"
    );

    await connection.query(
      "START TRANSACTION READ ONLY"
    );

    started = true;

    const operation = await loadOperation(
      connection,
      input
    );

    const result = operation
      ? await operationResponse(
          connection,
          input,
          operation
        )

      : baseResponse(
          input,
          "unresolved"
        );

    await connection.commit();

    started = false;

    return result;

  } catch (error) {
    if (started) {
      await connection.rollback();
    }

    throw error;

  } finally {
    connection.release();
  }
}

// ============================================================
// HTTP CONTROLLERS
// ============================================================

function sendError(res, error) {
  if (
    Number.isInteger(error.statusCode) &&
    error.statusCode >= 400 &&
    error.statusCode < 500
  ) {
    return res.status(error.statusCode).json({
      success: false,

      code: error.code,

      message: error.message,
    });
  }

  if (error.code === "ER_DUP_ENTRY") {
    return res.status(409).json({
      success: false,

      code: "COMBINED_REQUEST_CONFLICT",

      message:
        "The payment request already exists. Check its saved status.",
    });
  }

  console.error(
    "COMBINED_CHECKOUT_FAILED:",
    error.code || "",
    error.message
  );

  return res.status(500).json({
    success: false,

    code: "COMBINED_CHECKOUT_FAILED",

    message:
      "Unable to confirm the combined payment. Check the saved request before retrying.",
  });
}

async function receiveCombinedPayment(req, res) {
  try {
    const result = await performCombinedCheckout(req);

    if (result.operation_status === "cancelled") {
      return res.status(409).json({
        ...result,

        success: false,

        code: "COMBINED_REQUEST_CANCELLED",

        message:
          "This saved payment request was permanently cancelled.",
      });
    }

    return res.status(
      result.idempotent_replay ? 200 : 201
    ).json(result);

  } catch (error) {
    return sendError(res, error);
  }
}

async function checkSavedCombinedPayment(req, res) {
  try {
    return res.json(
      await checkCombinedCheckout(req)
    );

  } catch (error) {
    return sendError(res, error);
  }
}

async function cancelSavedCombinedPayment(req, res) {
  try {
    return res.json(
      await performCombinedCheckout(
        req,
        {
          action: "cancel",
        }
      )
    );

  } catch (error) {
    return sendError(res, error);
  }
}


const checkoutPermissions = Object.freeze({
  admission: "admission_fees.payments.receive",
  membership: "member_billing.payments.receive",
  program: "member_program_billing.payments.receive",
});

function parseMemberCheckout(req) {
  const staff = req.gymStaff || {};
  const organizationId = positiveId(staff.organizationId);
  const branchId = positiveId(staff.branchId);
  const userId = positiveId(staff.userId);
  const memberId = positiveId(req.params?.memberId);
  if (!organizationId || !branchId || !userId || !memberId) {
    fail(401, "CHECKOUT_SESSION_REQUIRED", "A valid active branch and staff session are required.");
  }
  if (!(Array.isArray(staff.branches) && staff.branches.some(item => positiveId(item.id) === branchId))) {
    fail(403, "CHECKOUT_BRANCH_DENIED", "This branch is not authorized.");
  }
  const body = req.body;
  if (!body || positiveId(body.branch_id) !== branchId) {
    fail(409, "CHECKOUT_BRANCH_CHANGED", "Return to the original collection branch.");
  }
  const currency = body.currency_code;
  const key = body.idempotency_key;
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency) ||
      typeof key !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(key) ||
      !Array.isArray(body.items) || body.items.length < 1 || body.items.length > 50 ||
      (body.notes != null && (typeof body.notes !== "string" || body.notes.length > 500))) {
    fail(400, "INVALID_CHECKOUT", "Invalid currency, payment items, request ID or notes.");
  }
  const permissions = Array.isArray(staff.permissions) ? staff.permissions : [];
  const seen = new Set();
  const items = body.items.map(row => {
    const category = row?.category;
    const targetId = positiveId(row?.target_id);
    if (!Object.hasOwn(checkoutPermissions, category) || !targetId ||
        seen.has(category === "admission" ? category : [category, targetId].join(":"))) {
      fail(400, "INVALID_CHECKOUT_ITEM", "Select each invoice, membership or program only once.");
    }
    if (!permissions.includes(checkoutPermissions[category]) ||
        (category === "admission" && !permissions.includes("admission_fees.view"))) {
      fail(403, "CHECKOUT_PERMISSION_DENIED", "Payment permission is required for each selected item.");
    }
    seen.add(category === "admission" ? category : [category, targetId].join(":"));
    const cents = moneyToCents(row.amount, { allowZero: false });
    return { category, targetId, cents, amount: centsToMoney(cents) };
  }).sort((a, b) => a.category.localeCompare(b.category) || a.targetId - b.targetId);
  const total = items.reduce((sum, row) => sum + row.cents, 0n);
  if (total > MAX_CENTS) fail(400, "CHECKOUT_TOTAL_LIMIT", "Payment total exceeds the supported limit.");
  const methods = normalizePaymentMethods({methods: body.payment_methods, totalCents: total, permissions, ErrorClass: AdmissionBillingError});
  const notes = body.notes?.trim() || null;
  const hash = crypto.createHash("sha256").update(JSON.stringify([
    "member-checkout-v2", organizationId, memberId, branchId, userId, currency,
    items.map(row => [row.category, row.targetId, row.amount]), methods, notes,
  ])).digest("hex");
  return { organizationId, branchId, userId, memberId, currency, key, items, total, methods, notes, hash, permissions };
}

function checkoutChildKey(key, line) {
  const bytes = crypto.createHash("sha256").update(
    ["gym-checkout-v2", key, line.category, line.targetId].join(":")
  ).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function checkoutMethodGroups(input) {
  let remaining = input.methods.map(method => ({ ...method }));
  let remainingTotal = input.total;
  return input.items.map(line => {
    const split = splitCombinedPaymentMethods(remaining, line.cents, remainingTotal - line.cents);
    remaining = split.plan;
    remainingTotal -= line.cents;
    return split.admission;
  });
}

function memberCheckoutResponse(input, state) {
  return {
    success: true, operation_status: state,
    organization_id: String(input.organizationId), member_id: String(input.memberId),
    branch_id: String(input.branchId), idempotency_key: input.key,
    currency_code: input.currency, total_amount: centsToMoney(input.total),
  };
}

async function validateMemberCheckoutReceipt(connection, input, receipt) {
  const expected = memberCheckoutResponse(input, "committed");
  if (!receipt || Object.keys(expected).some(key => receipt[key] !== expected[key]) ||
      !Array.isArray(receipt.components) || receipt.components.length !== input.items.length ||
      !samePaymentMethods(receipt.payment_methods, input.methods)) {
    throw new Error("Stored checkout identity mismatch.");
  }
  const groups = checkoutMethodGroups(input);
  const statuses = [];
  for (const [index, item] of input.items.entries()) {
    const component = receipt.components[index];
    if (component.category !== item.category || String(component.target_id) !== String(item.targetId) ||
        component.amount !== item.amount || component.currency_code !== input.currency ||
        !samePaymentMethods(component.payment_methods, groups[index])) {
      throw new Error("Stored checkout line mismatch.");
    }
    const [rows] = await connection.query(
      "SELECT amount, currency_code, status FROM " + PAYMENT_TABLES[item.category] +
      " WHERE organization_id = ? AND id = ? AND idempotency_key = ? AND payer_member_id = ? AND branch_id = ? LIMIT 1",
      [input.organizationId, component.payment_id, checkoutChildKey(input.key, item), input.memberId, input.branchId],
    );
    if (rows.length !== 1 || rows[0].currency_code !== input.currency ||
        moneyToCents(rows[0].amount) !== item.cents || !["posted", "voided"].includes(rows[0].status)) {
      fail(409, "CHECKOUT_REVIEW_REQUIRED", "A saved payment requires reconciliation.");
    }
    statuses.push({category: item.category, payment_id: component.payment_id, status: rows[0].status});
  }
  return statuses;
}

async function processMemberCheckout(req, {
  action = "receive", pool = db, enabled = process.env.GYM_MEMBER_CHECKOUT_V2 === "true",
  admissionReady = billingReady, loadAccount = loadAdmissionAccount, audit = writeAuditLog,
  workers = { admission: executeAdmissionPayment, membership: executeMembershipPayment, program: executeProgramPayment },
} = {}) {
  const input = parseMemberCheckout(req);
  if (!enabled) fail(409, "CHECKOUT_NOT_ENABLED", "Combined checkout is not enabled.");
  const methodGroups = checkoutMethodGroups(input);
  return runCombinedPaymentTransaction({
    pool,
    admission: async connection => {
      await lockMember(connection, input);
      const existing = await loadOperation(connection, input, true);
      if (existing?.state === "cancelled") return memberCheckoutResponse(input, "cancelled");
      if (existing?.state === "committed") {
        const receipt = typeof existing.receipt_json === "string" ? JSON.parse(existing.receipt_json) : existing.receipt_json;
        return {...receipt, component_statuses: await validateMemberCheckoutReceipt(connection, input, receipt), idempotent_replay: true};
      }
      if (existing) fail(409, "CHECKOUT_REVIEW_REQUIRED", "This request requires reconciliation.");
      if (action === "check") return memberCheckoutResponse(input, "unresolved");
      if (action === "cancel") {
        await insertOperation(connection, input, "cancelled");
        await audit(connection, req, input, {
          action: "COMBINED_PAYMENT_REQUEST_CANCELLED", entityType: "combined_payment_operation",
          entityId: null, description: "Cancelled an unprocessed checkout request.",
          metadata: {member_id: input.memberId, idempotency_key: input.key},
        });
        return memberCheckoutResponse(input, "cancelled");
      }
      const admission = input.items.find(row => row.category === "admission");
      const hasPlan = input.items.some(row => row.category !== "admission");
      if (admissionReady && hasPlan) {
        const account = await loadAccount(connection, input.organizationId, input.memberId);
        assertAdmissionQuote(account, {...input, admissionCents: admission?.cents ?? 0n});
      }

      if (admission && !admissionReady) {
        fail(409, "CHECKOUT_ADMISSION_DISABLED", "Admission billing is not enabled.");
      }
      if (admission) {
        const account = await loadAccount(connection, input.organizationId, input.memberId);
        if (String(account.invoice_id) !== String(admission.targetId) ||
            account.invoice_status !== "issued" || account.currency_code !== input.currency ||
            account.outstanding_amount == null ||
            ["legacy_pending", "legacy_review_required"].includes(account.ledger_state)) {
          fail(409, "CHECKOUT_ADMISSION_CHANGED", "Refresh the admission invoice before collecting payment.");
        }
        assertPaymentAllowed({ outstandingAmount: account.outstanding_amount, paymentAmount: admission.amount });
      }
      await insertOperation(connection, input, "pending");
      return null;
    },
    plan: async (connection) => {
      const components = [];
      for (const [index, line] of input.items.entries()) {
        const child = {...input, targetId: line.targetId, key: checkoutChildKey(input.key, line),
          admissionCents: line.cents, planCents: line.cents};
        const childRequest = componentRequest(req, child, line.amount, methodGroups[index]);
        // Admission expects checkout context. Plan workers must prepare their own request.
        const result = line.category === "admission"
          ? await workers.admission(connection, childRequest, child)
          : await workers[line.category](connection, childRequest);
        const isAdmission = line.category === "admission";
        if (isAdmission ? result.result?.created !== true
                        : result.status !== 201 || result.body?.success !== true || result.body?.idempotent_replay !== false) {
          fail(409, "CHECKOUT_ITEM_CONFLICT", "A selected due could not be collected. Nothing was posted.");
        }
        const payment = isAdmission ? result.payment : result.body.payment;
        const component = verifyComponent(payment, line.category, child, methodGroups[index]);
        if ((isAdmission && String(component.invoice_id) !== String(line.targetId)) ||
            (line.category === "program" &&
              (String(result.body.invoice?.assignment_id) !== String(line.targetId) ||
               String(result.body.invoice?.id) !== String(payment.invoice_id)))) {
          throw new Error("Admission receipt invoice mismatch.");
        }
        components.push({...component, target_id: String(line.targetId)});
      }
      return components;
    },
    verify: async (connection, existing, components) => {
      if (existing) return existing;
      const receipt = {...memberCheckoutResponse(input, "committed"), payment_methods: input.methods, components};
      const statuses = await validateMemberCheckoutReceipt(connection, input, receipt);
      const [updated] = await connection.query(
        "UPDATE member_combined_payment_operations SET state = 'committed', receipt_json = ? WHERE organization_id = ? AND operation_key = ? AND request_hash = ? AND state = 'pending'",
        [JSON.stringify(receipt), input.organizationId, input.key, input.hash],
      );
      if (updated.affectedRows !== 1) throw new Error("Could not finalize checkout.");
      await audit(connection, req, input, {
        action: "COMBINED_PAYMENT_RECEIVED", entityType: "combined_payment_operation",
        entityId: null, description: "Received member checkout payment.",
        metadata: {member_id: input.memberId, idempotency_key: input.key, total_amount: receipt.total_amount,
          components: components.map(({category, target_id, payment_id}) => ({category, target_id, payment_id}))},
      });
      return {...receipt, component_statuses: statuses, idempotent_replay: false};
    },
    skipPlanAfterAdmissionResult: true,
  });
}

function memberCheckoutHandler(action) {
  return async (req, res) => {
    try {
      const outcome = await processMemberCheckout(req, {action});
      if (action === "receive" && outcome.operation_status === "cancelled") {
        return res.status(409).json({...outcome, success: false, message: "This request was cancelled."});
      }
      return res.status(action === "receive" && !outcome.idempotent_replay ? 201 : 200).json(outcome);
    } catch (error) {
      return sendError(res, error);
    }
  };
}

module.exports = {
  memberCheckoutHandler,
  parseMemberCheckout,
  processMemberCheckout,
  checkoutMethodGroups,
  parseCheckoutRequest,
  splitCombinedPaymentMethods,
  assertAdmissionQuote,
  verifyComponent,
  performCombinedCheckout,
  checkCombinedCheckout,
  receiveCombinedPayment,
  checkSavedCombinedPayment,
  cancelSavedCombinedPayment,
};