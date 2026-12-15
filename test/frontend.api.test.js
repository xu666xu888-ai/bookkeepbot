/**
 * Headless frontend API-layer verification:
 * - 已收到 HTTP 回應 → definitive error（可換新 key）
 * - 網路錯誤 → 非 definitive（必須沿用同一 key 重試）
 * - 重試時 Idempotency-Key 必須相同
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');

let api;
const calls = [];

function jsonResponse(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: (key) => (String(key).toLowerCase() === 'content-type' ? 'application/json' : null) },
        json: async () => body,
        text: async () => JSON.stringify(body),
    };
}

before(async () => {
    global.localStorage = {
        _v: null,
        getItem() { return this._v; },
        setItem(_k, v) { this._v = v; },
        removeItem() { this._v = null; },
    };
    global.window = { location: { reload() {} } };
    global.fetch = async (_path, options) => {
        calls.push(options);
        if (global.__nextFetchError) {
            const err = global.__nextFetchError;
            global.__nextFetchError = null;
            throw err;
        }
        return global.__nextResponse || jsonResponse(201, { id: 1 });
    };
    api = (await import('../client/src/api.js')).api;
});

test('HTTP 5xx response remains uncertain', async () => {
    calls.length = 0;
    global.__nextResponse = jsonResponse(500, { error: 'boom' });
    await assert.rejects(
        () => api.createTransaction({ item: 'x' }, { idempotencyKey: 'key-aaaaaaaa' }),
        (err) => {
            assert.equal(err.message, 'boom');
            assert.equal(err.status, 500);
            assert.equal(err.definitive, false);
            return true;
        }
    );
});

test('network failure is not definitive and retry reuses the same idempotency key', async () => {
    calls.length = 0;
    global.__nextFetchError = new TypeError('Failed to fetch');
    await assert.rejects(
        () => api.createTransaction({ item: 'x' }, { idempotencyKey: 'key-bbbbbbbb' }),
        (err) => {
            assert.notEqual(err.definitive, true, 'network error must stay uncertain');
            return true;
        }
    );

    global.__nextResponse = jsonResponse(201, { id: 7 });
    await api.createTransaction({ item: 'x' }, { idempotencyKey: 'key-bbbbbbbb' });

    assert.equal(calls.length, 2);
    assert.equal(calls[0].headers['Idempotency-Key'], 'key-bbbbbbbb');
    assert.equal(calls[1].headers['Idempotency-Key'], 'key-bbbbbbbb', 'retry must use the same key');
});

test('successful create returns the parsed body', async () => {
    global.__nextResponse = jsonResponse(201, { id: 42, item: '早餐' });
    const body = await api.createTransaction({ item: '早餐' }, { idempotencyKey: 'key-cccccccc' });
    assert.equal(body.id, 42);
});

test('a rejected login keeps the page and surfaces the server message and code', async () => {
    const { setToken, getToken } = await import('../client/src/api.js');
    let reloads = 0;
    global.window.location.reload = () => { reloads++; };
    setToken(null);

    global.__nextResponse = jsonResponse(401, { error: '請先完成存取驗證', code: 'need_access' });
    await assert.rejects(() => api.login('123456', 'stale'), (err) => {
        assert.equal(err.message, '請先完成存取驗證');
        assert.equal(err.code, 'need_access');
        return true;
    });
    assert.equal(reloads, 0);
    assert.equal(getToken(), null);
    assert.deepEqual(JSON.parse(calls.at(-1).body), { code: '123456', preAuth: 'stale' });
});

test('an expired session on a data request logs out and reloads', async () => {
    const { setToken, getToken } = await import('../client/src/api.js');
    let reloads = 0;
    global.window.location.reload = () => { reloads++; };
    setToken('expired-session');

    global.__nextResponse = jsonResponse(401, { error: 'Token 已過期或無效，請重新登入' });
    await assert.rejects(() => api.getAccounts());
    assert.equal(reloads, 1);
    assert.equal(getToken(), null);
});

test('batch create sends one request with one idempotency key', async () => {
    calls.length = 0;
    global.__nextResponse = jsonResponse(201, { data: [{ id: 1 }, { id: 2 }] });
    const res = await api.createTransactionsBatch([{ item: 'a' }, { item: 'b' }], { idempotencyKey: 'batch-key-0001' });
    assert.equal(res.data.length, 2);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers['Idempotency-Key'], 'batch-key-0001');
    assert.deepEqual(JSON.parse(calls[0].body), { transactions: [{ item: 'a' }, { item: 'b' }] });
});
