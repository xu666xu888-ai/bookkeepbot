/**
 * Ledger HTTP API seam (Firestore emulator).
 * 這些測試取代 production SQLite 行為，必須在真實 emulator 上執行。
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/harness');

let srv;
let bootError = null;

before(async () => {
    try {
        srv = await h.startTestServer();
    } catch (err) {
        bootError = err;
    }
});

after(async () => {
    if (srv) await srv.close();
});

beforeEach(async () => {
    await h.clearEmulator();
});

function requireServer() {
    if (bootError) throw bootError;
}

async function get(path, opts = {}) {
    return h.request(srv.base, path, { method: 'GET', ...opts });
}
async function post(path, body, opts = {}) {
    return h.request(srv.base, path, { method: 'POST', body, ...opts });
}
async function put(path, body, opts = {}) {
    return h.request(srv.base, path, { method: 'PUT', body, ...opts });
}
async function del(path, opts = {}) {
    return h.request(srv.base, path, { method: 'DELETE', ...opts });
}

async function seedAccount(name = '公積金') {
    const res = await post('/api/accounts', { name });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body;
}

async function seedCategory(name = '飲食') {
    const res = await post('/api/categories', { name });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body;
}

async function seedTransaction(accountId, categoryId, overrides = {}) {
    const res = await post('/api/transactions', {
        date: '2024-01-01', time: '10:00', item: '早餐', amount: 50,
        type: 'expense', description: '', account_id: accountId,
        category_id: categoryId, ...overrides,
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body;
}

test('ledger data is persisted in Firestore collections (not SQLite)', async () => {
    requireServer();
    const account = await seedAccount();
    const category = await seedCategory();
    const tx = await seedTransaction(account.id, category.id, { item: 'Firestore 寫入', amount: 77 });

    const accountSnap = await h.testFirestore.collection('accounts').doc(String(account.id)).get();
    assert.equal(accountSnap.exists, true, 'account document should exist in Firestore');
    assert.equal(accountSnap.data().name, '公積金');
    assert.equal(typeof accountSnap.data().id, 'number');

    const txSnap = await h.testFirestore.collection('transactions').doc(String(tx.id)).get();
    assert.equal(txSnap.exists, true, 'transaction document should exist in Firestore');
    assert.equal(txSnap.data().item, 'Firestore 寫入');
    assert.equal(txSnap.data().amount, 77);
    assert.equal(txSnap.data().type, 'expense');
});

test('CRUD round-trip preserves JSON shape, joins and numeric ids', async () => {
    requireServer();
    const account = await seedAccount();
    const category = await seedCategory();

    assert.equal(typeof account.id, 'number');
    assert.equal(account.balance, 0);

    const created = await seedTransaction(account.id, category.id);
    assert.equal(typeof created.id, 'number');
    assert.equal(created.account_id, account.id);
    assert.equal(created.category_id, category.id);
    assert.equal(created.account_name, '公積金');
    assert.equal(created.category_name, '飲食');
    assert.equal(created.amount, 50);
    assert.equal(created.type, 'expense');
    assert.ok(created.created_at, 'created_at must be returned');

    const updated = await put(`/api/transactions/${created.id}`, {
        item: '更新後', amount: 88, type: 'income', description: '備註',
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.item, '更新後');
    assert.equal(updated.body.amount, 88);
    assert.equal(updated.body.type, 'income');
    assert.equal(updated.body.id, created.id);
    assert.equal(updated.body.account_name, '公積金');

    const deleted = await del(`/api/transactions/${created.id}`);
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, { message: '已刪除', id: created.id });

    const list = await get('/api/transactions');
    assert.equal(list.status, 200);
    assert.equal(list.body.total, 0);
});

test('list filtering, search, ordering and pagination match SQL semantics', async () => {
    requireServer();
    const account = await seedAccount();
    const other = await seedAccount('現金');
    const category = await seedCategory('飲食');
    const otherCat = await seedCategory('交通');

    const t1 = await seedTransaction(account.id, category.id, { date: '2024-01-01', time: '10:00', item: '早餐', amount: 50 });
    const t2 = await seedTransaction(account.id, category.id, { date: '2024-02-01', time: '09:00', item: '午餐', amount: 100, description: '公司聚餐' });
    const t3 = await seedTransaction(account.id, category.id, { date: '2024-02-01', time: '09:00', item: '晚餐', amount: 200 });
    const t4 = await seedTransaction(other.id, otherCat.id, { date: '2024-03-01', time: '08:00', item: '加油', amount: 300 });

    const all = await get('/api/transactions?limit=500');
    assert.deepEqual(all.body.data.map(r => r.id), [t4.id, t3.id, t2.id, t1.id]);
    assert.equal(all.body.total, 4);
    assert.equal(all.body.page, 1);
    assert.equal(all.body.limit, 500);

    const byAccount = await get(`/api/transactions?account_id=${other.id}`);
    assert.deepEqual(byAccount.body.data.map(r => r.id), [t4.id]);

    const byCategory = await get(`/api/transactions?category_id=${otherCat.id}`);
    assert.deepEqual(byCategory.body.data.map(r => r.id), [t4.id]);

    const byDate = await get('/api/transactions?date_from=2024-02-01&date_to=2024-02-28');
    assert.deepEqual(byDate.body.data.map(r => r.id), [t3.id, t2.id]);

    const bySearchItem = await get('/api/transactions?search=%E5%8D%88%E9%A4%90');
    assert.deepEqual(bySearchItem.body.data.map(r => r.id), [t2.id]);

    const bySearchDescription = await get('/api/transactions?search=%E8%81%9A%E9%A4%90');
    assert.deepEqual(bySearchDescription.body.data.map(r => r.id), [t2.id]);

    const paged = await get('/api/transactions?limit=2&page=2');
    assert.deepEqual(paged.body.data.map(r => r.id), [t2.id, t1.id]);
    assert.equal(paged.body.total, 4);
    assert.equal(paged.body.page, 2);
    assert.equal(paged.body.limit, 2);
});

test('account balance and totals follow income/expense semantics', async () => {
    requireServer();
    const account = await seedAccount();
    const category = await seedCategory();

    await seedTransaction(account.id, category.id, { amount: 100, type: 'income' });
    await seedTransaction(account.id, category.id, { amount: 40, type: 'expense' });
    const empty = await seedAccount('空的');

    const accounts = await get('/api/accounts');
    assert.equal(accounts.status, 200);
    const row = accounts.body.find(a => a.id === account.id);
    assert.equal(row.total_spent, 40);
    assert.equal(row.balance, 60);

    const emptyRow = accounts.body.find(a => a.id === empty.id);
    assert.equal(emptyRow.balance, 0);
    assert.equal(emptyRow.total_spent, 0);
});

test('idempotent replay: same key + same payload does not double-post', async () => {
    requireServer();
    const account = await seedAccount();
    const key = 'same-key-payload-001';
    const payload = { date: '2024-01-01', time: '10:00', item: '午餐', amount: 100, type: 'expense', account_id: account.id, category_id: null };

    const first = await post('/api/transactions', payload, { headers: { 'Idempotency-Key': key } });
    const second = await post('/api/transactions', payload, { headers: { 'Idempotency-Key': key } });

    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal(second.body.id, first.body.id);
    assert.equal(second.headers.get('x-idempotent-replay'), 'true');

    const snap = await h.testFirestore.collection('transactions').get();
    assert.equal(snap.size, 1, 'exactly one transaction must exist');
});

test('idempotency: same key with different payload returns 409', async () => {
    requireServer();
    const account = await seedAccount();
    const key = 'diff-payload-key-001';

    const first = await post('/api/transactions', {
        date: '2024-01-01', time: '10:00', item: 'A', amount: 10, account_id: account.id,
    }, { headers: { 'Idempotency-Key': key } });
    assert.equal(first.status, 201);

    const second = await post('/api/transactions', {
        date: '2024-01-01', time: '10:00', item: 'B', amount: 20, account_id: account.id,
    }, { headers: { 'Idempotency-Key': key } });
    assert.equal(second.status, 409);

    const snap = await h.testFirestore.collection('transactions').get();
    assert.equal(snap.size, 1);
});

test('legacy cached idempotency response is replayed compatibly', async () => {
    requireServer();
    const account = await seedAccount();
    const db = require('../server/db');
    const key = 'legacy-key-000001';
    const method = 'POST';
    const path = '/api/transactions/';
    const legacyRow = {
        id: 999, date: '2020-01-01', time: '00:00', item: 'legacy', amount: 1,
        type: 'expense', description: '', account_id: account.id, category_id: null,
        created_at: '2020-01-01 00:00:00', account_name: account.name, category_name: null,
    };

    await h.testFirestore.collection('idempotency_keys').doc(db.idempotencyDocId(method, path, key)).set({
        key, method, path, status_code: 201, response_body: JSON.stringify(legacyRow),
        created_at: '2020-01-01 00:00:00',
    });

    const res = await post('/api/transactions', {
        date: '2024-01-01', time: '10:00', item: 'new', amount: 5, account_id: account.id,
    }, { headers: { 'Idempotency-Key': key } });

    assert.equal(res.status, 201);
    assert.equal(res.body.id, 999);
    assert.equal(res.body.item, 'legacy');
    assert.equal(res.headers.get('x-idempotent-replay'), 'true');

    const snap = await h.testFirestore.collection('transactions').get();
    assert.equal(snap.size, 0, 'legacy replay must not create a new transaction');
});

test('concurrent same idempotency key (independent store instances) creates one row', async () => {
    requireServer();
    const account = await seedAccount();
    const db = require('../server/db');
    const { Firestore } = require('@google-cloud/firestore');

    const storeA = db.createStore({ firestore: new Firestore({ projectId: h.PROJECT_ID }) });
    const storeB = db.createStore({ firestore: new Firestore({ projectId: h.PROJECT_ID }) });

    const payload = {
        date: '2024-05-05', time: '12:00', item: '並發', amount: 33,
        type: 'expense', description: '', account_id: account.id, category_id: null,
    };
    const opts = { idempotencyKey: 'concurrent-instance-key', method: 'POST', path: '/api/transactions/' };

    const [a, b] = await Promise.all([
        storeA.createTransaction(payload, opts),
        storeB.createTransaction(payload, opts),
    ]);

    const idA = a.row ? a.row.id : a.body.id;
    const idB = b.row ? b.row.id : b.body.id;
    assert.equal(idA, idB, 'both instances must observe the same transaction id');

    const snap = await h.testFirestore.collection('transactions').get();
    assert.equal(snap.size, 1, 'exactly one transaction must exist under concurrency');
});

test('concurrent HTTP posts with same key create exactly one transaction', async () => {
    requireServer();
    const account = await seedAccount();
    const key = 'concurrent-http-key-1';
    const payload = { date: '2024-06-06', time: '06:06', item: 'HTTP並發', amount: 66, account_id: account.id };

    const [r1, r2] = await Promise.all([
        post('/api/transactions', payload, { headers: { 'Idempotency-Key': key } }),
        post('/api/transactions', payload, { headers: { 'Idempotency-Key': key } }),
    ]);

    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    assert.equal(r1.body.id, r2.body.id);

    const snap = await h.testFirestore.collection('transactions').get();
    assert.equal(snap.size, 1);
});

test('category deletion atomically unlinks transactions and deletes the category', async () => {
    requireServer();
    const account = await seedAccount();
    const category = await seedCategory('待刪分類');
    const t1 = await seedTransaction(account.id, category.id, { item: '一' });
    const t2 = await seedTransaction(account.id, category.id, { item: '二' });

    const res = await del(`/api/categories/${category.id}`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { message: '已刪除', id: category.id });

    const catSnap = await h.testFirestore.collection('categories').doc(String(category.id)).get();
    assert.equal(catSnap.exists, false);

    for (const id of [t1.id, t2.id]) {
        const snap = await h.testFirestore.collection('transactions').doc(String(id)).get();
        assert.equal(snap.exists, true, 'transaction must survive category deletion');
        assert.equal(snap.data().category_id, null, 'category reference must be unlinked');
    }

    const list = await get('/api/transactions');
    assert.equal(list.body.data.every(r => r.category_name === null), true);
});

test('account with transactions cannot be deleted; empty account can', async () => {
    requireServer();
    const account = await seedAccount();
    const empty = await seedAccount('空洞帳戶');
    const category = await seedCategory();
    await seedTransaction(account.id, category.id);

    const blocked = await del(`/api/accounts/${account.id}`);
    assert.equal(blocked.status, 409);
    assert.match(blocked.body.error, /1 筆交易/);

    const ok = await del(`/api/accounts/${empty.id}`);
    assert.equal(ok.status, 200);
    const snap = await h.testFirestore.collection('accounts').doc(String(empty.id)).get();
    assert.equal(snap.exists, false);
});

test('unique account and category names are enforced', async () => {
    requireServer();
    await seedAccount('唯一帳戶');
    const dupAccount = await post('/api/accounts', { name: '唯一帳戶' });
    assert.equal(dupAccount.status, 409);

    const cat = await seedCategory('唯一分類');
    const dupCat = await post('/api/categories', { name: '唯一分類' });
    assert.equal(dupCat.status, 409);

    const other = await seedAccount('另一個帳戶');
    const renameConflict = await put(`/api/accounts/${other.id}`, { name: '唯一帳戶' });
    assert.equal(renameConflict.status, 409);

    const renameSelf = await put(`/api/accounts/${other.id}`, { name: '另一個帳戶' });
    assert.equal(renameSelf.status, 200);

    const renameOk = await put(`/api/accounts/${other.id}`, { name: '改名成功' });
    assert.equal(renameOk.status, 200);
    assert.equal(renameOk.body.name, '改名成功');

    const oldNameFree = await post('/api/accounts', { name: '另一個帳戶' });
    assert.equal(oldNameFree.status, 201);
    void cat;
});

test('relationship integrity is enforced inside the transaction', async () => {
    requireServer();
    const account = await seedAccount();

    const badAccount = await post('/api/transactions', {
        date: '2024-01-01', time: '10:00', item: 'x', amount: 1, account_id: 999999,
    });
    assert.equal(badAccount.status, 400);

    const badCategory = await post('/api/transactions', {
        date: '2024-01-01', time: '10:00', item: 'x', amount: 1, account_id: account.id, category_id: 999999,
    });
    assert.equal(badCategory.status, 400);

    const snap = await h.testFirestore.collection('transactions').get();
    assert.equal(snap.size, 0, 'no partial transaction may be written on integrity failure');
});

test('transaction update and delete reject unknown ids', async () => {
    requireServer();
    const putRes = await put('/api/transactions/424242', { item: 'x' });
    assert.equal(putRes.status, 404);
    const delRes = await del('/api/transactions/424242');
    assert.equal(delRes.status, 404);
});

test('authentication errors return 401 without touching the ledger', async () => {
    requireServer();
    const noToken = await h.request(srv.base, '/api/transactions', { method: 'GET', token: null });
    assert.equal(noToken.status, 401);

    const badToken = await h.request(srv.base, '/api/transactions', { method: 'GET', token: 'not-a-jwt' });
    assert.equal(badToken.status, 401);
});

test('non-idempotent requests are not claimed as retry-safe', async () => {
    requireServer();
    const account = await seedAccount();
    // 沒有 Idempotency-Key 時，重複 POST 會建立兩筆（維持原本語意）
    await post('/api/transactions', { date: '2024-01-01', time: '10:00', item: 'x', amount: 1, account_id: account.id });
    await post('/api/transactions', { date: '2024-01-01', time: '10:00', item: 'x', amount: 1, account_id: account.id });
    const snap = await h.testFirestore.collection('transactions').get();
    assert.equal(snap.size, 2);
});

test('search retains SQLite LIKE wildcards and does not match across item/description boundary', async () => {
    const a=await seedAccount();
    await seedTransaction(a.id,null,{item:'ABC飯',description:'尾'});
    assert.equal((await get('/api/transactions?search='+encodeURIComponent('a_c%'))).body.total,1);
    assert.equal((await get('/api/transactions?search='+encodeURIComponent('飯\n尾'))).body.total,0);
});
