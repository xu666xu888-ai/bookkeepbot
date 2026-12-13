/**
 * API 測試工具：啟動真實 Express app、取得 JWT、清理 Firestore emulator。
 */
require('./setup');

const { once } = require('events');
const jwt = require('jsonwebtoken');
const { Firestore } = require('@google-cloud/firestore');

const PROJECT_ID = process.env.FIRESTORE_PROJECT_ID;

// 獨立的 Firestore client 供測試清理與斷言使用（模擬另一個 instance）
const testFirestore = new Firestore({ projectId: PROJECT_ID });

const COLLECTIONS = [
    'accounts', 'account_names',
    'categories', 'category_names',
    'transactions', 'bot_users', 'idempotency_keys', 'meta',
];

async function clearEmulator() {
    for (const name of COLLECTIONS) {
        try {
            await testFirestore.recursiveDelete(testFirestore.collection(name));
        } catch (err) {
            // recursiveDelete 在部分版本的 emulator 需逐筆刪除
            const snap = await testFirestore.collection(name).get();
            const batch = testFirestore.batch();
            snap.docs.forEach(d => batch.delete(d.ref));
            await batch.commit();
        }
    }
}

async function startTestServer() {
    const { createApp } = require('../../server/app');
    const app = createApp();
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    return {
        server,
        base,
        async close() {
            await new Promise(resolve => server.close(resolve));
            try {
                await require('../../server/db').terminateFirestore();
            } catch { /* ignore */ }
            try {
                await testFirestore.terminate();
            } catch { /* ignore */ }
        },
    };
}

function authToken() {
    return jwt.sign({ role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '15m' });
}

async function request(base, requestPath, options = {}) {
    const {
        method = 'GET',
        body,
        token = authToken(),
        headers = {},
        raw = false,
    } = options;

    const finalHeaders = { 'Content-Type': 'application/json', ...headers };
    if (token) finalHeaders.Authorization = `Bearer ${token}`;

    const res = await fetch(base + requestPath, {
        method,
        headers: finalHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
    });

    const text = await res.text();
    let payload = text;
    try { payload = text ? JSON.parse(text) : null; } catch { /* keep text */ }

    return raw ? { status: res.status, headers: res.headers, text, payload } : { status: res.status, headers: res.headers, body: payload };
}

module.exports = {
    PROJECT_ID,
    COLLECTIONS,
    testFirestore,
    clearEmulator,
    startTestServer,
    authToken,
    request,
};
