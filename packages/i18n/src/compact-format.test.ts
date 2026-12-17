import assert from 'node:assert/strict';
import test from 'node:test';
import { formatCompactBytes, formatCompactDuration, formatCompactTokens, formatQuotaBalance } from './compact-format';

test('formatCompactBytes formats bytes, KB, and MB with configurable MB precision', () => {
  assert.equal(formatCompactBytes(512), '512 B');
  assert.equal(formatCompactBytes(2048), '2.0 KB');
  assert.equal(formatCompactBytes(1.5 * 1024 * 1024), '1.5 MB');
  assert.equal(formatCompactBytes(1.5 * 1024 * 1024, { mbDecimals: 2 }), '1.50 MB');
  assert.equal(formatCompactBytes(-10), '0 B');
});

test('formatCompactDuration formats elapsed seconds and minutes deterministically', () => {
  assert.equal(formatCompactDuration(undefined, 2000), '');
  assert.equal(formatCompactDuration(1000, 1200), '1s');
  assert.equal(formatCompactDuration(1000, 46_000), '45s');
  assert.equal(formatCompactDuration(1000, 126_000), '2m 5s');
  assert.equal(formatCompactDuration(1000, undefined, { now: 66_000 }), '1m 5s');
});

test('formatCompactTokens formats small, K, and M ranges consistently', () => {
  assert.equal(formatCompactTokens(0), '0');
  assert.equal(formatCompactTokens(undefined, { zeroFallback: '' }), '');
  assert.equal(formatCompactTokens(420), '420');
  assert.equal(formatCompactTokens(128_000), '128K');
  assert.equal(formatCompactTokens(12_340, { thousandDecimals: 1 }), '12.3K');
  assert.equal(formatCompactTokens(1_000_000), '1M');
  assert.equal(formatCompactTokens(1_500_000), '1.5M');
  assert.equal(formatCompactTokens(1_250_000, { millionDecimals: 2 }), '1.25M');
});

test('formatQuotaBalance formats monetary balances with negative signs and credit ceilings', () => {
  assert.equal(formatQuotaBalance({ currency: 'CNY', amount: 48.2 }), '¥48.20');
  assert.equal(formatQuotaBalance({ currency: 'CNY', amount: -1.25 }), '-¥1.25');
  assert.equal(formatQuotaBalance({ currency: 'USD', amount: 14.6, total: 20 }), '$14.60 / $20.00');
  assert.equal(formatQuotaBalance({ currency: 'USD', amount: 0 }), '$0.00');
  assert.equal(formatQuotaBalance({ currency: 'EUR', amount: 12.5 }), '€12.50');
});
