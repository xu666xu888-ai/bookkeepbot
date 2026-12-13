const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/harness');
let srv;
before(async () => { srv = await h.startTestServer(); });
after(async () => { await srv.close(); });
test('webhook rejects missing/wrong secret and accepts authenticated empty update', async () => {
    const { webhookSecret } = require('../server/routes/telegram');
    for (const secret of ['', 'wrong']) {
        const res = await h.request(srv.base, '/api/telegram/webhook', { method: 'POST', body: {}, token: null,
            headers: { 'X-Telegram-Bot-Api-Secret-Token': secret } });
        assert.equal(res.status, 403);
    }
    process.env.BOT_ACCESS_TOKEN = 'local-test-access';
    const res = await h.request(srv.base, '/api/telegram/webhook', { method: 'POST', body: {}, token: null,
        headers: { 'X-Telegram-Bot-Api-Secret-Token': webhookSecret(process.env.BOT_ACCESS_TOKEN) } });
    assert.equal(res.status, 200);
});
test('production missing migration marker returns 503 and cannot create an account', async () => {
    await h.clearEmulator();
    const old = process.env.NODE_ENV;
    const fs = require('../server/firestore').getFirestore();
    process.env.NODE_ENV = 'production';
    const { createApp } = require('../server/app');
    const server = createApp().listen(0, '127.0.0.1');
    await require('events').once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        assert.equal((await h.request(base, '/health', { token: null })).status, 503);
        assert.equal((await h.request(base, '/api/accounts', { method: 'POST', body: { name: 'blocked' } })).status, 503);
        assert.equal((await fs.collection('accounts').get()).size, 0);
        await fs.collection('meta').doc('ledger').set({ schema_version: 1 });
        assert.equal((await h.request(base, '/health', { token: null })).status, 200);
    } finally { process.env.NODE_ENV = old; await new Promise(r => server.close(r)); }
});
test('spoofed first forwarded IP does not evade the configured proxy login limit', async () => {
    for (let i = 0; i < 5; i++) {
        const res = await h.request(srv.base, '/api/auth/login', { method: 'POST', token: null,
            body: { code: 'abcdef' }, headers: { 'X-Forwarded-For': `192.0.2.${i}, 198.51.100.7` } });
        assert.equal(res.status, 401);
    }
    const res = await h.request(srv.base, '/api/auth/login', { method: 'POST', token: null,
        body: { code: 'abcdef' }, headers: { 'X-Forwarded-For': '192.0.2.99, 198.51.100.7' } });
    assert.equal(res.status, 429);
});
