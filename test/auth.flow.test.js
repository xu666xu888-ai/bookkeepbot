/** 登入流程：TOTP 必須帶 preAuth；存取碼有次數限制；preAuth 不能當登入 token。 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const h = require('./helpers/harness');
const { authenticator } = require('otplib');

let srv;
before(async () => { srv = await h.startTestServer(); await h.clearEmulator(); });
after(async () => { await srv.close(); });

// 每個測試用不同來源 IP，避免互相觸發次數限制（app 設定 trust proxy = 1）
let ipCounter = 0;
const freshIp = () => ({ 'X-Forwarded-For': `203.0.113.${++ipCounter}` });
const post = (path, body, headers) => h.request(srv.base, path, { method: 'POST', body, token: null, headers });

const ACCESS = process.env.BOT_ACCESS_TOKEN;
const totp = () => authenticator.generate(process.env.ADMIN_TOTP_SECRET);

function signedInitData(userId) {
    const params = new URLSearchParams({
        auth_date: String(Math.floor(Date.now() / 1000)),
        user: JSON.stringify({ id: userId, first_name: 'T' }),
    });
    const dataCheck = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(process.env.TELEGRAM_TOKEN).digest();
    params.set('hash', crypto.createHmac('sha256', secret).update(dataCheck).digest('hex'));
    return params.toString();
}

test('a correct TOTP code alone no longer logs in', async () => {
    const res = await post('/api/auth/login', { code: totp() }, freshIp());
    assert.equal(res.status, 401);
    assert.equal(res.body.code, 'need_access');
    assert.equal(res.body.token, undefined);
});

test('access code → preAuth → TOTP issues a working session token', async () => {
    const ip = freshIp();
    const gate = await post('/api/auth/telegram', { initData: '', accessToken: ACCESS }, ip);
    assert.equal(gate.status, 200);
    assert.equal(gate.body.status, 'need_totp');
    assert.ok(gate.body.preAuth);

    const wrong = await post('/api/auth/login', { code: '000000', preAuth: gate.body.preAuth }, ip);
    assert.equal(wrong.status, 401);
    assert.notEqual(wrong.body.code, 'need_access');

    const login = await post('/api/auth/login', { code: totp(), preAuth: gate.body.preAuth }, ip);
    assert.equal(login.status, 200);
    const list = await h.request(srv.base, '/api/accounts', { token: login.body.token });
    assert.equal(list.status, 200);
});

test('preAuth cannot be used as a session token, and a session token is not a preAuth', async () => {
    const gate = await post('/api/auth/telegram', { initData: '', accessToken: ACCESS }, freshIp());
    const asSession = await h.request(srv.base, '/api/accounts', { token: gate.body.preAuth });
    assert.equal(asSession.status, 401);

    const asPreAuth = await post('/api/auth/login', { code: totp(), preAuth: h.authToken() }, freshIp());
    assert.equal(asPreAuth.status, 401);
    assert.equal(asPreAuth.body.code, 'need_access');
});

test('Telegram user: unauthorized gets need_token without preAuth; after access code gets preAuth', async () => {
    const ip = freshIp();
    const initData = signedInitData(424242);

    const first = await post('/api/auth/telegram', { initData }, ip);
    assert.equal(first.body.status, 'need_token');
    assert.equal(first.body.preAuth, undefined);

    const wrong = await post('/api/auth/telegram', { initData, accessToken: 'nope' }, ip);
    assert.equal(wrong.status, 401);

    const authorized = await post('/api/auth/telegram', { initData, accessToken: ACCESS }, ip);
    assert.equal(authorized.body.status, 'need_totp');
    assert.ok(authorized.body.preAuth);

    // 已授權的 Telegram 帳號之後不需再輸入存取碼
    const again = await post('/api/auth/telegram', { initData }, freshIp());
    assert.equal(again.body.status, 'need_totp');
    assert.ok(again.body.preAuth);
});

test('tampered initData is rejected', async () => {
    const res = await post('/api/auth/telegram', { initData: signedInitData(1).replace('424242', '1') + '0' }, freshIp());
    assert.equal(res.status, 403);
});

test('access code guessing is locked after 5 failures, and a 200 in between does not reset it', async () => {
    const ip = freshIp();
    const initData = signedInitData(777);
    for (let i = 0; i < 4; i++) {
        assert.equal((await post('/api/auth/telegram', { initData: '', accessToken: `guess-${i}` }, ip)).status, 401);
    }
    // 未授權的 Telegram 帳號查詢會回 200（need_token）；不可因此歸零
    assert.equal((await post('/api/auth/telegram', { initData }, ip)).status, 200);
    assert.equal((await post('/api/auth/telegram', { initData: '', accessToken: 'guess-5' }, ip)).status, 401);

    const locked = await post('/api/auth/telegram', { initData: '', accessToken: ACCESS }, ip);
    assert.equal(locked.status, 429);
});
