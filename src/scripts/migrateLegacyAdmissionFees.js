"use strict";

const {
  moneyToCents,
  centsToMoney,
  loadAdmissionAccount,
} = require("../services/admissionBillingService");

const {
  issuePendingAdmissionInvoice,
} = require("../services/admissionInvoiceService");

// Approved migration scope.
// Do not change these values without reviewing
// the current production admission balances.

const EXPECTED = Object.freeze({
  organizationId: 3,
  branchId: 3,
  memberCount: 4,
  totalCents: 850000n,
  currency: "LKR",
});

const assert = (condition, message) => {
  if (!condition) {
    throw new Error(message);
  }
};

const loadCandidates = async (
  connection,
  lock
) => {
  const lockingClause = lock ? "FOR UPDATE" : "";

  // Lock the organization first, matching the
  // admission settings lock order.

  const [organizations] = await connection.query(
    `SELECT id
     FROM organizations
     WHERE id = ?
     ${lockingClause}`,
    [EXPECTED.organizationId]
  );

  assert(
    organizations.length === 1,
    "Migration organization was not found."
  );

  // Lock member records before inspecting invoices.
  // Existing billing operations use the same order.

  const [members] = await connection.query(
    `SELECT
       CAST(id AS CHAR) AS id,
       member_code,
       registration_branch_id,
       admission_fee_status,
       CAST(admission_fee_amount AS CHAR)
         AS admission_fee_amount,
       admission_fee_currency
     FROM members
     WHERE organization_id = ?
     ORDER BY id
     ${lockingClause}`,
    [EXPECTED.organizationId]
  );

  const [invoices] = await connection.query(
    `SELECT
       CAST(id AS CHAR) AS id,
       CAST(member_id AS CHAR) AS member_id,
       branch_id,
       invoice_number,
       source,
       status,
       CAST(total_amount AS CHAR)
         AS total_amount,
       currency_code
     FROM member_admission_invoices
     WHERE organization_id = ?
     ORDER BY member_id
     ${lockingClause}`,
    [EXPECTED.organizationId]
  );

  const invoiceMap = new Map(
    invoices.map(row => [
      String(row.member_id),
      row,
    ])
  );

  const candidates = [];

  for (const member of members) {
    const invoice = invoiceMap.get(
      String(member.id)
    );

    if (invoice) {
      if (invoice.source !== "legacy_pending") {
        continue;
      }

      // Support safe repeat execution only while
      // migrated balances remain unchanged.

      assert(
        invoice.status === "issued",
        "Existing migrated invoice is not issued."
      );

      assert(
        member.admission_fee_status === "pending",
        "Migrated member status has changed."
      );

      assert(
        moneyToCents(invoice.total_amount) ===
          moneyToCents(member.admission_fee_amount),
        "Existing invoice amount differs from member fee."
      );

      assert(
        invoice.currency_code ===
          member.admission_fee_currency,
        "Existing invoice currency mismatch."
      );

      assert(
        String(invoice.branch_id) ===
          String(member.registration_branch_id),
        "Existing invoice branch mismatch."
      );

    } else if (
      member.admission_fee_status !== "pending"
    ) {
      continue;
    }

    assert(
      String(member.registration_branch_id) ===
        String(EXPECTED.branchId),
      "Unexpected pending admission fee branch."
    );

    assert(
      member.admission_fee_currency ===
        EXPECTED.currency,
      "Unexpected admission fee currency."
    );

    const amountCents = moneyToCents(
      member.admission_fee_amount,
      { allowZero: false }
    );

    candidates.push({
      member,
      invoice: invoice || null,
      amountCents,
    });
  }

  const totalCents = candidates.reduce(
    (sum, candidate) =>
      sum + candidate.amountCents,
    0n
  );

  assert(
    candidates.length === EXPECTED.memberCount,
    `Expected ${EXPECTED.memberCount} members; found ${candidates.length}.`
  );

  assert(
    totalCents === EXPECTED.totalCents,
    `Expected LKR ${centsToMoney(EXPECTED.totalCents)}; found ${centsToMoney(totalCents)}.`
  );

  return candidates;
};

// Ensure the migration has never fabricated
// payments, refunds or waiver transactions.

const verifyNoTransactions = async (
  connection
) => {
  const [rows] = await connection.query(
    `SELECT
       (
         SELECT COUNT(*)
         FROM member_admission_payments p
         INNER JOIN member_admission_invoices i
           ON i.organization_id = p.organization_id
          AND i.id = p.invoice_id
         WHERE i.organization_id = ?
           AND i.source = 'legacy_pending'
       ) AS payments,

       (
         SELECT COUNT(*)
         FROM member_admission_refunds r
         INNER JOIN member_admission_payments p
           ON p.organization_id = r.organization_id
          AND p.id = r.payment_id
         INNER JOIN member_admission_invoices i
           ON i.organization_id = p.organization_id
          AND i.id = p.invoice_id
         WHERE i.organization_id = ?
           AND i.source = 'legacy_pending'
       ) AS refunds,

       (
         SELECT COUNT(*)
         FROM member_admission_invoice_waivers w
         INNER JOIN member_admission_invoices i
           ON i.organization_id = w.organization_id
          AND i.id = w.invoice_id
         WHERE i.organization_id = ?
           AND i.source = 'legacy_pending'
       ) AS waivers`,
    [
      EXPECTED.organizationId,
      EXPECTED.organizationId,
      EXPECTED.organizationId,
    ]
  );

  const counts = rows[0];

  assert(
    Number(counts.payments) === 0 &&
    Number(counts.refunds) === 0 &&
    Number(counts.waivers) === 0,
    "Migrated invoices already have financial transaction history."
  );
};

