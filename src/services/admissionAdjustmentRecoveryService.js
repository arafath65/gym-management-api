"use strict";

const {
  AdmissionBillingError,
  positiveId,
  moneyToCents,
} = require("./admissionBillingService");

const {
  SPECS,
  validateAdjustment,
} = require("./admissionAdjustmentService");

const {
  PERMISSIONS,
  validateInvoiceRequest,
} = require("./admissionInvoiceManagementService");

const ACTION_PERMISSIONS = Object.freeze({
  create_invoice: PERMISSIONS.create,
  void_invoice: PERMISSIONS.void,

  ...Object.fromEntries(
    Object.entries(SPECS).map(
      ([action, spec]) => [
        action,
        spec.permission,
      ]
    )
  ),
});

const TABLES = Object.freeze({
  payment: {
    table: "member_admission_payments",
    amount: "amount",
  },

  refund: {
    table: "member_admission_refunds",
    amount: "refund_amount",
  },

  waiver: {
    table: "member_admission_invoice_waivers",
    amount: "waiver_amount",
  },
});

const fail = (status, code, message) => {
  throw new AdmissionBillingError(
    status,
    code,
    message
  );
};

const conflict = () => {
  fail(
    409,
    "ADMISSION_RECOVERY_CONFLICT",
    "The existing financial record does not match the saved operation."
  );
};

function validateRecoveryRequest(
  context,
  body
) {
  if (
    !positiveId(context.organizationId) ||
    !positiveId(context.memberId) ||
    !positiveId(context.branchId) ||
    !positiveId(context.userId) ||
    !context.authorizedBranches?.has(
      String(context.branchId)
    )
  ) {
    fail(
      403,
      "ADMISSION_RECOVERY_SCOPE_DENIED",
      "Invalid admission recovery scope."
    );
  }

  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).some(
      key => ![
        "action",
        "target_id",
        "branch_id",
        "request",
      ].includes(key)
    ) ||
    typeof body.action !== "string" ||
    !Object.hasOwn(
      ACTION_PERMISSIONS,
      body.action
    )
  ) {
    fail(
      400,
      "INVALID_ADMISSION_RECOVERY",
      "Invalid saved admission operation."
    );
  }

  const action = body.action;

  if (
    !Array.isArray(context.permissions) ||
    !context.permissions.includes(
      "admission_fees.view"
    ) ||
    !context.permissions.includes(
      ACTION_PERMISSIONS[action]
    ) ||
    String(body.branch_id) !==
      String(context.branchId)
  ) {
    fail(
      403,
      "ADMISSION_RECOVERY_PERMISSION_DENIED",
      "Return to the original branch with the required permissions."
    );
  }

  const invoiceOperation =
    action === "create_invoice" ||
    action === "void_invoice";

  const requiresTarget =
    !invoiceOperation &&
    action !== "waiver";

  let targetId = null;

  if (requiresTarget) {
    if (
      typeof body.target_id !== "string" ||
      !/^[1-9]\d*$/.test(body.target_id) ||
      !positiveId(body.target_id)
    ) {
      fail(
        400,
        "INVALID_ADMISSION_RECOVERY_TARGET",
        "Invalid saved transaction identity."
      );
    }

    targetId = body.target_id;

  } else if (body.target_id != null) {
    fail(
      400,
      "INVALID_ADMISSION_RECOVERY_TARGET",
      "Unexpected saved transaction identity."
    );
  }

  const input = invoiceOperation
    ? validateInvoiceRequest(
        action === "create_invoice"
          ? "create"
          : "void",
        body.request
      )
    : validateAdjustment(
        action,
        body.request
      );

  return {
    action,
    input,
    targetId,
    invoiceOperation,
  };
}

