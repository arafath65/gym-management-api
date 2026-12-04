"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  verifySavedAdjustment,
} = require(
  "../src/services/admissionAdjustmentRecoveryService"
);

const context = {
  organizationId: 3,
  memberId: 8,
  branchId: 3,
  userId: 5,

  authorizedBranches:
    new Set(["3", "4"]),

  permissions: [
    "admission_fees.view",
    "admission_fees.invoices.create",
    "admission_fees.invoices.void",
    "admission_fees.refunds.create",
    "admission_fees.waivers.create",
    "admission_fees.payments.void",
    "admission_fees.refunds.void",
    "admission_fees.waivers.void",
  ],
};

const account = {
  member_id: "8",
  invoice_id: "12",
  branch_id: "3",
  currency_code: "LKR",
};

const key =
  "12345678-1234-4234-8234-123456789012";

const refundRequest = {
  action: "refund",
  target_id: "20",
  branch_id: 3,

  request: {
    amount: "100.00",
    reason: "Overpayment",
    idempotency_key: key,
    refund_method: "cash",
  },
};

const refund = {
  id: "30",
  branch_id: "3",
  payment_id: "20",
  currency_code: "LKR",
  refund_amount: "100.00",
  refund_method: "cash",
  refund_reference: null,
  reason: "Overpayment",
  status: "posted",
};

const invoiceRequest = {
  action: "create_invoice",
  target_id: null,
  branch_id: 3,

  request: {
    amount: "1500.00",
    currency_code: "LKR",
    reason: "Manual admission fee",
  },
};

const invoice = {
  id: "12",
  branch_id: "3",
  total_amount: "1500.00",
  currency_code: "LKR",
  source: "manual",
  status: "issued",
  notes: "Manual admission fee",
};

function check(
  rows,
  request = refundRequest,
  staff = context,
  memberAccount = account
) {
  return verifySavedAdjustment(
    {
      async query(sql, params) {
        assert.match(sql.trim(), /^SELECT/);

        assert.doesNotMatch(
          sql,
          /\b(INSERT|UPDATE|DELETE|REPLACE)\b/i
        );

        assert.deepEqual(
          params.slice(0, 3),
          [3, 8, "12"]
        );

        if (request.action === "refund") {
          assert.match(
            sql,
            /t\.idempotency_key = \?/
          );

          assert.equal(params[3], key);
        }

        return [rows];
      },
    },
    staff,
    request,
    memberAccount
  );
}

test("posted refund is verified", async () => {
  const result = await check([refund]);

  assert.equal(
    result.recovery_status,
    "matched"
  );

  assert.equal(result.record_id, "30");
  assert.equal(result.record_status, "posted");
  assert.equal(result.idempotency_key, key);
});

test("subsequently voided refund is verified", async () => {
  const result = await check([
    {
      ...refund,
      status: "voided",
    },
  ]);

  assert.equal(
    result.record_status,
    "voided"
  );
});

test("missing refund remains unresolved", async () => {
  const result = await check([]);

  assert.equal(
    result.recovery_status,
    "unresolved"
  );

  assert.equal(result.record_id, null);
});

test("refund mismatches are rejected", async () => {
  for (const changes of [
    { refund_amount: "50.00" },
    { refund_method: "other" },
    { refund_reference: "DIFFERENT" },
    { payment_id: "99" },
    { reason: "Another reason" },
    { branch_id: "4" },
    { currency_code: "USD" },
  ]) {
    await assert.rejects(
      () => check([
        {
          ...refund,
          ...changes,
        },
      ]),
      {
        code: "ADMISSION_RECOVERY_CONFLICT",
      }
    );
  }
});

test("waiver is verified by original request", async () => {
  const result = await check(
    [
      {
        id: "25",
        branch_id: "3",
        currency_code: "LKR",
        waiver_amount: "200.00",
        reason: "Approved waiver",
        status: "posted",
      },
    ],
    {
      action: "waiver",
      target_id: null,
      branch_id: 3,

      request: {
        amount: "200.00",
        reason: "Approved waiver",
        idempotency_key: key,
      },
    }
  );

  assert.equal(result.record_id, "25");
  assert.equal(result.record_status, "posted");
});