const main = async () => {
  const args = process.argv.slice(2);

  const mode = args.length === 0
    ? "--preview"
    : args[0];

  assert(
    args.length <= 1 &&
    [
      "--preview",
      "--dry-run",
      "--apply",
    ].includes(mode),
    "Use --preview, --dry-run or --apply."
  );

  // Never run the migration while the new
  // admission payment rollout is active.

  const {
    billingReady,
  } = require("../services/admissionBillingRollout");

  assert(
    billingReady === false,
    "Disable admission billing before migration."
  );

  const db = require("../config/db");

  let connection;
  let transactionStarted = false;

  try {
    connection = await db.getConnection();

    await connection.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"
    );

    await connection.query(
      mode === "--preview"
        ? "START TRANSACTION READ ONLY"
        : "START TRANSACTION"
    );

    transactionStarted = true;

    const [databaseRows] =
      await connection.query(
        "SELECT DATABASE() AS database_name"
      );

    assert(
      databaseRows[0].database_name ===
        "gym_management_db",
      "Unexpected database. Migration stopped."
    );

    console.log(
      "\n===== ADMISSION MIGRATION ====="
    );

    console.log("Mode:", mode);
    console.log(
      "Database:",
      databaseRows[0].database_name
    );

    const candidates = await loadCandidates(
      connection,
      mode !== "--preview"
    );

    await verifyNoTransactions(connection);

    console.table(
      candidates.map(({ member, invoice }) => ({
        member_id: member.id,
        member_code: member.member_code,
        branch_id: member.registration_branch_id,
        amount: member.admission_fee_amount,
        currency: member.admission_fee_currency,
        invoice: invoice
          ? invoice.invoice_number
          : "Not migrated",
      }))
    );

    console.log(
      "Verified members:",
      candidates.length
    );

    console.log(
      "Verified outstanding:",
      "LKR " + centsToMoney(EXPECTED.totalCents)
    );

    if (mode === "--preview") {
      await connection.rollback();

      transactionStarted = false;

      console.log(
        "\nPREVIEW SUCCESS: No records changed."
      );

      return;
    }

    let createdCount = 0;
    let existingCount = 0;

    const migrated = [];

    for (const candidate of candidates) {
      const result =
        await issuePendingAdmissionInvoice(
          connection,
          {
            organizationId:
              EXPECTED.organizationId,

            memberId:
              candidate.member.id,

            userId: null,

            source: "legacy_pending",
          }
        );

      if (result.created) {
        createdCount++;
      } else {
        existingCount++;
      }

      migrated.push({
        member_id: candidate.member.id,
        invoice_id: result.invoice_id,
        invoice_number: result.invoice_number,
        amount: result.total_amount,
        currency: result.currency_code,
      });
    }

    // Verify each account using the new ledger
    // before allowing the transaction to commit.

    let verifiedTotal = 0n;

    for (const candidate of candidates) {
      const account = await loadAdmissionAccount(
        connection,
        EXPECTED.organizationId,
        candidate.member.id
      );

      assert(
        account.invoice_status === "issued" &&
        account.invoice_source === "legacy_pending" &&
        account.payment_status === "pending",
        "Unexpected migrated invoice status."
      );

      assert(
        moneyToCents(account.billed_amount) ===
          candidate.amountCents &&
        moneyToCents(account.outstanding_amount) ===
          candidate.amountCents,
        "Migrated balance differs from original amount."
      );

      assert(
        moneyToCents(account.gross_paid_amount) === 0n &&
        moneyToCents(account.refunded_amount) === 0n &&
        moneyToCents(account.waived_amount) === 0n,
        "Unexpected financial transactions."
      );

      assert(
        account.currency_code === EXPECTED.currency &&
        String(account.branch_id) ===
          String(EXPECTED.branchId),
        "Migrated account currency or branch mismatch."
      );

      verifiedTotal += moneyToCents(
        account.outstanding_amount
      );
    }

    assert(
      verifiedTotal === EXPECTED.totalCents,
      "Final outstanding total does not match."
    );

    assert(
      createdCount + existingCount ===
        EXPECTED.memberCount,
      "Final invoice count does not match."
    );

    await verifyNoTransactions(connection);

    console.log(
      "\n===== VERIFIED MIGRATED INVOICES ====="
    );

    console.table(migrated);

    console.log("Created:", createdCount);
    console.log("Already existed:", existingCount);

    console.log(
      "Outstanding:",
      "LKR " + centsToMoney(verifiedTotal)
    );

    console.log("Payments: 0");
    console.log("Refunds: 0");
    console.log("Waivers: 0");

    if (mode === "--dry-run") {
      await connection.rollback();

      transactionStarted = false;

      console.log(
        "\nDRY RUN SUCCESS: All migration writes rolled back."
      );

    } else {
      await connection.commit();

      transactionStarted = false;

      console.log(
        "\nMIGRATION SUCCESS: Verified invoices committed."
      );
    }

  } catch (error) {
    if (connection && transactionStarted) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error(
          "ROLLBACK FAILED:",
          rollbackError.message
        );
      }
    }

    throw error;

  } finally {
    if (connection) {
      connection.release();
    }

    if (typeof db.end === "function") {
      await db.end();
    }
  }
};

main().catch(error => {
  console.error(
    "\nADMISSION MIGRATION FAILED:",
    error.message
  );

  process.exitCode = 1;
});