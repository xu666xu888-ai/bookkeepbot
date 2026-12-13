/**
 * Fail-closed configuration: 缺少 Firestore 設定或 production 誤用 emulator 時，
 * 服務必須在啟動時就失敗，不得自動建立空帳本。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function cleanEnv(overrides = {}) {
    const env = {
        ...process.env,
        JWT_SECRET: 'test-jwt-secret',
        TELEGRAM_TOKEN: 'test-telegram-token',
        ...overrides,
    };
    for (const key of ['FIRESTORE_PROJECT_ID', 'GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'FIRESTORE_EMULATOR_HOST']) {
        if (!(key in overrides)) delete env[key];
    }
    return env;
}

function requireApp(env) {
    return spawnSync(process.execPath, ['-e', "require('./server/app')"], {
        cwd: ROOT,
        encoding: 'utf8',
        env,
    });
}

test('production without Firestore project id fails to start', () => {
    const res = requireApp(cleanEnv({ NODE_ENV: 'production' }));
    assert.notEqual(res.status, 0, 'startup must fail closed');
    assert.match(res.stderr, /Firestore 設定缺失/);
});

test('production rejects emulator host (emulator is local-test only)', () => {
    const res = requireApp(cleanEnv({
        NODE_ENV: 'production',
        FIRESTORE_PROJECT_ID: 'demo-bookkeep',
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8081',
    }));
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /生產環境不得使用/);
});

test('emulator configuration is accepted outside production', () => {
    const res = requireApp(cleanEnv({
        NODE_ENV: 'test',
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8081',
    }));
    assert.equal(res.status, 0, res.stderr);
});
