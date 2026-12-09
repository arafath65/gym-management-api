"use strict";

const express = require("express");

const {
  authenticateDevice,
} = require("../middleware/deviceAuthMiddleware");

const {
  authenticateGymStaff,
  requireGymPermission,
} = require("../middleware/gymStaffAuthMiddleware");

const {
  getDashboardSummary,
  setMembershipTarget,
} = require("../controllers/dashboardController");

const router = express.Router();

router.use(authenticateDevice, authenticateGymStaff);

// Dashboard summary access is authenticated, while each metric is
// independently permission-checked inside the controller.
router.get("/summary", getDashboardSummary);

const {
  getFinancialReport,
} = require("../controllers/financialReportsController");

router.get(
  "/financial-reports/:report",
  requireGymPermission("member_billing.reports.view"),
  getFinancialReport
);

const { getOperationsReport } = require("../controllers/operationsReportsController");
router.get("/operations-reports/:report", getOperationsReport);

const { getMemberReport } = require("../controllers/memberReportsController");

router.get(
  "/member-reports/:report",
  requireGymPermission("members.view"),
  getMemberReport
);

router.put(
  "/membership-target",
  requireGymPermission("dashboard.membership_target.manage"),
  setMembershipTarget
);

const {
  getAdmissionFeeSettings,
  updateAdmissionFeeSettings,
  getAdmissionRegistrationConfig,
} = require("../controllers/admissionFeeSettingsController");

router.get(
  "/admission-fees/settings",
  requireGymPermission("admission_fees.settings.manage"),
  getAdmissionFeeSettings
);

router.put(
  "/admission-fees/settings",
  requireGymPermission("admission_fees.settings.manage"),
  updateAdmissionFeeSettings
);

const {
  getAdmissionAccount,
  listAdmissionPayments,
  postAdmissionPayment,
  checkSavedAdmissionPayment,
  checkSavedAdmissionAdjustment,
  postAdmissionRefund,
  postAdmissionWaiver,
  voidAdmissionPayment,
  voidAdmissionRefund,
  voidAdmissionWaiver,
  listAdmissionAdjustments,
  postManualAdmissionInvoice,
  voidAdmissionInvoice,
} = require("../controllers/admissionBillingController");

router.get(
  "/admission-fees/members/:memberId/account",
  requireGymPermission("admission_fees.view"),
  getAdmissionAccount
);

router.get(
  "/admission-fees/members/:memberId/payments",
  requireGymPermission("admission_fees.view"),
  listAdmissionPayments
);

router.post(
  "/admission-fees/members/:memberId/payments",
  requireGymPermission("admission_fees.payments.receive"),
  postAdmissionPayment
);

// Although POST is used to carry the original request
// securely in the body, this endpoint performs no writes.

router.post(
  "/admission-fees/members/:memberId/payments/check",
  requireGymPermission("admission_fees.view"),
  requireGymPermission("admission_fees.payments.receive"),
  checkSavedAdmissionPayment
);

router.post(
  "/admission-fees/members/:memberId/payments/:paymentId/refunds",
  requireGymPermission("admission_fees.refunds.create"),
  postAdmissionRefund
);

router.post(
  "/admission-fees/members/:memberId/waivers",
  requireGymPermission("admission_fees.waivers.create"),
  postAdmissionWaiver
);

router.post(
  "/admission-fees/members/:memberId/payments/:paymentId/void",
  requireGymPermission("admission_fees.payments.void"),
  voidAdmissionPayment
);

router.post(
  "/admission-fees/members/:memberId/refunds/:refundId/void",
  requireGymPermission("admission_fees.refunds.void"),
  voidAdmissionRefund
);

router.post(
  "/admission-fees/members/:memberId/waivers/:waiverId/void",
  requireGymPermission("admission_fees.waivers.void"),
  voidAdmissionWaiver
);

router.post(
  "/admission-fees/members/:memberId/adjustments/check",
  requireGymPermission("admission_fees.view"),
  checkSavedAdmissionAdjustment
);

router.get(
  "/admission-fees/members/:memberId/adjustments",
  requireGymPermission("admission_fees.view"),
  listAdmissionAdjustments
);

router.post(
  "/admission-fees/members/:memberId/invoice",
  requireGymPermission("admission_fees.invoices.create"),
  postManualAdmissionInvoice
);

router.post(
  "/admission-fees/members/:memberId/invoice/void",
  requireGymPermission("admission_fees.invoices.void"),
  voidAdmissionInvoice
);

router.get(
  "/admission-fees/registration-config",
  requireGymPermission("members.create"),
  getAdmissionRegistrationConfig
);

const {
  getAdmissionOutstanding,
} = require("../controllers/admissionOutstandingController");

router.get(
  "/admission-fees/outstanding",
  requireGymPermission("admission_fees.view"),
  getAdmissionOutstanding
);

const {
  receiveCombinedPayment,
  checkSavedCombinedPayment,
  cancelSavedCombinedPayment,
} = require("../controllers/combinedCheckoutController");

// Device and Gym Staff authentication is enforced
// by the existing dashboard router middleware.
// Each operation also checks its category permissions.

router.post(
  "/combined-payments/members/:memberId",
  receiveCombinedPayment
);

router.post(
  "/combined-payments/members/:memberId/check",
  checkSavedCombinedPayment
);

router.post(
  "/combined-payments/members/:memberId/cancel",
  cancelSavedCombinedPayment
);

const { memberCheckoutHandler } = require("../controllers/combinedCheckoutController");
router.post("/member-checkout/members/:memberId", memberCheckoutHandler("receive"));
router.post("/member-checkout/members/:memberId/check", memberCheckoutHandler("check"));
router.post("/member-checkout/members/:memberId/cancel", memberCheckoutHandler("cancel"));

module.exports = router;