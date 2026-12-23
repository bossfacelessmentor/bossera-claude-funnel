import test from 'node:test';
import assert from 'node:assert/strict';
import { isFullRefund, resolveLuxeBuyerEmail } from '../netlify/functions/stripe-webhook.js';

test('only fully refunded charges qualify for LUXE access revocation', () => {
  assert.equal(isFullRefund({ refunded: true }), true);
  assert.equal(isFullRefund({ refunded: false }), false);
  assert.equal(isFullRefund({ refunded: false, amount_refunded: 500, amount: 9700 }), false);
  assert.equal(isFullRefund({}), false);
  assert.equal(isFullRefund(null), false);
});

test('resolves and normalizes buyer email from PaymentIntent receipt email', () => {
  assert.equal(
    resolveLuxeBuyerEmail({ receipt_email: '  BUYER@EXAMPLE.COM  ', metadata: { email: 'other@example.com' } }),
    'buyer@example.com',
  );
});

test('falls back to PaymentIntent metadata email', () => {
  assert.equal(resolveLuxeBuyerEmail({ metadata: { email: 'Buyer@Example.com' } }), 'buyer@example.com');
});

test('falls back to charge billing email for refunds', () => {
  assert.equal(resolveLuxeBuyerEmail({}, { billing_details: { email: 'Buyer@Example.com' } }), 'buyer@example.com');
});

test('returns null when no usable email exists', () => {
  assert.equal(resolveLuxeBuyerEmail({}, {}), null);
  assert.equal(resolveLuxeBuyerEmail({ receipt_email: '   ' }), null);
});