async function verifySavedAdjustment(
  connection,
  context,
  body,
  account
) {
  const config = validateRecoveryRequest(
    context,
    body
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

  const {
    action,
    input,
    targetId,
    invoiceOperation,
  } = config;

  const result = {
    action,

    member_id:
      String(context.memberId),

    organization_id:
      String(context.organizationId),

    branch_id:
      String(context.branchId),

    target_id: targetId,

    idempotency_key:
      input.idempotencyKey ?? null,

    recovery_status: "unresolved",

    record_id: null,

    record_status: null,
  };

  // A missing record must never cause a new
  // transaction or automatic request deletion.

  if (!account.invoice_id) {
    return result;
  }

  let rows;

  if (invoiceOperation) {
    [rows] = await connection.query(
      `SELECT
         CAST(id AS CHAR) AS id,
         branch_id,
         total_amount,
         currency_code,
         source,
         status,
         notes,
         void_reason
       FROM member_admission_invoices
       WHERE organization_id = ?
         AND member_id = ?
         AND id = ?
       LIMIT 2`,
      [
        context.organizationId,
        context.memberId,
        account.invoice_id,
      ]
    );

    if (rows.length === 0) return result;
    if (rows.length !== 1) conflict();

    const row = rows[0];

    if (
      String(row.branch_id) !==
        String(context.branchId) ||
      row.currency_code !==
        account.currency_code ||
      !["issued", "void"].includes(row.status)
    ) {
      conflict();
    }

    if (action === "create_invoice") {
      if (
        row.source !== "manual" ||
        row.currency_code !== input.currency ||
        moneyToCents(row.total_amount) !==
          moneyToCents(input.amount) ||
        row.notes !== input.reason
      ) {
        conflict();
      }

      // An exact original invoice may have
      // subsequently been cancelled.

    } else {
      if (row.status !== "void") {
        return result;
      }

      if (row.void_reason !== input.reason) {
        conflict();
      }
    }

    return {
      ...result,
      recovery_status: "matched",
      record_id: String(row.id),
      record_status: row.status,
    };
  }

  const creating =
    action === "refund" ||
    action === "waiver";

  const type = creating
    ? action
    : action.substring(5);

  const definition = TABLES[type];

  // Only internal allowlisted SQL identifiers
  // are used here. Request values are bound.

  const joins = type === "refund"
    ? `
      INNER JOIN member_admission_payments p
        ON p.organization_id = t.organization_id
       AND p.id = t.payment_id

      INNER JOIN member_admission_invoices i
        ON i.organization_id = p.organization_id
       AND i.id = p.invoice_id
    `
    : `
      INNER JOIN member_admission_invoices i
        ON i.organization_id = t.organization_id
       AND i.id = t.invoice_id
    `;

  const selector = creating
    ? "t.idempotency_key = ?"
    : "t.id = ?";

  [rows] = await connection.query(
    `SELECT t.*
     FROM ${definition.table} t
     ${joins}
     WHERE i.organization_id = ?
       AND i.member_id = ?
       AND i.id = ?
       AND ${selector}
     LIMIT 2`,
    [
      context.organizationId,
      context.memberId,
      account.invoice_id,

      creating
        ? input.idempotencyKey
        : targetId,
    ]
  );

  if (rows.length === 0) return result;
  if (rows.length !== 1) conflict();

  const row = rows[0];

  if (
    String(row.branch_id) !==
      String(context.branchId) ||
    row.currency_code !==
      account.currency_code ||
    !["posted", "voided"].includes(row.status)
  ) {
    conflict();
  }

  if (creating) {
    if (
      moneyToCents(
        row[definition.amount]
      ) !== moneyToCents(input.amount) ||

      row.reason !== input.reason ||

      (
        type === "refund" &&
        (
          String(row.payment_id) !== targetId ||

          row.refund_method !==
            input.refundMethod ||

          (row.refund_reference || null) !==
            input.refundReference
        )
      )
    ) {
      conflict();
    }

  } else {
    if (
      String(row.id) !== targetId
    ) {
      conflict();
    }

    if (row.status !== "voided") {
      return result;
    }

    if (row.void_reason !== input.reason) {
      conflict();
    }
  }

  return {
    ...result,
    recovery_status: "matched",
    record_id: String(row.id),
    record_status: row.status,
  };
}

module.exports = {
  validateRecoveryRequest,
  verifySavedAdjustment,
};