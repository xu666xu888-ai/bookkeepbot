/** 批次寫入 API：原子性、冪等（Firestore emulator）。 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/harness');

let srv;
before(async () => { srv = await h.startTestServer(); });
after(async () => { await srv.close(); });
beforeEach(async () => { await h.clearEmulator(); });

const post = (path, body, opts = {}) => h.request(srv.base, path, { method: 'POST', body, ...opts });
const get = (path) => h.request(srv.base, path);

async function seed() {
    const account = (await post('/api/accounts', { name: '公積金' })).body;
    const category = (await post('/api/categories', { name: '薪水' })).body;
    return { account, category };
}

const item = (accountId, overrides = {}) => ({
    date: '2026-12-14', time: '10:00', item: '薪水', amount: 100, type: 'expense',
    account_id: accountId, category_id: null, ...overrides,
});

test('batch creates all rows with consecutive ids and joined names', async () => {
    const { account, category } = await seed();
    const res = await post('/api/transactions/batch', { transactions: [
        item(account.id, { item: 'a', amount: 10, category_id: category.id }),
        item(account.id, { item: 'b', amount: 20, type: 'income' }),
        item(account.id, { item: 'c', amount: -30 }),
    ] });

    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(res.body.data.map(r => r.id), [1, 2, 3]);
    assert.deepEqual(res.body.data.map(r => r.amount), [10, 20, 30]);
    assert.equal(res.body.data[0].category_name, '薪水');
    assert.equal(res.body.data[0].account_name, '公積金');

    const list = await get('/api/transactions');
    assert.equal(list.body.total, 3);
    const accounts = await get('/api/accounts');
    assert.equal(accounts.body[0].balance, 20 - 10 - 30);

    // 後續單筆建立接續批次用掉的編號
    const next = await post('/api/transactions', item(account.id, { item: 'd' }));
    assert.equal(next.body.id, 4);
});

test('batch is atomic: one invalid row writes nothing and names the row', async () => {
    const { account } = await seed();

    const badShape = await post('/api/transactions/batch', { transactions: [
        item(account.id), item(account.id, { amount: 0 }),
    ] });
    assert.equal(badShape.status, 400);
    assert.equal(badShape.body.index, 1);
    assert.match(badShape.body.error, /第 2 筆/);

    const badRelation = await post('/api/transactions/batch', { transactions: [
        item(account.id), item(account.id, { category_id: 999 }),
    ] });
    assert.equal(badRelation.status, 400);

    assert.equal((await get('/api/transactions')).body.total, 0);
    // 失敗的批次不可消耗編號
    assert.equal((await post('/api/transactions', item(account.id))).body.id, 1);
});

test('batch rejects empty, non-array and oversized input', async () => {
    const { account } = await seed();
    assert.equal((await post('/api/transactions/batch', {})).status, 400);
    assert.equal((await post('/api/transactions/batch', { transactions: [] })).status, 400);
    const tooMany = Array.from({ length: 51 }, () => item(account.id));
    assert.equal((await post('/api/transactions/batch', { transactions: tooMany })).status, 400);
    assert.equal((await get('/api/transactions')).body.total, 0);
});

test('batch idempotency: same key replays, changed content conflicts, nothing doubles', async () => {
    const { account } = await seed();
    const body = { transactions: [item(account.id, { item: 'a' }), item(account.id, { item: 'b' })] };
    const headers = { 'Idempotency-Key': 'batch-key-0001' };

    const first = await post('/api/transactions/batch', body, { headers });
    assert.equal(first.status, 201);

    const replay = await post('/api/transactions/batch', body, { headers });
    assert.equal(replay.status, 201);
    assert.equal(replay.headers.get('x-idempotent-replay'), 'true');
    assert.deepEqual(replay.body, first.body);

    const changed = await post('/api/transactions/batch',
        { transactions: [item(account.id, { item: 'a' })] }, { headers });
    assert.equal(changed.status, 409);

    assert.equal((await get('/api/transactions')).body.total, 2);
});

test('concurrent identical batches with one key create the rows exactly once', async () => {
    const { account } = await seed();
    const body = { transactions: [item(account.id, { item: 'a' }), item(account.id, { item: 'b' })] };
    const headers = { 'Idempotency-Key': 'batch-key-0002' };

    const results = await Promise.all(Array.from({ length: 4 }, () =>
        post('/api/transactions/batch', body, { headers })));
    assert.ok(results.every(r => r.status === 201), JSON.stringify(results.map(r => r.status)));
    assert.equal((await get('/api/transactions')).body.total, 2);
});

test('batch requires authentication', async () => {
    const res = await post('/api/transactions/batch', { transactions: [item(1)] }, { token: null });
    assert.equal(res.status, 401);
});

test('delete is transactional and reports unknown ids', async () => {
    const { account } = await seed();
    const created = (await post('/api/transactions', item(account.id))).body;
    const del = (id) => h.request(srv.base, `/api/transactions/${id}`, { method: 'DELETE' });

    assert.equal((await del(created.id)).status, 200);
    assert.equal((await del(created.id)).status, 404);
    assert.equal((await del('abc')).status, 404);
});
