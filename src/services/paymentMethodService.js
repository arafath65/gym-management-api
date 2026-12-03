'use strict';

const PAYMENT_METHODS = new Set([
  'cash',
  'card',
  'bank_transfer',
  'cheque',
  'mobile_wallet',
  'online',
  'other',
]);

const CARD_TYPES = new Set([
  'visa',
  'mastercard',
  'amex',
]);

const TABLES = Object.freeze({
  membership: 'member_membership_payment_methods',
  program: 'member_program_payment_methods',
  admission: 'member_admission_payment_methods',
});

const CARD_PERMISSION =
  'member_billing.payments.receive.card';

const getTable = (scope) => {
  if (!Object.prototype.hasOwnProperty.call(TABLES, scope)) {
    throw new Error('Invalid payment method scope.');
  }

  return TABLES[scope];
};

const parseAmount = (value, ErrorClass) => {
  const fail = () => {
    throw new ErrorClass(
      400,
      'INVALID_PAYMENT_METHOD_AMOUNT',
      'Enter a positive payment amount with up to two decimal places.'
    );
  };

  if (
    typeof value !== 'string' &&
    typeof value !== 'number'
  ) {
    fail();
  }

  const raw = String(value).trim();

  if (!/^\d{1,10}(\.\d{1,2})?$/.test(raw)) {
    fail();
  }

  const [whole, fraction = ''] = raw.split('.');

  const cents =
    BigInt(whole) * 100n +
    BigInt(fraction.padEnd(2, '0'));

  if (cents <= 0n || cents > 999999999999n) {
    fail();
  }

  return {
    cents,
    value:
      `${cents / 100n}.` +
      String(cents % 100n).padStart(2, '0'),
  };
};

const normalizeReference = (value, ErrorClass) => {
  if (value == null || value === '') return null;

  if (
    typeof value !== 'string' ||
    value.trim().length > 120
  ) {
    throw new ErrorClass(
      400,
      'INVALID_PAYMENT_REFERENCE',
      'Payment reference must not exceed 120 characters.'
    );
  }

  return value.trim() || null;
};

const normalizePaymentMethods = ({
  methods,
  totalCents,
  permissions = [],
  ErrorClass,
}) => {
  const fail = (code, message, status = 400) => {
    throw new ErrorClass(status, code, message);
  };

  if (
    !Array.isArray(methods) ||
    methods.length === 0 ||
    methods.length > 20
  ) {
    fail(
      'INVALID_PAYMENT_METHODS',
      'Provide between 1 and 20 payment method entries.'
    );
  }

  let allocatedCents = 0n;

  const normalized = methods.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      fail(
        'INVALID_PAYMENT_METHOD_ENTRY',
        'Invalid payment method entry.'
      );
    }

    const allowedFields = new Set([
      'payment_method',
      'amount',
      'card_type',
      'payment_reference',
    ]);

    if (Object.keys(item).some((key) => !allowedFields.has(key))) {
      fail(
        'UNSUPPORTED_PAYMENT_METHOD_FIELDS',
        'Unsupported payment method fields.'
      );
    }

    const method =
      typeof item.payment_method === 'string'
        ? item.payment_method.trim().toLowerCase()
        : '';

    if (!PAYMENT_METHODS.has(method)) {
      fail(
        'INVALID_PAYMENT_METHOD',
        'Select a valid payment method.'
      );
    }

    const amount = parseAmount(item.amount, ErrorClass);

    const reference = normalizeReference(
      item.payment_reference,
      ErrorClass
    );

    let cardType = null;

    if (method === 'card') {
      if (
        !Array.isArray(permissions) ||
        !permissions.includes(CARD_PERMISSION)
      ) {
        fail(
          'CARD_PAYMENT_PERMISSION_REQUIRED',
          'You do not have permission to receive card payments.',
          403
        );
      }

      cardType =
        typeof item.card_type === 'string'
          ? item.card_type.trim().toLowerCase()
          : '';

      if (!CARD_TYPES.has(cardType)) {
        fail(
          'INVALID_CARD_TYPE',
          'Select Visa, Mastercard or AMEX.'
        );
      }

      if (!reference) {
        fail(
          'CARD_REFERENCE_REQUIRED',
          'Enter the card transaction reference number.'
        );
      }
    } else if (item.card_type != null && item.card_type !== '') {
      fail(
        'UNEXPECTED_CARD_TYPE',
        'Card type is only allowed for card payments.'
      );
    }

    allocatedCents += amount.cents;

    return {
      payment_method: method,
      amount: amount.value,
      card_type: cardType,
      payment_reference: reference,
    };
  });

  if (allocatedCents !== totalCents) {
    fail(
      'PAYMENT_METHOD_TOTAL_MISMATCH',
      'Payment method amounts must equal the total payment amount.'
    );
  }

  return normalized;
};

const getParentPaymentMethod = (methods) => {
  const uniqueMethods = new Set(
    methods.map((item) => item.payment_method)
  );

  return uniqueMethods.size === 1
    ? methods[0].payment_method
    : 'mixed';
};

const savePaymentMethods = async (
  connection,
  scope,
  organizationId,
  paymentId,
  methods
) => {
  const table = getTable(scope);

  for (const item of methods) {
    await connection.query(
      `INSERT INTO ${table}
       (
         organization_id,
         payment_id,
         payment_method,
         amount,
         card_type,
         payment_reference
       )
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        organizationId,
        paymentId,
        item.payment_method,
        item.amount,
        item.card_type,
        item.payment_reference,
      ]
    );
  }
};

const loadPaymentMethods = async (
  connection,
  scope,
  organizationId,
  paymentId
) => {
  const table = getTable(scope);

  const [rows] = await connection.query(
    `SELECT
       payment_method,
       amount,
       card_type,
       payment_reference
     FROM ${table}
     WHERE organization_id = ?
       AND payment_id = ?
     ORDER BY id ASC`,
    [organizationId, paymentId]
  );

  return rows.map((row) => ({
    payment_method: row.payment_method,
    amount: String(row.amount),
    card_type: row.card_type || null,
    payment_reference: row.payment_reference || null,
  }));
};

const samePaymentMethods = (left, right) => {
  const canonicalize = (items) =>
    items.map((item) =>
      JSON.stringify([
        item.payment_method,
        String(item.amount),
        item.card_type || null,
        item.payment_reference || null,
      ])
    ).sort();

  return JSON.stringify(canonicalize(left)) ===
    JSON.stringify(canonicalize(right));
};

module.exports = {
  normalizePaymentMethods,
  getParentPaymentMethod,
  savePaymentMethods,
  loadPaymentMethods,
  samePaymentMethods,
};