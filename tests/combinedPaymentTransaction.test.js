"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  runCombinedPaymentTransaction,
} = require(
  "../src/services/combinedPaymentTransactionService"
);

const {
  executeMembershipPayment,
} = require(
  "../src/controllers/memberMembershipPaymentController"
);

const {
  executeProgramPayment,
} = require(
  "../src/controllers/memberProgramBillingController"
);

const {
  executeAdmissionPayment,
} = require(
  "../src/controllers/admissionBillingController"
);

function fixture(options = {}) {
  const calls = [];

  const staged = [];
  const committed = [];

  const connection = {
    async query(sql) {
      assert.match(sql, /READ COMMITTED/);

      calls.push("isolation");
    },

    async beginTransaction() {
      calls.push("begin");

      if (options.failBegin) {
        throw new Error("Unable to begin");
      }
    },

    async commit() {
      calls.push("commit");

      if (options.failCommit) {
        throw new Error("Commit failed");
      }

      committed.push(...staged);

      staged.length = 0;
    },

    async rollback() {
      calls.push("rollback");

      staged.length = 0;
    },

    release() {
      calls.push("release");
    },
  };

  const pool = {
    async getConnection() {
      calls.push("connection");

      return connection;
    },
  };

  const admission = async (conn) => {
    assert.equal(conn, connection);

    calls.push("admission");

    staged.push({
      category: "admission",
      amount: "1500.00",
    });

    return {
      amount: "1500.00",
      currency_code: "LKR",
    };
  };

  const plan = async (conn) => {
    assert.equal(conn, connection);

    calls.push("plan");

    if (options.failPlan) {
      throw new Error("Plan payment rejected");
    }

    staged.push({
      category: "membership",
      amount: "3800.00",
    });

    return {
      amount: "3800.00",
      currency_code: "LKR",
    };
  };

  const verify = async (conn, admissionResult, planResult) => {
    assert.equal(conn, connection);

    calls.push("verify");

    if (options.failVerification) {
      return { success: false };
    }

    assert.equal(admissionResult.amount, "1500.00");
    assert.equal(planResult.amount, "3800.00");

    assert.equal(
      admissionResult.currency_code,
      planResult.currency_code
    );

    return {
      success: true,
      total: "5300.00",
    };
  };

  return {
    calls,
    staged,
    committed,
    options: {
      pool,
      admission,
      plan,
      verify,
    },
  };
}

test("exports transaction-aware payment workers", () => {
  assert.equal(
    typeof executeMembershipPayment,
    "function"
  );

  assert.equal(
    typeof executeProgramPayment,
    "function"
  );

  assert.equal(
    typeof executeAdmissionPayment,
    "function"
  );
});

test("commits both collections after reconciliation", async () => {
  const f = fixture();

  const result =
    await runCombinedPaymentTransaction(f.options);

  assert.equal(result.success, true);
  assert.equal(result.total, "5300.00");

  assert.deepEqual(f.calls, [
    "connection",
    "isolation",
    "begin",
    "admission",
    "plan",
    "verify",
    "commit",
    "release",
  ]);

  assert.equal(f.committed.length, 2);
  assert.equal(f.staged.length, 0);
});

test("plan failure rolls back the admission collection", async () => {
  const f = fixture({
    failPlan: true,
  });

  await assert.rejects(
    runCombinedPaymentTransaction(f.options),
    /Plan payment rejected/
  );

  assert.ok(f.calls.includes("rollback"));

  assert.ok(!f.calls.includes("commit"));

  assert.equal(f.committed.length, 0);

  assert.equal(f.staged.length, 0);

  assert.equal(f.calls.at(-1), "release");
});

test("failed reconciliation rolls back both collections", async () => {
  const f = fixture({
    failVerification: true,
  });

  await assert.rejects(
    runCombinedPaymentTransaction(f.options),
    /reconciliation failed/
  );

  assert.equal(f.committed.length, 0);

  assert.equal(f.staged.length, 0);

  assert.ok(f.calls.includes("rollback"));

  assert.ok(!f.calls.includes("commit"));
});

test("commit failure does not report payment success", async () => {
  const f = fixture({
    failCommit: true,
  });

  await assert.rejects(
    runCombinedPaymentTransaction(f.options),
    /Commit failed/
  );

  assert.ok(f.calls.includes("rollback"));

  assert.equal(f.calls.at(-1), "release");
});

test("begin failure releases the database connection", async () => {
  const f = fixture({
    failBegin: true,
  });

  await assert.rejects(
    runCombinedPaymentTransaction(f.options),
    /Unable to begin/
  );

  assert.ok(!f.calls.includes("admission"));

  assert.ok(!f.calls.includes("plan"));

  assert.equal(f.calls.at(-1), "release");
});

test("rejects missing transaction workers", async () => {
  await assert.rejects(
    runCombinedPaymentTransaction({}),
    /Invalid combined payment/
  );
});