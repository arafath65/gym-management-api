"use strict";

/**
 * Internal transaction coordinator.
 *
 * Both workers must use the supplied connection.
 * Neither worker may commit, roll back or release it.
 *
 * A completed response is returned only after commit.
 * This helper does not expose an HTTP route.
 */

async function runCombinedPaymentTransaction({
  pool,
  admission,
  plan,
  verify,
  skipPlanAfterAdmissionResult = false,
}) {
  if (
    !pool ||
    typeof pool.getConnection !== "function" ||
    typeof admission !== "function" ||
    typeof plan !== "function" ||
    typeof verify !== "function"
  ) {
    throw new TypeError(
      "Invalid combined payment transaction configuration."
    );
  }

  const connection = await pool.getConnection();

  let started = false;

  try {
    await connection.query(
      "SET TRANSACTION ISOLATION LEVEL READ COMMITTED"
    );

    await connection.beginTransaction();

    started = true;

    // Admission first. The admission worker acquires
    // the member and admission invoice locks.

    const admissionResult = await admission(connection);

    const planResult = skipPlanAfterAdmissionResult && admissionResult
      ? null
      : await plan(connection);

    // Verify both receipt identities, currency, amounts
    // and allocation results before the caller may commit.

    const result = await verify(
      connection,
      admissionResult,
      planResult
    );

    if (!result || result.success !== true) {
      throw new Error(
        "Combined payment reconciliation failed."
      );
    }

    await connection.commit();

    started = false;

    return result;

  } catch (error) {
    if (started) {
      try {
        await connection.rollback();

      } catch (rollbackError) {
        console.error(
          "COMBINED_PAYMENT_ROLLBACK_FAILED:",
          rollbackError.message
        );
      }
    }

    throw error;

  } finally {
    connection.release();
  }
}

module.exports = {
  runCombinedPaymentTransaction,
};