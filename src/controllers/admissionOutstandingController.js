"use strict";

const db = require("../config/db");

const {
  AdmissionBillingError,
} = require("../services/admissionBillingService");

const {
  getOutstandingContext,
  parseOutstandingQuery,
  loadAdmissionOutstanding,
} = require("../services/admissionOutstandingService");

const {
  billingReady,
} = require("../services/admissionBillingRollout");

const getAdmissionOutstanding = async (req, res) => {
  let connection;
  let started = false;

  try {
    const context = getOutstandingContext(
      req.gymStaff
    );

    const options = parseOutstandingQuery(
      req.query
    );

    connection = await db.getConnection();

    // Summary and page rows use the same snapshot.
    await connection.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"
    );

    await connection.query(
      "START TRANSACTION READ ONLY"
    );

    started = true;

    const result = await loadAdmissionOutstanding(
      connection,
      context,
      options
    );

    await connection.commit();

    started = false;

    return res.json({
      success: true,
      billing_ready: billingReady,
      ...result,
    });

  } catch (error) {
    if (connection && started) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error(
          "ADMISSION_OUTSTANDING_ROLLBACK_FAILED",
          rollbackError.code || ""
        );
      }
    }

    if (error instanceof AdmissionBillingError) {
      return res.status(error.statusCode).json({
        success: false,
        code: error.code,
        message: error.message,
      });
    }

    if (
      error.code === "MEMBER_NIC_KEY_NOT_CONFIGURED"
    ) {
      return res.status(503).json({
        success: false,
        code: error.code,
        message:
          "Secure NIC search is not configured.",
      });
    }

    console.error(
      "ADMISSION_OUTSTANDING_FAILED:",
      error.code || "",
      error.message
    );

    return res.status(500).json({
      success: false,
      code: "ADMISSION_OUTSTANDING_FAILED",
      message:
        "Unable to load outstanding admission fees.",
    });

  } finally {
    if (connection) {
      connection.release();
    }
  }
};

module.exports = {
  getAdmissionOutstanding,
};