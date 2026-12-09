"use strict";

const db = require("../config/db");

const {
  billingReady,
} = require("../services/admissionBillingRollout");

const {
  writeAuditLog,
} = require("../services/gymAuditService");

class AdmissionSettingsError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const positiveId = (value) => {
  const id = Number(value);

  return Number.isSafeInteger(id) && id > 0
    ? id
    : null;
};

const getContext = (req) => {
  const context = {
    organizationId: positiveId(
      req.gymStaff?.organizationId
    ),

    branchId: positiveId(
      req.gymStaff?.branchId
    ),

    userId: positiveId(
      req.gymStaff?.userId
    ),
  };

  if (
    !context.organizationId ||
    !context.branchId ||
    !context.userId
  ) {
    throw new AdmissionSettingsError(
      401,
      "ADMISSION_SESSION_REQUIRED",
      "A valid Gym Staff session is required."
    );
  }

  return context;
};

const defaultSettings = () => ({
  is_enabled: false,
  default_amount: "0.00",
  currency_code: "LKR",
  allow_partial_payments: false,
  configured: false,
});

const mapSettings = (row) => {
  if (!row) {
    return defaultSettings();
  }

  return {
    is_enabled: Number(row.is_enabled) === 1,

    default_amount: String(row.default_amount),

    currency_code: row.currency_code,

    // Keep the compatibility field but never advertise installments.
    allow_partial_payments: false,

    configured: true,
  };
};

const loadSettings = async (
  connection,
  organizationId,
  lock = false
) => {
  const [rows] = await connection.query(
    `SELECT
       is_enabled,
       default_amount,
       currency_code
     FROM admission_fee_settings
     WHERE organization_id = ?
     LIMIT 1
     ${lock ? "FOR UPDATE" : ""}`,
    [organizationId]
  );

  return mapSettings(rows[0]);
};

const normalizeMoney = (value) => {
  if (
    typeof value !== "string" &&
    typeof value !== "number"
  ) {
    return null;
  }

  const raw = String(value).trim();

  // DECIMAL(12,2): up to ten whole-number digits.
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(raw)) {
    return null;
  }

  const [whole, decimal = ""] = raw.split(".");

  const normalizedWhole =
    whole.replace(/^0+(?=\d)/, "");

  return (
    normalizedWhole +
    "." +
    decimal.padEnd(2, "0")
  );
};

const validateSettings = (body) => {
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body)
  ) {
    throw new AdmissionSettingsError(
      400,
      "INVALID_ADMISSION_SETTINGS",
      "Request body must be a valid object."
    );
  }

  const allowed = new Set([
    "is_enabled",
    "default_amount",
    "currency_code",
    "allow_partial_payments",
  ]);

  const unknown = Object.keys(body).filter(
    (key) => !allowed.has(key)
  );

  if (unknown.length) {
    throw new AdmissionSettingsError(
      400,
      "UNSUPPORTED_ADMISSION_SETTINGS",
      "Unsupported field(s): " + unknown.join(", ")
    );
  }

  if (typeof body.is_enabled !== "boolean") {
    throw new AdmissionSettingsError(
      400,
      "INVALID_ADMISSION_ENABLED",
      "is_enabled must be true or false."
    );
  }

  if (
    body.allow_partial_payments !== undefined &&
    typeof body.allow_partial_payments !== "boolean"
  ) {
    throw new AdmissionSettingsError(
      400,
      "INVALID_PARTIAL_PAYMENT_SETTING",
      "allow_partial_payments must be true or false."
    );
  }

  const amount = normalizeMoney(
    body.default_amount
  );

  if (amount === null) {
    throw new AdmissionSettingsError(
      400,
      "INVALID_ADMISSION_AMOUNT",
      "Enter a valid non-negative admission fee."
    );
  }

  const currency =
    typeof body.currency_code === "string"
      ? body.currency_code.trim().toUpperCase()
      : "";

  const supportedCurrencies = new Set([
    "LKR",
    "USD",
    "SAR",
  ]);

  if (!supportedCurrencies.has(currency)) {
    throw new AdmissionSettingsError(
      400,
      "INVALID_ADMISSION_CURRENCY",
      "Select a supported currency."
    );
  }

  if (body.is_enabled && amount === "0.00") {
    throw new AdmissionSettingsError(
      400,
      "ADMISSION_AMOUNT_REQUIRED",
      "An enabled admission fee must be greater than zero."
    );
  }

  // Temporary rollout protection.
  // Remove only after the invoice and registration
  // integration is completed and verified.

  if (body.is_enabled && !billingReady) {
    throw new AdmissionSettingsError(
      409,
      "ADMISSION_BILLING_NOT_READY",
      "Admission billing cannot be enabled until ledger integration is completed."
    );
  }

  return {
    is_enabled: body.is_enabled,
    default_amount: amount,
    currency_code: currency,
    // Older clients may still send this field; the current policy is full-only.
    allow_partial_payments: false,
  };
};

