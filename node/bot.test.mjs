import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  etParts, splitPnlFrac, lockoutReason, spreadFrac,
  qtyForBudget, momentumScore, occSymbol, daysBetween,
} from './bot.mjs';
import { bindNonce, base32Lower } from './bind.mjs';

test('etParts maps UTC to the New York session clock', () => {
  const p = etParts(new Date('2026-12-28T15:30:00Z'));
  assert.equal(p.day, '2026-12-28');
  assert.equal(p.minutes, 10 * 60 + 30);
  assert.equal(p.isSession, true);
  assert.equal(p.isFinal, false);
  const fin = etParts(new Date('2027-01-04T21:00:00Z'));
  assert.equal(fin.isFinal, true);
  const weekend = etParts(new Date('2027-01-02T15:30:00Z'));
  assert.equal(weekend.isSession, false);
});

test('split pnl and lockout rails', () => {
  assert.ok(Math.abs(splitPnlFrac(100800, 100000) - 0.008) < 1e-12);
  assert.equal(lockoutReason(-0.008, 0), 'day-stop');
  assert.equal(lockoutReason(-0.02, 0.005), 'day-stop');
  assert.equal(lockoutReason(0.01, 0.01), 'bank');
  assert.equal(lockoutReason(0.0035, 0.006), 'trail-bank');
  assert.equal(lockoutReason(0.004, 0.006), null);
  assert.equal(lockoutReason(-0.004, 0), null);
  assert.equal(lockoutReason(0.002, 0.002), null);
});

test('spread fraction honours the venue penalty band', () => {
  assert.equal(spreadFrac(9.0, 9.1), 0);
  assert.ok(Math.abs(spreadFrac(8.91, 9.16) - 0.0277) < 0.001);
  assert.ok(spreadFrac(1.0, 1.2) > 0.05);
  assert.equal(spreadFrac(0, 1), Infinity);
  assert.equal(spreadFrac(2, 1), Infinity);
});

test('qty sizing respects budget, step and caps', () => {
  assert.equal(qtyForBudget(1100, 516, 1, 1, 4), 2);
  assert.equal(qtyForBudget(400, 516, 1, 1, 4), 0);
  assert.equal(qtyForBudget(1000, 2230, 0.01, 0.01, 1), 0.44);
  assert.equal(qtyForBudget(1000, 78, 0.1, 0.1, 20), 12.8);
  assert.equal(qtyForBudget(100000, 100, 1, 1, 4), 4);
});

test('momentum score weights intraday most', () => {
  assert.ok(momentumScore(1, 0, 0) > momentumScore(0, 1, 0));
  assert.ok(momentumScore(0, 0, 1) > 0);
  assert.ok(momentumScore(-1, -1, -1) < 0);
});

test('occ symbol and day distance', () => {
  assert.equal(occSymbol('SPY', '2027-01-15', 'call', 740), 'SPY270115C00740000');
  assert.equal(occSymbol('QQQ', '2027-01-15', 'put', 680.5), 'QQQ270115P00680500');
  assert.equal(daysBetween('2026-12-28', '2027-01-15'), 18);
});

test('bind nonce shape is deterministic', () => {
  const a = bindNonce('predicted-options-all-week-01', 'acct', 'agt_x');
  const b = bindNonce('predicted-options-all-week-01', 'acct', 'agt_x');
  assert.equal(a, b);
  assert.match(a, /^mf1:[a-z2-7]{40}$/);
  assert.notEqual(a, bindNonce('predicted-options-all-week-01', 'acct', 'agt_y'));
  assert.equal(base32Lower(Buffer.from([0])), 'aa');
});
