/**
 * Headless frontend verification for batch retry semantics.
 * 不需要瀏覽器：直接驗證批次狀態機（穩定 key、跳過已成功、只重試失敗）。
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');

let batch;

before(async () => {
    batch = await import('../client/src/batch.js');
});

test('batch items get unique stable keys and start pending', () => {
    const items = batch.createBatchItems([{ item: 'a' }, { item: 'b' }, { item: 'c' }]);
    assert.equal(items.length, 3);
    assert.equal(new Set(items.map(i => i._key)).size, 3);
    assert.ok(items.every(i => i._status === 'pending'));
});

test('a retry keeps the same key for the same draft', () => {
    let counter = 0;
    const items = batch.createBatchItems([{ item: 'a' }], () => `key-${++counter}`);
    assert.equal(items[0]._key, 'key-1');

    const failed = batch.withStatus(items, 0, 'error', '網路逾時');
    assert.equal(failed[0]._key, 'key-1', 'retry must reuse the original key');
    assert.equal(failed[0]._status, 'error');
});

test('successful items are never resent on partial failure', () => {
    const items = batch.createBatchItems([{ item: 'a' }, { item: 'b' }, { item: 'c' }]);
    let state = batch.withStatus(items, 0, 'success');
    state = batch.withStatus(state, 1, 'error', 'boom');

    assert.deepEqual(batch.pendingIndices(state), [1, 2], 'only failed/pending are retried');
    assert.equal(batch.batchProgress(state).done, 1);
    assert.equal(batch.batchProgress(state).pending, 2);

    // 重試 index 1，key 不變
    const originalKey = state[1]._key;
    state = batch.withStatus(state, 1, 'success');
    assert.equal(state[1]._key, originalKey);
    assert.deepEqual(batch.pendingIndices(state), [2]);
});

test('all-success batch has no pending work', () => {
    let items = batch.createBatchItems([{ item: 'a' }, { item: 'b' }]);
    items = batch.withStatus(items, 0, 'success');
    items = batch.withStatus(items, 1, 'success');
    assert.deepEqual(batch.pendingIndices(items), []);
    assert.equal(batch.batchProgress(items).pending, 0);
});