const handleError = (res, error) => {
  if (error instanceof AdmissionSettingsError) {
    return res.status(error.statusCode).json({
      success: false,
      code: error.code,
      message: error.message,
    });
  }

  console.error(
    "ADMISSION_FEE_SETTINGS_ERROR:",
    error.code || "",
    error.message
  );

  return res.status(500).json({
    success: false,
    code: "ADMISSION_SETTINGS_FAILED",
    message: "Unable to process admission fee settings.",
  });
};

// ==========================================
// GET ADMISSION FEE SETTINGS
// ==========================================

const getAdmissionFeeSettings = async (
  req,
  res
) => {
  try {
    const context = getContext(req);

    const settings = await loadSettings(
      db,
      context.organizationId
    );

    return res.json({
      success: true,
      settings,
      billing_ready: billingReady,
    });

  } catch (error) {
    return handleError(res, error);
  }
};

// ==========================================
// UPDATE ADMISSION FEE SETTINGS
// ==========================================

const updateAdmissionFeeSettings = async (
  req,
  res
) => {
  let connection;
  let transactionStarted = false;

  try {
    const context = getContext(req);

    const nextSettings = validateSettings(req.body);

    connection = await db.getConnection();

    await connection.beginTransaction();

    transactionStarted = true;

    // Lock the organization to serialize concurrent
    // settings creation and configuration changes.

    const [organizations] = await connection.query(
      `SELECT id
       FROM organizations
       WHERE id = ?
       LIMIT 1
       FOR UPDATE`,
      [context.organizationId]
    );

    if (organizations.length !== 1) {
      throw new AdmissionSettingsError(
        404,
        "ORGANIZATION_NOT_FOUND",
        "Organization was not found."
      );
    }

    const oldSettings = await loadSettings(
      connection,
      context.organizationId,
      true
    );

    if (oldSettings.configured) {
      await connection.query(
        `UPDATE admission_fee_settings
         SET
           is_enabled = ?,
           default_amount = ?,
           currency_code = ?,
           allow_partial_payments = ?,
           updated_by_user_id = ?
         WHERE organization_id = ?`,
        [
          nextSettings.is_enabled ? 1 : 0,
          nextSettings.default_amount,
          nextSettings.currency_code,
          nextSettings.allow_partial_payments ? 1 : 0,
          context.userId,
          context.organizationId,
        ]
      );
    } else {
      await connection.query(
        `INSERT INTO admission_fee_settings (
           organization_id,
           is_enabled,
           default_amount,
           currency_code,
           allow_partial_payments,
           updated_by_user_id
         )
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          context.organizationId,
          nextSettings.is_enabled ? 1 : 0,
          nextSettings.default_amount,
          nextSettings.currency_code,
          nextSettings.allow_partial_payments ? 1 : 0,
          context.userId,
        ]
      );
    }

    const savedSettings = await loadSettings(
      connection,
      context.organizationId
    );

    await writeAuditLog(
      connection,
      req,
      context,
      {
        action: oldSettings.configured
          ? "ADMISSION_FEE_SETTINGS_UPDATED"
          : "ADMISSION_FEE_SETTINGS_CREATED",

        entityType: "admission_fee_settings",

        entityId: context.organizationId,

        description:
          "Updated organization admission fee settings.",

        oldValues: oldSettings,

        newValues: savedSettings,

        metadata: {
          settings_scope: "organization",
          billing_ready: billingReady,
        },
      }
    );

    await connection.commit();

    transactionStarted = false;

    return res.json({
      success: true,
      message: "Admission fee settings saved.",
      settings: savedSettings,
      billing_ready: billingReady,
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

const getAdmissionRegistrationConfig = async (
  req,
  res
) => {
  try {
    const context = getContext(req);

    const settings = await loadSettings(
      db,
      context.organizationId
    );

    const permissions =
      req.gymStaff?.permissions || [];

    const canAssignCustomFee =
      permissions.includes(
        "admission_fees.invoices.create"
      );

    const canWaiveFee =
      permissions.includes(
        "admission_fees.waivers.create"
      );

    const modes = [];

    if (billingReady && settings.is_enabled) {
      modes.push("default");
    }

    if (canAssignCustomFee) {
      modes.push("custom");
    }

    if (!settings.is_enabled) {
      modes.push("none");
    }

    return res.json({
      success: true,

      billing_ready: billingReady,

      admission_fee_enabled:
        settings.is_enabled,

      default_amount:
        settings.default_amount,

      currency_code:
        settings.currency_code,

      allow_partial_payments:
        settings.allow_partial_payments,

      allowed_modes: modes,

      can_assign_custom_fee:
        canAssignCustomFee,

      can_waive_fee:
        billingReady && canWaiveFee,
    });

  } catch (error) {
    return handleError(res, error);
  }
};

module.exports = {
  getAdmissionFeeSettings,
  updateAdmissionFeeSettings,
  getAdmissionRegistrationConfig,
  loadSettings,
};