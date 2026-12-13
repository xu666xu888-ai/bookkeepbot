#!/usr/bin/env node
/**
 * 測試啟動器：確保 Firestore emulator 可用後，再執行 node --test。
 * - emulator/下載/cache 全部放在專案 .scratch 內（不重設 HOME），不寫入使用者 home。
 * - 若 FIRESTORE_EMULATOR_HOST 已有可連線的 emulator，直接重用。
 */
const { spawn, spawnSync } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SCRATCH = path.join(ROOT, '.scratch', 'firestore-upgrade');
const EMULATOR_HOME = path.join(ROOT, '.scratch', 'home');
const CONFIG = path.join(SCRATCH, 'firebase.json');
const HOST_PORT = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8081';
const [HOST, PORT] = HOST_PORT.split(':');

function canConnect(host, port, timeoutMs = 500) {
    return new Promise((resolve) => {
        const socket = net.connect({ host, port });
        const done = (ok) => { socket.destroy(); resolve(ok); };
        socket.setTimeout(timeoutMs);
        socket.once('connect', () => done(true));
        socket.once('timeout', () => done(false));
        socket.once('error', () => done(false));
    });
}

async function waitForPort(host, port, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await canConnect(host, port)) return true;
        await new Promise(r => setTimeout(r, 500));
    }
    return false;
}

function testFiles() {
    return fs.readdirSync(path.join(ROOT, 'test'))
        .filter(f => f.endsWith('.test.js'))
        .map(f => path.join('test', f));
}

async function main() {
    fs.mkdirSync(EMULATOR_HOME, { recursive: true });
    fs.mkdirSync(SCRATCH, { recursive: true });

    fs.writeFileSync(CONFIG, JSON.stringify({ emulators: {
        firestore: { host: HOST, port: Number(PORT) }, ui: { enabled: false }
    } }));
    let emulator = null;
    let startedHere = false;

    if (!(await canConnect(HOST, Number(PORT)))) {
        console.log(`▶ 啟動 Firestore emulator (${HOST_PORT})，cache 位於 .scratch`);
        fs.writeFileSync(path.join(SCRATCH, 'emulator.log'), '');
        const out = fs.openSync(path.join(SCRATCH, 'emulator.log'), 'a');
        emulator = spawn('firebase', [
            'emulators:start', '--only', 'firestore',
            '--config', CONFIG, '--project', 'demo-bookkeep',
        ], {
            cwd: SCRATCH,
            env: { ...process.env, FIREBASE_EMULATORS_PATH: path.join(EMULATOR_HOME, '.cache', 'firebase', 'emulators') },
            stdio: ['ignore', out, out],
        });
        startedHere = true;

        const ready = await waitForPort(HOST, Number(PORT), 120000);
        if (!ready) {
            console.error('❌ Firestore emulator 啟動逾時，請見 .scratch/firestore-upgrade/emulator.log');
            if (emulator) emulator.kill('SIGTERM');
            process.exit(1);
        }
    }

    const env = {
        ...process.env,
        NODE_ENV: 'test',
        FIRESTORE_EMULATOR_HOST: HOST_PORT,
        FIRESTORE_PROJECT_ID: process.env.FIRESTORE_PROJECT_ID || 'demo-bookkeep',
        GCE_METADATA_HOST: process.env.GCE_METADATA_HOST || '127.0.0.1:1',
    };

    const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...testFiles()], {
        cwd: ROOT,
        stdio: 'inherit',
        env,
    });

    if (startedHere && emulator) {
        emulator.kill('SIGTERM');
    }
    process.exit(result.status === null ? 1 : result.status);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
