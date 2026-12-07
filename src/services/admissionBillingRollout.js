"use strict";

// Enable only after registration, existing balance
// migration, payment operations and integration tests
// have been completed successfully.

const billingReady = process.env.GYM_ADMISSION_BILLING_READY === "true";

module.exports = {
  billingReady,
};
