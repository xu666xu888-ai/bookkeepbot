/**
 * Health route must actually read the database (Firestore emulator) and must not write.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/harness');

let srv;

before(async () => { srv = await h.startTestServer(); });
after(async () => { if (srv) await srv.close(); });

test('GET /health reports ok when Firestore is reachable', async () => {
    const res = await h.request(srv.base, '/health', { method: 'GET', token: null });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'ok');
    assert.equal(res.body.db, 'ok');
    assert.ok(res.body.time);
});

test('GET /health performs a read and creates nothing', async () => {
    await h.clearEmulator();
    const res = await h.request(srv.base, '/health', { method: 'GET', token: null });
    assert.equal(res.status, 200);

    for (const name of ['accounts', 'categories', 'transactions', 'bot_users', 'idempotency_keys', 'meta']) {
        const snap = await h.testFirestore.collection(name).get();
        assert.equal(snap.size, 0, `${name} must remain empty after a health check`);
    }
});
