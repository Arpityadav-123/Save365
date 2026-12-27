'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../js/domain.js');

test('target total for ₹1..₹365 equals ₹66,795', () => {
  let sum = 0;
  for (let i = 1; i <= 365; i++) sum += i;
  assert.equal(D.TARGET_TOTAL, 66795);
  assert.equal(sum, D.TARGET_TOTAL);
});

test('validateDepositAmount rejects invalid, out-of-range, decimals, and duplicates', () => {
  const completed = new Set([10, 23]);
  assert.equal(D.validateDepositAmount(0, completed).ok, false);
  assert.equal(D.validateDepositAmount(-5, completed).ok, false);
  assert.equal(D.validateDepositAmount(366, completed).ok, false);
  assert.equal(D.validateDepositAmount(12.5, completed).ok, false);
  assert.equal(D.validateDepositAmount('abc', completed).ok, false);
  assert.equal(D.validateDepositAmount(23, completed).code, 'ALREADY_COMPLETED');
  assert.deepEqual(D.validateDepositAmount('48', completed), { ok: true, amount: 48 });
  assert.deepEqual(D.validateDepositAmount(365, completed), { ok: true, amount: 365 });
});

test('calculateStats computes total, remaining, streak, multiple deposits same day, and milestones', () => {
  const today = '2026-12-25';
  const deposits = [
    { amount: 1, deposit_date: '2026-12-23', source: 'website' },
    { amount: 2, deposit_date: '2026-12-24', source: 'email' },
    { amount: 12, deposit_date: '2026-12-25', source: 'email' },
    { amount: 35, deposit_date: '2026-12-25', source: 'website' },
    // Defensive duplicate amount ignored in total
    { amount: 12, deposit_date: '2026-12-25', source: 'email' }
  ];
  const stats = D.calculateStats(deposits, today);
  assert.equal(stats.totalSaved, 50);
  assert.equal(stats.remaining, 66745);
  assert.equal(stats.completedCount, 4);
  assert.equal(stats.pendingCount, 361);
  assert.equal(stats.todayTotal, 47);
  assert.equal(stats.todayCount, 2);
  assert.equal(stats.dailyStreak, 3);
  assert.equal(stats.emailCount, 2);
  assert.equal(stats.websiteCount, 2);
});

test('calculateStreak keeps streak alive if user has not saved yet today but saved yesterday', () => {
  const deposits = [
    { amount: 1, deposit_date: '2026-12-23', source: 'website' },
    { amount: 2, deposit_date: '2026-12-24', source: 'website' }
  ];
  const s = D.calculateStreak(deposits, '2026-12-25');
  assert.equal(s.savedToday, false);
  assert.equal(s.current, 2);
  assert.equal(s.longest, 2);

  // Gap day breaks current streak
  const broken = D.calculateStreak(deposits, '2026-12-26');
  assert.equal(broken.current, 0);
  assert.equal(broken.longest, 2);
});

test('suggestAmount supports sequential, random, cap, and excludeAmount', () => {
  const deposits = [
    { amount: 1, deposit_date: '2026-12-20' },
    { amount: 2, deposit_date: '2026-12-21' }
  ];
  assert.equal(D.suggestAmount(deposits, 'sequential'), 3);
  assert.equal(D.suggestAmount(deposits, 'sequential', { excludeAmount: 3 }), 4);
  assert.equal(D.suggestAmount(deposits, 'random', { maxAmount: 5, rng: () => 0.99 }), 5);
  assert.equal(D.suggestAmount(deposits, 'random', { maxAmount: 5, rng: () => 0 }), 3);
});

test('getNewlyCrossedMilestones detects 10, 25, 50, 75, 100 crossings accurately', () => {
  assert.deepEqual(D.getNewlyCrossedMilestones(6679, 6680), [10]);
  assert.deepEqual(D.getNewlyCrossedMilestones(6680, 7000), []);
  assert.deepEqual(D.getNewlyCrossedMilestones(66794, 66795), [100]);
  assert.deepEqual(D.getNewlyCrossedMilestones(0, 17000), [10, 25]);
});

test('buildCalendarMonth produces accurate daily totals and intensity levels', () => {
  const deposits = [
    { amount: 20, deposit_date: '2026-12-05' },
    { amount: 180, deposit_date: '2026-12-05' },
    { amount: 365, deposit_date: '2026-12-25' }
  ];
  const cal = D.buildCalendarMonth(deposits, 2026, 11, '2026-12-25');
  assert.equal(cal.activeDays, 2);
  assert.equal(cal.monthTotal, 565);
  const d5 = cal.cells.find((c) => !c.empty && c.iso === '2026-12-05');
  const d25 = cal.cells.find((c) => !c.empty && c.iso === '2026-12-25');
  assert.equal(d5.total, 200);
  assert.equal(d5.count, 2);
  assert.equal(d5.level, 3);
  assert.equal(d25.isToday, true);
  assert.equal(d25.level, 4);
});

test('depositsToCsv neutralizes CSV formula injection', () => {
  const csv = D.depositsToCsv([
    { deposit_date: '2026-12-25', amount: 23, source: 'email', note: '=HYPERLINK("http://evil")', created_at: '2026-12-25T05:00:00Z' }
  ]);
  assert.ok(csv.includes('"\'=HYPERLINK(""http://evil"")"'));
});
