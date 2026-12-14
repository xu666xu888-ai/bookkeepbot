/** Headless verification of the ledger view helpers (grouping, totals, local dates). */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');

let view;
before(async () => { view = await import('../client/src/ledgerView.js'); });

const tx = (id, date, amount, type = 'expense') => ({ id, date, time: '10:00', amount, type });

test('groups by month then day, preserving server order, with totals', () => {
    const months = view.groupByMonth([
        tx(5, '2026-12-13', 100, 'income'),
        tx(4, '2026-12-13', 30),
        tx(3, '2026-12-01', 20),
        tx(2, '2026-11-30', 50),
    ]);

    assert.deepEqual(months.map(m => m.month), ['2026-12', '2026-11']);
    assert.deepEqual({ income: months[0].income, expense: months[0].expense, net: months[0].net, count: months[0].count },
        { income: 100, expense: 50, net: 50, count: 3 });
    assert.deepEqual(months[0].days.map(d => [d.date, d.items.map(i => i.id), d.net]),
        [['2026-12-13', [5, 4], 70], ['2026-12-01', [3], -20]]);
    assert.equal(months[1].net, -50);
});

test('local date does not shift across the UTC day boundary', () => {
    // 本地時間凌晨 00:30；以 UTC 計算在 UTC+8 會變成前一天
    const justAfterMidnight = new Date(2026, 11, 14, 0, 30);
    assert.equal(view.localDateString(justAfterMidnight), '2026-12-14');
    assert.equal(view.localTimeString(justAfterMidnight), '00:30');
    assert.equal(view.formatDayLabel('2026-12-14', justAfterMidnight), '今天');
    assert.equal(view.formatDayLabel('2026-12-13', justAfterMidnight), '昨天');
    assert.equal(view.formatDayLabel('2026-12-01', justAfterMidnight), '12/1 週二');
});

test('money and month labels', () => {
    assert.equal(view.formatSigned(-1234.5), '-$1,234.5');
    assert.equal(view.formatSigned(0), '$0');
    assert.equal(view.formatMonthLabel('2026-12', new Date(2026, 11, 14)), '12 月');
    assert.equal(view.formatMonthLabel('2025-03', new Date(2026, 11, 14)), '2025 年 3 月');
});
