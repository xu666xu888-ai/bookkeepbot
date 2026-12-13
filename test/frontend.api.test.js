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
