"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  parseCheckoutRequest,
  splitCombinedPaymentMethods,
  assertAdmissionQuote,
  verifyComponent,
  performCombinedCheckout,
} = require(
  "../src/controllers/combinedCheckoutController"
);

function request(overrides = {}) {
  return {
    params: {
      memberId: "12",
    },

    gymStaff: {
      organizationId: 3,

      branchId: 3,

      userId: 3,

      branches: [
        { id: 3 },
      ],

      permissions: [
        "admission_fees.view",
        "admission_fees.payments.receive",
        "member_billing.payments.receive",
        "member_billing.payments.receive.card",
        "member_program_billing.payments.receive",
      ],
    },

    body: {
      category: "membership",

      target_id: "20",

      branch_id: 3,

      currency_code: "LKR",

      admission_amount: "1500.00",

      plan_amount: "3800.00",

      idempotency_key:
        "550e8400-e29b-41d4-a716-446655440000",

      payment_methods: [
        {
          payment_method: "cash",
          amount: "1000.00",
        },
        {
          payment_method: "card",
          amount: "4300.00",
          card_type: "visa",
          payment_reference: "TEST-REFERENCE",
        },
      ],

      ...overrides,
    },
  };
}

function account(overrides = {}) {
  return {
    ledger_state: "invoice_created",

    invoice_id: "10",

    invoice_status: "issued",

    branch_id: "3",

    currency_code: "LKR",

    outstanding_amount: "1500.00",

    ...overrides,
  };
}

test("combined amount is exact", () => {
  const input = parseCheckoutRequest(
    request()
  );

  assert.equal(input.totalCents, 530000n);
  assert.equal(input.admissionCents, 150000n);
  assert.equal(input.planCents, 380000n);
});

test("split payment allocates admission first", () => {
  const input = parseCheckoutRequest(
    request()
  );

  const split = splitCombinedPaymentMethods(
    input.methods,
    input.admissionCents,
    input.planCents
  );

  assert.deepEqual(
    split.admission.map(row => row.amount),
    ["1000.00", "500.00"]
  );

  assert.deepEqual(
    split.plan.map(row => row.amount),
    ["3800.00"]
  );

  assert.equal(
    split.plan[0].payment_method,
    "card"
  );

  assert.equal(
    split.plan[0].payment_reference,
    "TEST-REFERENCE"
  );
});

test("settled admission does not consume payment methods", () => {
  const input = parseCheckoutRequest(
    request({
      admission_amount: "0.00",

      payment_methods: [
        {
          payment_method: "cash",
          amount: "3800.00",
        },
      ],
    })
  );

  const split = splitCombinedPaymentMethods(
    input.methods,
    input.admissionCents,
    input.planCents
  );

  assert.deepEqual(split.admission, []);

  assert.equal(
    split.plan[0].amount,
    "3800.00"
  );

  assert.doesNotThrow(() =>
    assertAdmissionQuote(
      account({
        outstanding_amount: "0.00",
      }),

      input
    )
  );
});

test("same request has the same fingerprint", () => {
  const a = parseCheckoutRequest(
    request()
  );

  const b = parseCheckoutRequest(
    request()
  );

  assert.equal(a.hash, b.hash);
});

test("changed payment target changes fingerprint", () => {
  const a = parseCheckoutRequest(
    request()
  );

  const b = parseCheckoutRequest(
    request({
      target_id: "21",
    })
  );

  assert.notEqual(a.hash, b.hash);
});

test("changed payment method order changes fingerprint", () => {
  const req = request();

  const a = parseCheckoutRequest(req);

  req.body.payment_methods.reverse();

  const b = parseCheckoutRequest(req);

  assert.notEqual(a.hash, b.hash);
});

test("incorrect payment method total is rejected", () => {
  assert.throws(() =>
    parseCheckoutRequest(
      request({
        payment_methods: [
          {
            payment_method: "cash",
            amount: "5000.00",
          },
        ],
      })
    )
  );
});

test("admission collection permission is required", () => {
  const req = request();

  req.gymStaff.permissions =
    req.gymStaff.permissions.filter(
      key =>
        key !== "admission_fees.payments.receive"
    );

  assert.throws(
    () => parseCheckoutRequest(req),

    error => error.statusCode === 403
  );
});

test("program collection permission is required", () => {
  const req = request({
    category: "program",
  });

  req.gymStaff.permissions =
    req.gymStaff.permissions.filter(
      key =>
        key !== "member_program_billing.payments.receive"
    );

  assert.throws(
    () => parseCheckoutRequest(req),

    error => error.statusCode === 403
  );
});

test("card collection permission is required", () => {
  const req = request();

  req.gymStaff.permissions =
    req.gymStaff.permissions.filter(
      key =>
        key !== "member_billing.payments.receive.card"
    );

  assert.throws(
    () => parseCheckoutRequest(req),

    error => error.statusCode === 403
  );
});

test("changed branch is rejected", () => {
  assert.throws(
    () => parseCheckoutRequest(
      request({
        branch_id: 4,
      })
    ),

    error =>
      error.code === "COMBINED_BRANCH_CHANGED"
  );
});