test("manual invoice is verified exactly", async () => {
  const result = await check(
    [invoice],
    invoiceRequest
  );

  assert.equal(
    result.recovery_status,
    "matched"
  );

  assert.equal(result.record_id, "12");
  assert.equal(result.record_status, "issued");
});

test("manual invoice subsequently cancelled remains verifiable", async () => {
  const result = await check(
    [
      {
        ...invoice,
        status: "void",
      },
    ],
    invoiceRequest
  );

  assert.equal(result.record_status, "void");
});

test("different invoice source is rejected", async () => {
  await assert.rejects(
    () => check(
      [
        {
          ...invoice,
          source: "registration",
        },
      ],
      invoiceRequest
    ),
    {
      code: "ADMISSION_RECOVERY_CONFLICT",
    }
  );
});

test("invoice cancellation requires matching reason", async () => {
  const request = {
    action: "void_invoice",
    branch_id: 3,

    request: {
      reason: "Incorrect fee",
    },
  };

  const result = await check(
    [
      {
        ...invoice,
        status: "void",
        void_reason: "Incorrect fee",
      },
    ],
    request
  );

  assert.equal(result.record_status, "void");

  await assert.rejects(
    () => check(
      [
        {
          ...invoice,
          status: "void",
          void_reason: "Different reason",
        },
      ],
      request
    ),
    {
      code: "ADMISSION_RECOVERY_CONFLICT",
    }
  );
});

test("uncompleted invoice cancellation remains unresolved", async () => {
  const result = await check(
    [invoice],
    {
      action: "void_invoice",
      branch_id: 3,
      request: {
        reason: "Incorrect fee",
      },
    }
  );

  assert.equal(
    result.recovery_status,
    "unresolved"
  );
});

test("each transaction void is verified", async () => {
  for (const action of [
    "void_payment",
    "void_refund",
    "void_waiver",
  ]) {
    const result = await check(
      [
        {
          id: "20",
          branch_id: "3",
          currency_code: "LKR",
          status: "voided",
          void_reason: "Incorrect transaction",
        },
      ],
      {
        action,
        branch_id: 3,
        target_id: "20",

        request: {
          reason: "Incorrect transaction",
        },
      }
    );

    assert.equal(
      result.recovery_status,
      "matched"
    );

    assert.equal(result.record_id, "20");
  }
});

test("uncompleted payment void remains unresolved", async () => {
  const result = await check(
    [
      {
        id: "20",
        branch_id: "3",
        currency_code: "LKR",
        status: "posted",
      },
    ],
    {
      action: "void_payment",
      branch_id: 3,
      target_id: "20",

      request: {
        reason: "Incorrect entry",
      },
    }
  );

  assert.equal(
    result.recovery_status,
    "unresolved"
  );
});

test("recovery requires original branch", async () => {
  await assert.rejects(
    () => check(
      [refund],
      {
        ...refundRequest,
        branch_id: 4,
      }
    ),
    {
      statusCode: 403,
    }
  );
});

test("recovery requires operation-specific permission", async () => {
  await assert.rejects(
    () => check(
      [refund],
      refundRequest,
      {
        ...context,
        permissions: ["admission_fees.view"],
      }
    ),
    {
      statusCode: 403,
    }
  );
});

test("recovery requires admission view permission", async () => {
  await assert.rejects(
    () => check(
      [refund],
      refundRequest,
      {
        ...context,
        permissions: [
          "admission_fees.refunds.create",
        ],
      }
    ),
    {
      statusCode: 403,
    }
  );
});

test("invalid operation is rejected", async () => {
  await assert.rejects(
    () => check(
      [],
      {
        ...refundRequest,
        action: "delete_invoice",
      }
    ),
    {
      statusCode: 400,
    }
  );
});

test("invalid target identifier is rejected", async () => {
  await assert.rejects(
    () => check(
      [],
      {
        ...refundRequest,
        target_id: "1 OR 1=1",
      }
    ),
    {
      statusCode: 400,
    }
  );
});

test("duplicate recovery records fail closed", async () => {
  await assert.rejects(
    () => check([refund, refund]),
    {
      code: "ADMISSION_RECOVERY_CONFLICT",
    }
  );
});

test("account without invoice remains unresolved", async () => {
  const result = await check(
    [],
    invoiceRequest,
    context,
    {
      ...account,
      invoice_id: null,
    }
  );

  assert.equal(
    result.recovery_status,
    "unresolved"
  );
});