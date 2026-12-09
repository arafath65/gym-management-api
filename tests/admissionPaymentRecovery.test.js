"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  verifySavedAdmissionPayment,
  validatePaymentRequest,
  assertPaymentAllowed,
} = require(
  "../src/services/admissionPaymentService"
);

const staff = {
  organizationId: 3,
  branchId: 3,
  userId: 5,

  branches: [
    { id: 3 },
    { id: 4 },
  ],

  permissions: [
    "admission_fees.view",
    "admission_fees.payments.receive",
  ],
};

const memberId = 8;

const account = {
  member_id: "8",
  invoice_id: "12",
  branch_id: "3",
  currency_code: "LKR",
};

const request = {
  amount: "100.00",

  idempotency_key:
    "12345678-1234-4234-8234-123456789012",

  payment_methods: [
    {
      payment_method: "cash",
      amount: "100.00",
    },
  ],
};

const normalized =
  validatePaymentRequest(
    request,
    staff.permissions
  );

const original = {
  payment_id: "20",
  invoice_id: "12",
  member_id: "8",
  branch_id: "3",
  amount: "100.00",
  currency_code: "LKR",
  notes: null,
  status: "posted",
};

function connection(rows) {
  return {
    async query(sql, params) {
      assert.match(
        sql.trim(),
        /^SELECT/
      );

      assert.doesNotMatch(
        sql,
        /\b(INSERT|UPDATE|DELETE|REPLACE)\b/i
      );

      assert.match(
        sql,
        /organization_id = \?/
      );

      assert.match(
        sql,
        /idempotency_key = \?/
      );

      assert.deepEqual(
        params,
        [
          3,
          request.idempotency_key,
        ]
      );

      return [rows];
    },
  };
}

function verify(
  rows,
  options = {}
) {
  return verifySavedAdmissionPayment(
    connection(rows),

    options.staff || staff,

    memberId,

    options.request || request,

    options.account || account,

    {
      loadMethods:
        async () =>
          options.methods ||
          normalized.methods,
    }
  );
}

test("existing posted request is confirmed without mutation", async () => {
  const result = await verify(
    [original]
  );

  assert.equal(
    result.recovery_status,
    "posted"
  );

  assert.equal(result.payment_id, "20");

  assert.equal(
    result.idempotency_key,
    request.idempotency_key
  );
});

test("voided payment resolves to voided rather than a new payment", async () => {
  const result = await verify([
    {
      ...original,
      status: "voided",
    },
  ]);

  assert.equal(
    result.recovery_status,
    "voided"
  );

  assert.equal(
    result.payment_id,
    "20"
  );
});

test("missing record returns not_found without creating anything", async () => {
  const result = await verify([]);

  assert.equal(
    result.recovery_status,
    "not_found"
  );

  assert.equal(
    result.payment_id,
    null
  );
});

test("different payment amount is rejected", async () => {
  await assert.rejects(
    () => verify([
      {
        ...original,
        amount: "200.00",
      },
    ]),
    {
      code: "ADMISSION_IDEMPOTENCY_CONFLICT",
    }
  );
});

test("different member is rejected", async () => {
  await assert.rejects(
    () => verify([
      {
        ...original,
        member_id: "9",
      },
    ]),
    {
      code: "ADMISSION_IDEMPOTENCY_CONFLICT",
    }
  );
});

test("different invoice is rejected", async () => {
  await assert.rejects(
    () => verify([
      {
        ...original,
        invoice_id: "15",
      },
    ]),
    {
      code: "ADMISSION_IDEMPOTENCY_CONFLICT",
    }
  );
});

test("different receiving branch is rejected", async () => {
  await assert.rejects(
    () => verify([
      {
        ...original,
        branch_id: "4",
      },
    ]),
    {
      code: "ADMISSION_IDEMPOTENCY_CONFLICT",
    }
  );
});

test("different currency is rejected", async () => {
  await assert.rejects(
    () => verify([
      {
        ...original,
        currency_code: "USD",
      },
    ]),
    {
      code: "ADMISSION_IDEMPOTENCY_CONFLICT",
    }
  );
});

test("different notes are rejected", async () => {
  await assert.rejects(
    () => verify([
      {
        ...original,
        notes: "Different request",
      },
    ]),
    {
      code: "ADMISSION_IDEMPOTENCY_CONFLICT",
    }
  );
});

test("different payment methods are rejected", async () => {
  await assert.rejects(
    () => verify(
      [original],
      {
        methods: [
          {
            ...normalized.methods[0],
            payment_method: "bank_transfer",
          },
        ],
      }
    ),
    {
      code: "ADMISSION_IDEMPOTENCY_CONFLICT",
    }
  );
});

test("recovery requires admission payment permission", async () => {
  await assert.rejects(
    () => verify(
      [original],
      {
        staff: {
          ...staff,
          permissions: [
            "admission_fees.view",
          ],
        },
      }
    ),
    {
      statusCode: 403,
    }
  );
});

test("recovery also requires admission view permission", async () => {
  await assert.rejects(
    () => verify(
      [original],
      {
        staff: {
          ...staff,
          permissions: [
            "admission_fees.payments.receive",
          ],
        },
      }
    ),
    {
      statusCode: 403,
    }
  );
});

test("unauthorized cross-branch recovery is rejected", async () => {
  await assert.rejects(
    () => verify(
      [original],
      {
        account: {
          ...account,
          branch_id: "4",
        },
      }
    ),
    {
      code: "ADMISSION_CROSS_BRANCH_DENIED",
    }
  );
});

test("duplicate payment identities fail closed", async () => {
  await assert.rejects(
    () => verify(
      [original, original]
    ),

    /Duplicate admission payment request/
  );
});

test("full outstanding admission payment is allowed", () => {
  assert.doesNotThrow(
    () => assertPaymentAllowed({
      outstandingAmount: "1500.00",
      paymentAmount: "1500.00",
    })
  );
});

test("partial admission payment is always rejected", () => {
  assert.throws(
    () => assertPaymentAllowed({
      outstandingAmount: "1500.00",
      paymentAmount: "500.00",
    }),

    {
      code: "ADMISSION_PARTIAL_PAYMENT_DISABLED",
    }
  );
});

test("a legacy allow-partial flag cannot change the admission policy", () => {
  assert.throws(
    () => assertPaymentAllowed({
      outstandingAmount: "1500.00",
      paymentAmount: "500.00",
      allowPartial: true,
    }),
    { code: "ADMISSION_PARTIAL_PAYMENT_DISABLED" }
  );
});