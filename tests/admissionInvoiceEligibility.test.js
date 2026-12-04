"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  loadInvoiceManagementState,
} = require(
  "../src/services/admissionInvoiceManagementService"
);

const context = {
  organizationId: 3,
  memberId: 8,
  branchId: 3,

  authorizedBranches: new Set(["3", "4"]),

  permissions: [
    "admission_fees.view",
    "admission_fees.invoices.create",
    "admission_fees.invoices.void",
  ],
};

const uncharged = {
  member_id: "8",
  branch_id: "3",

  invoice_id: null,

  ledger_state: "not_charged",
  payment_status: "not_charged",
  legacy_status: "not_charged",

  legacy_recorded_amount: "0.00",
};

const issued = {
  ...uncharged,

  invoice_id: "12",
  invoice_status: "issued",

  ledger_state: "invoice_created",
  payment_status: "pending",
  legacy_status: "pending",

  legacy_recorded_amount: "1500.00",
};

function connection(overrides = {}) {
  return {
    async query(sql, params) {
      assert.match(
        sql,
        /i\.organization_id = \?/
      );

      assert.match(
        sql,
        /i\.member_id = \?/
      );

      assert.match(
        sql,
        /i\.id = \?/
      );

      assert.match(
        sql,
        /i\.branch_id = \?/
      );

      assert.doesNotMatch(
        sql,
        /p\.status\s*=/
      );

      assert.doesNotMatch(
        sql,
        /w\.status\s*=/
      );

      assert.deepEqual(
        params,
        [3, 8, "12", "3"]
      );

      return [[{
        status: "issued",
        has_payments: 0,
        has_waivers: 0,

        void_reason: null,
        voided_at: null,

        ...overrides,
      }]];
    },
  };
}

const noQuery = {
  async query() {
    throw new Error(
      "Uncharged accounts must not query invoice history."
    );
  },
};

test("uncharged member can receive a manual invoice", async () => {
  const result =
    await loadInvoiceManagementState(
      noQuery,
      context,
      uncharged,
      true
    );

  assert.equal(result.can_create, true);
  assert.equal(result.can_void, false);
});

test("disabled rollout prevents invoice creation", async () => {
  const result =
    await loadInvoiceManagementState(
      noQuery,
      context,
      uncharged,
      false
    );

  assert.equal(result.can_create, false);
  assert.equal(
    result.create_block_reason,
    "billing_disabled"
  );
});

test("creation requires explicit permission", async () => {
  const result =
    await loadInvoiceManagementState(
      noQuery,
      {
        ...context,
        permissions: ["admission_fees.view"],
      },
      uncharged,
      true
    );

  assert.equal(result.can_create, false);
});

test("creation requires registration branch", async () => {
  const result =
    await loadInvoiceManagementState(
      noQuery,
      context,
      {
        ...uncharged,
        branch_id: "4",
      },
      true
    );

  assert.equal(result.can_create, false);
  assert.equal(
    result.create_block_reason,
    "different_branch"
  );
});

test("legacy pending accounts require review", async () => {
  const result =
    await loadInvoiceManagementState(
      noQuery,
      context,
      {
        ...uncharged,
        ledger_state: "legacy_pending",
        payment_status: "pending",
        legacy_status: "pending",
        legacy_recorded_amount: "1500.00",
      },
      true
    );

  assert.equal(result.can_create, false);
  assert.equal(
    result.create_block_reason,
    "legacy_review_required"
  );
});

test("issued invoice without history can be cancelled", async () => {
  const result =
    await loadInvoiceManagementState(
      connection(),
      context,
      issued,
      true
    );

  assert.equal(result.can_create, false);
  assert.equal(result.can_void, true);
  assert.equal(
    result.has_transaction_history,
    false
  );
});

test("payment history prevents cancellation", async () => {
  const result =
    await loadInvoiceManagementState(
      connection({ has_payments: 1 }),
      context,
      issued,
      true
    );

  assert.equal(result.can_void, false);
  assert.equal(
    result.has_transaction_history,
    true
  );

  assert.equal(
    result.void_block_reason,
    "transaction_history_exists"
  );
});

test("waiver history prevents cancellation", async () => {
  const result =
    await loadInvoiceManagementState(
      connection({ has_waivers: 1 }),
      context,
      issued,
      true
    );

  assert.equal(result.can_void, false);
  assert.equal(
    result.has_transaction_history,
    true
  );
});

test("disabled rollout prevents cancellation", async () => {
  const result =
    await loadInvoiceManagementState(
      connection(),
      context,
      issued,
      false
    );

  assert.equal(result.can_void, false);
});

test("cancellation requires explicit permission", async () => {
  const result =
    await loadInvoiceManagementState(
      connection(),
      {
        ...context,
        permissions: [
          "admission_fees.view",
          "admission_fees.invoices.create",
        ],
      },
      issued,
      true
    );

  assert.equal(result.can_void, false);
});

test("cancellation requires original invoice branch", async () => {
  const result =
    await loadInvoiceManagementState(
      connection(),
      {
        ...context,
        branchId: 4,
      },
      issued,
      true
    );

  assert.equal(result.can_void, false);
  assert.equal(
    result.void_block_reason,
    "different_branch"
  );
});

test("cancelled invoice preserves reason and date", async () => {
  const result =
    await loadInvoiceManagementState(
      connection({
        status: "void",
        void_reason: "Incorrect admission fee.",
        voided_at: "2026-12-04 09:30:00",
      }),
      context,
      {
        ...issued,
        invoice_status: "void",
      },
      true
    );

  assert.equal(result.can_create, false);
  assert.equal(result.can_void, false);

  assert.equal(
    result.void_reason,
    "Incorrect admission fee."
  );

  assert.equal(
    result.voided_at,
    "2026-12-04 09:30:00"
  );
});

test("unverified history flags fail closed", async () => {
  await assert.rejects(
    () => loadInvoiceManagementState(
      connection({ has_payments: null }),
      context,
      issued,
      true
    ),

    /eligibility could not be verified/
  );
});

test("mismatched member identity is rejected", async () => {
  await assert.rejects(
    () => loadInvoiceManagementState(
      noQuery,
      context,
      {
        ...uncharged,
        member_id: "99",
      },
      true
    ),

    /Invalid admission invoice eligibility context/
  );
});

test("mismatched invoice status is rejected", async () => {
  await assert.rejects(
    () => loadInvoiceManagementState(
      connection({ status: "void" }),
      context,
      issued,
      true
    ),

    /eligibility could not be verified/
  );
});