/**
 * DB-unavailable health check.
 *
 * 以 store seam 注入失敗的 healthCheck，驗證 route 會把資料庫故障轉成 503
 * （不建立空帳本、不回報 ok）。真實 Firestore 讀取由 test/health.test.js 覆蓋。
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('events');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN || 'test-telegram-token';
process.env.BOT_ACCESS_TOKEN = process.env.BOT_ACCESS_TOKEN || 'test-bot-token';
process.env.FIRESTORE_PROJECT_ID = process.env.FIRESTORE_PROJECT_ID || 'demo-bookkeep';
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8081';

let srv;

before(async () => {
    const db = require('../server/db');
    db.healthCheck = async () => { throw new Error('simulated database outage'); };

    const { createApp } = require('../server/app');
    const app = createApp();
    srv = app.listen(0, '127.0.0.1');
    await once(srv, 'listening');
});

after(async () => {
    if (srv) await new Promise(r => srv.close(r));
    try { await require('../server/db').terminateFirestore(); } catch { /* ignore */ }
});

test('GET /health returns 503 when the database read fails', async () => {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const res = await fetch(base + '/health');
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.status, 'error');
    assert.equal(body.db, 'unavailable');
});
