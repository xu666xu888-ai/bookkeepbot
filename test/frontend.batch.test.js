/**
 * Headless frontend verification for batch save semantics.
 * 整批以單一請求原子寫入：內容不變的重試沿用同一個 key，內容改變就換新 key。
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');

let batch;

before(async () => {
    batch = await import('../client/src/batch.js');
});

test('a batch gets one stable key and keeps its items unchanged', () => {
    const b = batch.createBatch([{ item: 'a' }, { item: 'b' }], () => 'key-1');
    assert.equal(b.key, 'key-1');
    assert.deepEqual(b.items, [{ item: 'a' }, { item: 'b' }]);
});

test('removing an item changes the content, so the batch gets a new key', () => {
    let n = 0;
    const makeKey = () => `key-${++n}`;
    const b = batch.createBatch([{ item: 'a' }, { item: 'b' }, { item: 'c' }], makeKey);
    const next = batch.removeBatchItem(b, 1, makeKey);
    assert.deepEqual(next.items.map(i => i.item), ['a', 'c']);
    assert.notEqual(next.key, b.key);
    assert.equal(b.items.length, 3, 'original batch is not mutated');
});

test('payload normalizes amounts, types, ids and fills defaults', () => {
    const payload = batch.toBatchPayload([
        { item: '薪水', amount: -187355, isIncome: false, account_id: 4, category_id: 9, date: '2026-12-01', time: '09:30' },
        { item: '公積金', amount: '293300', isIncome: true, account_id: '', category_id: '', description: 'x' },
    ], { date: '2026-12-14', time: '10:00', account_id: 4 });

    assert.deepEqual(payload, [
        { date: '2026-12-01', time: '09:30', item: '薪水', amount: 187355, type: 'expense', description: '', account_id: 4, category_id: 9 },
        { date: '2026-12-14', time: '10:00', item: '公積金', amount: 293300, type: 'income', description: 'x', account_id: 4, category_id: null },
    ]);
});

test('batch totals split income and expense', () => {
    assert.deepEqual(batch.batchTotals([
        { amount: 100, isIncome: true }, { amount: 30 }, { amount: -20, isIncome: false },
    ]), { income: 100, expense: 50 });
});