test("admission balance changes require a fresh quote", () => {
  const input = parseCheckoutRequest(
    request()
  );

  assert.throws(
    () => assertAdmissionQuote(
      account({
        outstanding_amount: "1000.00",
      }),

      input
    ),

    error =>
      error.code ===
        "COMBINED_ADMISSION_BALANCE_CHANGED"
  );
});

test("admission cannot be silently skipped", () => {
  const input = parseCheckoutRequest(
    request({
      admission_amount: "0.00",

      payment_methods: [
        {
          payment_method: "cash",
          amount: "3800.00",
        },
      ],
    })
  );

  assert.throws(() =>
    assertAdmissionQuote(
      account(),

      input
    )
  );
});

test("mixed admission and plan currencies are rejected", () => {
  const input = parseCheckoutRequest(
    request()
  );

  assert.throws(
    () => assertAdmissionQuote(
      account({
        currency_code: "USD",
      }),

      input
    ),

    error =>
      error.code === "COMBINED_CURRENCY_MISMATCH"
  );
});

test("legacy admission records require reconciliation", () => {
  const input = parseCheckoutRequest(
    request()
  );

  assert.throws(
    () => assertAdmissionQuote(
      account({
        ledger_state: "legacy_pending",
      }),

      input
    ),

    error =>
      error.code ===
        "ADMISSION_ACCOUNT_REVIEW_REQUIRED"
  );
});

test("membership receipt must reconcile FIFO allocations", () => {
  const input = parseCheckoutRequest(
    request()
  );

  const methods = splitCombinedPaymentMethods(
    input.methods,
    input.admissionCents,
    input.planCents
  ).plan;

  const receipt = {
    id: 5,

    payer_member_id: 12,

    organization_id: 3,

    branch_id: 3,

    currency_code: "LKR",

    amount: "3800.00",

    status: "posted",

    payment_number: "PAY-TEST",

    payment_methods: methods,

    allocations: [
      {
        membership_id: 20,

        allocated_amount: "3800.00",
      },
    ],
  };

  assert.equal(
    verifyComponent(
      receipt,
      "membership",
      input,
      methods
    ).amount,

    "3800.00"
  );

  assert.throws(() =>
    verifyComponent(
      {
        ...receipt,

        allocations: [
          {
            membership_id: 20,
            allocated_amount: "3700.00",
          },
        ],
      },

      "membership",

      input,

      methods
    )
  );
});

test("different plan receipt currency is rejected", () => {
  const input = parseCheckoutRequest(
    request()
  );

  const methods = splitCombinedPaymentMethods(
    input.methods,
    input.admissionCents,
    input.planCents
  ).plan;

  assert.throws(() =>
    verifyComponent(
      {
        id: 5,
        payer_member_id: 12,
        organization_id: 3,
        branch_id: 3,
        currency_code: "USD",
        amount: "3800.00",
        status: "posted",
        payment_methods: methods,
      },

      "membership",

      input,

      methods
    )
  );
});

test("disabled rollout prevents new combined collection", async () => {
  const calls = [];

  const connection = {
    async query(sql) {
      calls.push(sql);

      if (sql.includes("READ COMMITTED")) {
        return [];
      }

      if (sql.includes("FROM members")) {
        return [[{ id: 12 }]];
      }

      if (
        sql.includes(
          "FROM member_combined_payment_operations"
        )
      ) {
        return [[]];
      }

      throw new Error(
        "Unexpected database operation"
      );
    },

    async beginTransaction() {
      calls.push("begin");
    },

    async commit() {
      calls.push("commit");
    },

    async rollback() {
      calls.push("rollback");
    },

    release() {
      calls.push("release");
    },
  };

  await assert.rejects(
    performCombinedCheckout(
      request(),
      {
        pool: {
          async getConnection() {
            return connection;
          },
        },

        ready: false,
      }
    ),

    error =>
      error.code === "COMBINED_PAYMENT_NOT_READY"
  );

  assert.ok(calls.includes("rollback"));

  assert.ok(!calls.includes("commit"));

  assert.equal(
    calls.at(-1),
    "release"
  );
});

test("permanently cancelled requests cannot reach payment workers", async () => {
  const req = request();

  const input = parseCheckoutRequest(req);

  const connection = {
    async query(sql) {
      if (sql.includes("READ COMMITTED")) {
        return [];
      }

      if (sql.includes("FROM members")) {
        return [[{ id: 12 }]];
      }

      if (
        sql.includes(
          "FROM member_combined_payment_operations"
        )
      ) {
        return [[{
          member_id: 12,
          branch_id: 3,
          request_hash: input.hash,
          state: "cancelled",
          receipt_json: null,
        }]];
      }

      throw new Error(
        "Unexpected database operation"
      );
    },

    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
  };

  const never = async () => {
    throw new Error(
      "Cancelled request reached a payment worker"
    );
  };

  const result = await performCombinedCheckout(
    req,

    {
      pool: {
        async getConnection() {
          return connection;
        },
      },

      ready: true,

      admissionWorker: never,
      membershipWorker: never,
      programWorker: never,
    }
  );

  assert.equal(
    result.operation_status,
    "cancelled"
  );
});