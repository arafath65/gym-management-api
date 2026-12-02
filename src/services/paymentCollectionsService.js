'use strict';

const PAYMENT_SCOPES = Object.freeze({
  membership: {
    parent: 'member_membership_payments',
    methods: 'member_membership_payment_methods',
  },
  program: {
    parent: 'member_program_payments',
    methods: 'member_program_payment_methods',
  },
});

const getGrossPaymentMethodBreakdown = async (
  connection,
  organizationId,
  branchId,
  options = {}
) => {
  const scopes = ['membership'];

  if (options.includeProgramPayments === true) {
    scopes.push('program');
  }

  const result = [];

  for (const scope of scopes) {
    const tables = PAYMENT_SCOPES[scope];

    const [rows] = await connection.query(
      `SELECT
         currency_code,
         payment_method,
         card_type,
         SUM(amount) AS gross_amount,
         COUNT(DISTINCT payment_id) AS receipt_count,
         COUNT(*) AS method_entry_count
       FROM (
         SELECT
           p.id AS payment_id,
           p.currency_code,
           CONVERT(d.payment_method USING utf8mb4) COLLATE utf8mb4_0900_ai_ci AS payment_method,
           CONVERT(d.card_type USING utf8mb4) COLLATE utf8mb4_0900_ai_ci AS card_type,
           d.amount

         FROM ${tables.parent} p

         INNER JOIN ${tables.methods} d
           ON d.organization_id = p.organization_id
          AND d.payment_id = p.id

         WHERE p.organization_id = ?
           AND p.branch_id = ?
           AND p.status = 'posted'

         UNION ALL

         SELECT
           p.id AS payment_id,
           p.currency_code,
           CONVERT(p.payment_method USING utf8mb4) COLLATE utf8mb4_0900_ai_ci AS payment_method,
           CONVERT(NULL USING utf8mb4) COLLATE utf8mb4_0900_ai_ci AS card_type,
           p.amount

         FROM ${tables.parent} p

         WHERE p.organization_id = ?
           AND p.branch_id = ?
           AND p.status = 'posted'
           AND NOT EXISTS (
             SELECT 1
             FROM ${tables.methods} d
             WHERE d.organization_id = p.organization_id
               AND d.payment_id = p.id
           )
       ) payment_entries

       GROUP BY
         currency_code,
         payment_method,
         card_type

       ORDER BY
         currency_code,
         payment_method,
         card_type`,
      [
        organizationId,
        branchId,
        organizationId,
        branchId,
      ]
    );

    for (const row of rows) {
      result.push({
        payment_scope: scope,
        currency_code: row.currency_code,
        payment_method: row.payment_method,
        card_type: row.card_type || null,
        gross_amount: String(row.gross_amount ?? '0.00'),
        receipt_count: Number(row.receipt_count || 0),
        method_entry_count: Number(row.method_entry_count || 0),
      });
    }
  }

  return result;
};

module.exports = {
  getGrossPaymentMethodBreakdown,
};