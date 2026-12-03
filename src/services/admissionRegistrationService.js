"use strict";

const {
  AdmissionBillingError,
  moneyToCents,
} = require("./admissionBillingService");

const fail = (status, code, message) => {
  throw new AdmissionBillingError(
    status,
    code,
    message
  );
};

const SUPPORTED_CURRENCIES = new Set([
  "LKR",
  "USD",
  "SAR",
]);

const validateRegistrationAdmission = ({
  mode,
  amount,
  currency,
  settings,
  permissions,
  ready,
}) => {
  const selectedMode =
    mode === undefined ? "legacy" : mode;

  if (
    ![
      "legacy",
      "default",
      "custom",
      "none",
    ].includes(selectedMode) ||
    mode === "legacy"
  ) {
    fail(
      400,
      "INVALID_ADMISSION_REGISTRATION_MODE",
      "Select a valid admission fee option."
    );
  }

  const granted = Array.isArray(permissions)
    ? permissions
    : [];

  if (!granted.includes("members.create")) {
    fail(
      403,
      "MEMBER_REGISTRATION_PERMISSION_REQUIRED",
      "You do not have permission to register members."
    );
  }

  const canAssign = granted.includes(
    "admission_fees.invoices.create"
  );

  const amountCents = moneyToCents(amount);

  const enabled = settings.is_enabled === true;

  if (amountCents > 0n &&
      !SUPPORTED_CURRENCIES.has(currency)) {
    fail(
      400,
      "INVALID_ADMISSION_REGISTRATION_CURRENCY",
      "Select a supported admission fee currency."
    );
  }

  if (enabled && !ready) {
    fail(
      409,
      "ADMISSION_BILLING_NOT_READY",
      "Admission billing is not ready."
    );
  }

  // Existing application versions can continue
  // registration while automatic charging is disabled.
  // Once enabled, require the updated registration form.

  if (selectedMode === "legacy") {
    if (enabled) {
      fail(
        409,
        "ADMISSION_REGISTRATION_UPDATE_REQUIRED",
        "Reload or update the registration screen to select an admission fee."
      );
    }

    if (amountCents > 0n && !canAssign) {
      fail(
        403,
        "ADMISSION_INVOICE_PERMISSION_REQUIRED",
        "You do not have permission to assign an admission fee."
      );
    }

    return {
      mode: "legacy",
      create_invoice: amountCents > 0n,
    };
  }

  // Standard organization fee.
  // Staff must confirm the displayed amount/currency.
  // Reject stale configurations rather than silently
  // charging a different amount.

  if (selectedMode === "default") {
    if (!ready || !enabled) {
      fail(
        409,
        "DEFAULT_ADMISSION_FEE_DISABLED",
        "The default admission fee is not enabled."
      );
    }

    const configuredAmount = moneyToCents(
      settings.default_amount,
      { allowZero: false }
    );

    if (
      amountCents !== configuredAmount ||
      currency !== settings.currency_code
    ) {
      fail(
        409,
        "ADMISSION_SETTINGS_CHANGED",
        "Admission fee settings have changed. Reload registration and confirm the new amount."
      );
    }

    return {
      mode: "default",
      create_invoice: true,
    };
  }

  // Custom admission fee requires a separate
  // financial permission.

  if (selectedMode === "custom") {
    if (!canAssign) {
      fail(
        403,
        "ADMISSION_INVOICE_PERMISSION_REQUIRED",
        "You do not have permission to assign a custom admission fee."
      );
    }

    if (amountCents <= 0n) {
      fail(
        400,
        "CUSTOM_ADMISSION_AMOUNT_REQUIRED",
        "Custom admission fee must be greater than zero."
      );
    }

    return {
      mode: "custom",
      create_invoice: true,
    };
  }

  // When the organization requires admission fees,
  // exemptions must be recorded through waivers.

  if (enabled) {
    fail(
      409,
      "ADMISSION_WAIVER_OPERATION_REQUIRED",
      "Register using an admission fee and process the exemption through Admission Billing."
    );
  }

  if (amountCents !== 0n) {
    fail(
      400,
      "INVALID_NO_ADMISSION_FEE_AMOUNT",
      "No admission fee requires a zero amount."
    );
  }

  return {
    mode: "none",
    create_invoice: false,
  };
};

// Must run inside the registration transaction.
//
// The settings update controller locks the organization
// before changing settings. Shared locks serialize this
// validation with configuration updates.

const validateRegistrationAgainstSettings = async (
  connection,
  organizationId,
  input
) => {
  const [organizations] =
    await connection.query(
      `SELECT id
       FROM organizations
       WHERE id = ?
       LIMIT 1
       FOR SHARE`,
      [organizationId]
    );

  if (organizations.length !== 1) {
    fail(
      404,
      "ADMISSION_ORGANIZATION_NOT_FOUND",
      "Organization was not found."
    );
  }

  const [rows] = await connection.query(
    `SELECT
       is_enabled,
       CAST(default_amount AS CHAR)
         AS default_amount,
       currency_code
     FROM admission_fee_settings
     WHERE organization_id = ?
     LIMIT 1
     FOR SHARE`,
    [organizationId]
  );

  const settings = rows.length
    ? {
        is_enabled:
          Number(rows[0].is_enabled) === 1,

        default_amount:
          rows[0].default_amount,

        currency_code:
          rows[0].currency_code,
      }
    : {
        is_enabled: false,

        default_amount: "0.00",

        currency_code: "LKR",
      };

  return validateRegistrationAdmission({
    ...input,
    settings,
  });
};

module.exports = {
  validateRegistrationAdmission,
  validateRegistrationAgainstSettings,
};