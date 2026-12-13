/**
 * Migration CLI seam — 使用真實 Firestore emulator 與暫存 SQLite fixture。
 * 私有 fixture（.scratch/firestore-upgrade/legacy.db）只在 emulator 內使用，永不輸出內容。
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const h = require('./helpers/harness');

const CLI = path.join(__dirname, '..', 'scripts', 'firestore-migrate.js');
const PRIVATE_FIXTURE = path.join(__dirname, '..', '.scratch', 'firestore-upgrade', 'legacy.db');

function runCli(args) {
    const res = spawnSync(process.execPath, [CLI, ...args], {
        encoding: 'utf8',
        env: { ...process.env },
    });
    return { code: res.status, stdout: (res.stdout || '').trim(), stderr: (res.stderr || '').trim() };
}

function runCliJson(args) {
    const res = runCli([...args, '--json']);
    let json = null;
    try { json = JSON.parse(res.stdout); } catch { /* leave null */ }
    return { ...res, json };
}

function sha256File(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function tempFile(name) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bookkeep-cli-'));
    return path.join(dir, name);
}

const SCHEMA = `
  CREATE TABLE accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, created_at TEXT DEFAULT (datetime('now','localtime')));
  CREATE TABLE categories (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL);
  CREATE TABLE transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, time TEXT NOT NULL, item TEXT NOT NULL,
    amount REAL NOT NULL, description TEXT DEFAULT '', account_id INTEGER NOT NULL, category_id INTEGER,
    created_at TEXT DEFAULT (datetime('now','localtime')), type TEXT NOT NULL DEFAULT 'expense'
  );
  CREATE TABLE bot_users (chat_id TEXT PRIMARY KEY, authorized INTEGER DEFAULT 0, authorized_at TEXT);
  CREATE TABLE idempotency_keys (key TEXT PRIMARY KEY, method TEXT NOT NULL, path TEXT NOT NULL, status_code INTEGER NOT NULL, response_body TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now','localtime')));
`;

/**
 * 產生隔離 fixture。sequences 可高於實際 id（模擬刪除後的高水位）。
 */
function makeFixture(filePath, options = {}) {
    const Database = require('better-sqlite3');
    const {
        accountName = '公積金',
        categories = ['飲食', '交通'],
        transactions = [],
        sequences = null,
        botUsers = [],
        idempotency = [],
    } = options;

    fs.rmSync(filePath, { force: true });
    const db = new Database(filePath);
    db.pragma('foreign_keys = ON');
    db.exec(SCHEMA);

    const accountId = db.prepare('INSERT INTO accounts (name, created_at) VALUES (?, ?)')
        .run(accountName, '2024-01-01 08:00:00').lastInsertRowid;
    const categoryIds = categories.map(name => db.prepare('INSERT INTO categories (name) VALUES (?)').run(name).lastInsertRowid);

    const insertTx = db.prepare(`INSERT INTO transactions (date, time, item, amount, type, description, account_id, category_id, created_at)
        VALUES (@date, @time, @item, @amount, @type, @description, @account_id, @category_id, @created_at)`);
    for (const t of transactions) {
        insertTx.run({
            date: t.date, time: t.time, item: t.item, amount: t.amount, type: t.type || 'expense',
            description: t.description || '', account_id: t.account_id ?? accountId,
            category_id: t.category_id === undefined ? categoryIds[0] : t.category_id,
            created_at: t.created_at || '2024-01-01 08:00:00',
        });
    }
    for (const u of botUsers) {
        db.prepare('INSERT INTO bot_users (chat_id, authorized, authorized_at) VALUES (?, ?, ?)')
            .run(u.chat_id, u.authorized ? 1 : 0, u.authorized_at || null);
    }
    for (const k of idempotency) {
        db.prepare('INSERT INTO idempotency_keys (key, method, path, status_code, response_body, created_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(k.key, k.method || 'POST', k.path || '/api/transactions/', k.status_code || 201, k.response_body, k.created_at || '2024-01-01 08:00:00');
    }
    if (sequences) {
        for (const [name, seq] of Object.entries(sequences)) {
            db.prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ?').run(seq, name);
        }
    }
    db.close();
    return filePath;
}

function defaultTransactions(count, itemPrefix = 'tx') {
    const list = [];
    for (let i = 1; i <= count; i++) {
        list.push({
            date: `2024-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
            time: `${String(i % 24).padStart(2, '0')}:00`,
            item: `${itemPrefix}-${i}`,
            amount: i * 10,
            type: i % 3 === 0 ? 'income' : 'expense',
            description: i % 2 === 0 ? `desc-${i}` : '',
        });
    }
    return list;
}

before(async () => {
    // 確認 emulator 可用
    const { getFirestore } = require('../server/firestore');
    await getFirestore().collection('accounts').limit(1).get();
});

after(async () => {
    try { await require('../server/db').terminateFirestore(); } catch { /* ignore */ }
    try { await h.testFirestore.terminate(); } catch { /* ignore */ }
});

beforeEach(async () => { await h.clearEmulator(); });

test('dry-run is machine-readable, reports counts/sequences and writes nothing', async () => {
    const fixture = makeFixture(tempFile('dry.db'), {
        categories: ['A', 'B', 'C'],
        transactions: defaultTransactions(5, 'SECRET_ITEM'),
        sequences: { accounts: 4, categories: 9, transactions: 171 },
        botUsers: [{ chat_id: '111', authorized: true }],
        idempotency: [{ key: 'legacy-key-1', response_body: '{"id":1}' }],
    });

    const res = runCliJson(['--mode', 'dry-run', '--source', fixture]);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.mode, 'dry-run');
    assert.deepEqual(res.json.source.counts, { accounts: 1, categories: 3, transactions: 5, bot_users: 1, idempotency_keys: 1 });
    assert.deepEqual(res.json.source.sequences, { accounts: 4, categories: 9, transactions: 171 });
    assert.equal(res.json.source.file_hash, sha256File(fixture));
    assert.ok(!res.stdout.includes('SECRET_ITEM'), 'dry-run output must not leak financial content');

    const accountsSnap = await h.testFirestore.collection('accounts').get();
    assert.equal(accountsSnap.size, 0, 'dry-run must not write');
});

test('import preserves rows, sequences high-water marks and keeps source immutable', async () => {
    const fixture = makeFixture(tempFile('import.db'), {
        categories: ['A', 'B', 'C'],
        transactions: defaultTransactions(4, 'SECRET_ITEM'),
        sequences: { accounts: 4, categories: 9, transactions: 171 },
        botUsers: [{ chat_id: '111', authorized: true }],
        idempotency: [{
            key: 'legacy-key-1', method: 'POST', path: '/api/transactions/', status_code: 201,
            response_body: '{"id":1,"item":"SECRET_ITEM-x"}', created_at: '2024-01-01 08:00:00',
        }],
    });
    const before = sha256File(fixture);

    const res = runCliJson(['--mode', 'import', '--source', fixture]);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.status, 'imported');
    assert.equal(res.json.verified, true);
    assert.ok(!res.stdout.includes('SECRET_ITEM'), 'import output must not leak financial content');

    assert.equal(sha256File(fixture), before, 'source file must not change');

    const accounts = await h.testFirestore.collection('accounts').get();
    assert.equal(accounts.size, 1);
    const transactions = await h.testFirestore.collection('transactions').get();
    assert.equal(transactions.size, 4);
    assert.equal(transactions.docs.some(d => String(d.data().item).startsWith('SECRET_ITEM')), true);

    const seqDoc = await h.testFirestore.collection('meta').doc('sequences').get();
    assert.deepEqual(seqDoc.data(), { accounts: 4, categories: 9, transactions: 171, updated_at: seqDoc.data().updated_at });

    const idem = await h.testFirestore.collection('idempotency_keys').get();
    assert.equal(idem.size, 1);
    assert.equal(idem.docs[0].data().response_body, '{"id":1,"item":"SECRET_ITEM-x"}');
    assert.equal(idem.docs[0].data().request_hash, undefined, 'legacy idempotency records keep no request hash');
});

test('verify matches source and detects target tampering', async () => {
    const fixture = makeFixture(tempFile('verify.db'), {
        categories: ['A', 'B'],
        transactions: defaultTransactions(6, 'ITEM'),
        sequences: { accounts: 2, categories: 5, transactions: 20 },
    });

    const imported = runCliJson(['--mode', 'import', '--source', fixture]);
    assert.equal(imported.code, 0, imported.stderr);

    const verified = runCliJson(['--mode', 'verify', '--source', fixture]);
    assert.equal(verified.code, 0, verified.stderr);
    assert.equal(verified.json.verified, true);
    assert.equal(verified.json.status, 'match');

    const tampered = await h.testFirestore.collection('transactions').limit(1).get();
    await tampered.docs[0].ref.set({ amount: 999999 }, { merge: true });

    const afterTamper = runCliJson(['--mode', 'verify', '--source', fixture]);
    assert.equal(afterTamper.code, 2);
    assert.equal(afterTamper.json.ok, false);
    assert.equal(afterTamper.json.verified, false);
    assert.ok(afterTamper.json.problems.length > 0);
});

test('same-source re-import is safe and does not duplicate', async () => {
    const fixture = makeFixture(tempFile('rerun.db'), {
        categories: ['A'],
        transactions: defaultTransactions(3, 'ITEM'),
        sequences: { accounts: 1, categories: 1, transactions: 3 },
    });

    const first = runCliJson(['--mode', 'import', '--source', fixture]);
    assert.equal(first.code, 0, first.stderr);

    const second = runCliJson(['--mode', 'import', '--source', fixture]);
    assert.equal(second.code, 0, second.stderr);
    assert.equal(second.json.status, 'already-imported');
    assert.equal(second.json.verified, true);

    const transactions = await h.testFirestore.collection('transactions').get();
    assert.equal(transactions.size, 3, 're-import must not duplicate');
});

test('nonempty target with a different source is refused (no overwrite)', async () => {
    const fixtureA = makeFixture(tempFile('a.db'), {
        accountName: 'A帳戶', categories: ['A'], transactions: defaultTransactions(2, 'AAA'),
        sequences: { accounts: 1, categories: 1, transactions: 2 },
    });
    const fixtureB = makeFixture(tempFile('b.db'), {
        accountName: 'B帳戶', categories: ['B'], transactions: defaultTransactions(2, 'BBB'),
        sequences: { accounts: 7, categories: 7, transactions: 7 },
    });

    assert.equal(runCliJson(['--mode', 'import', '--source', fixtureA]).code, 0);

    const refused = runCliJson(['--mode', 'import', '--source', fixtureB]);
    assert.equal(refused.code, 1);
    assert.equal(refused.json.ok, false);
    assert.equal(refused.json.error.code, 'TARGET_NONEMPTY');

    const accounts = await h.testFirestore.collection('accounts').get();
    assert.equal(accounts.size, 1);
    assert.equal(accounts.docs[0].data().name, 'A帳戶', 'existing target must be untouched');
});

test('null-category transactions and joins survive migration exactly', async () => {
    const fixture = makeFixture(tempFile('nullcat.db'), {
        categories: ['A'],
        transactions: [
            { date: '2024-01-01', time: '10:00', item: 'x', amount: 5, category_id: null },
            { date: '2024-01-02', time: '11:00', item: 'y', amount: 6, category_id: 1 },
        ],
        sequences: { accounts: 1, categories: 1, transactions: 2 },
    });

    const res = runCliJson(['--mode', 'import', '--source', fixture]);
    assert.equal(res.code, 0, res.stderr);
    const rows = await h.testFirestore.collection('transactions').get();
    const sorted = rows.docs.map(d => d.data()).sort((a, b) => a.id - b.id);
    assert.equal(sorted[0].category_id, null);
    assert.equal(sorted[1].category_id, 1);
});

test('restore from logical snapshot imports and verifies; refuses different nonempty target', async () => {
    const fixture = makeFixture(tempFile('snap-src.db'), {
        categories: ['A', 'B'], transactions: defaultTransactions(4, 'SNAP'),
        sequences: { accounts: 3, categories: 6, transactions: 30 },
        botUsers: [{ chat_id: '222', authorized: false }],
    });
    assert.equal(runCliJson(['--mode', 'import', '--source', fixture]).code, 0);

    const { createStore } = require('../server/db');
    const { buildSnapshot } = require('../server/migration');
    const store = createStore({ firestore: h.testFirestore });
    const rows = await store.readLedgerRows();
    const snapshot = buildSnapshot(rows, { snapshotSeq: 1 });
    const snapshotPath = tempFile('snapshot.json');
    fs.writeFileSync(snapshotPath, JSON.stringify(snapshot));

    // verify-snapshot against the same target
    const verified = runCliJson(['--mode', 'verify-snapshot', '--snapshot', snapshotPath]);
    assert.equal(verified.code, 0, verified.stderr);
    assert.equal(verified.json.verified, true);

    // clear target, restore from snapshot
    await h.clearEmulator();
    const restored = runCliJson(['--mode', 'restore', '--snapshot', snapshotPath]);
    assert.equal(restored.code, 0, restored.stderr);
    assert.equal(restored.json.verified, true);

    const transactions = await h.testFirestore.collection('transactions').get();
    assert.equal(transactions.size, 4);
    const seqDoc = await h.testFirestore.collection('meta').doc('sequences').get();
    assert.equal(seqDoc.data().transactions, 30);

    // a different source must not overwrite the restored target
    const other = makeFixture(tempFile('other.db'), {
        accountName: 'OTHER', categories: ['Z'], transactions: defaultTransactions(1, 'OTHER'),
    });
    assert.equal(runCliJson(['--mode', 'import', '--source', other]).json.error.code, 'TARGET_NONEMPTY');
});

test('private 157-row legacy fixture migrates and verifies equivalently (emulator only)', { skip: !fs.existsSync(PRIVATE_FIXTURE) }, async () => {
    const before = sha256File(PRIVATE_FIXTURE);

    const dry = runCliJson(['--mode', 'dry-run', '--source', PRIVATE_FIXTURE]);
    assert.equal(dry.code, 0, dry.stderr);
    assert.deepEqual(dry.json.source.counts, {
        accounts: 1, categories: 9, transactions: 157, bot_users: 2, idempotency_keys: 8,
    });
    assert.deepEqual(dry.json.source.sequences, { accounts: 4, categories: 9, transactions: 171 });

    const imported = runCliJson(['--mode', 'import', '--source', PRIVATE_FIXTURE]);
    assert.equal(imported.code, 0, imported.stderr);
    assert.equal(imported.json.verified, true);

    const verified = runCliJson(['--mode', 'verify', '--source', PRIVATE_FIXTURE]);
    assert.equal(verified.code, 0, verified.stderr);
    assert.equal(verified.json.verified, true);

    assert.equal(sha256File(PRIVATE_FIXTURE), before, 'private fixture must never be modified');

    // output must not contain any transaction item from the private ledger
    const transactions = await h.testFirestore.collection('transactions').get();
    const sampleItem = String(transactions.docs[0].data().item);
    assert.equal(imported.stdout.includes(sampleItem), false);
});

test('actual production GCS snapshot restores into emulator and matches preserved SQLite', {
    skip: !fs.existsSync(path.join(path.dirname(PRIVATE_FIXTURE), 'production-snapshot.json'))
}, async () => {
    const snapshot = path.join(path.dirname(PRIVATE_FIXTURE), 'production-snapshot.json');
    const restored = runCliJson(['--mode', 'restore', '--snapshot', snapshot]);
    assert.equal(restored.code, 0, restored.stderr);
    assert.equal(restored.json.verified, true);
    const verified = runCliJson(['--mode', 'verify', '--source', PRIVATE_FIXTURE]);
    assert.equal(verified.code, 0, verified.stderr);
    assert.equal(verified.json.verified, true);
    assert.equal(verified.json.target.counts.transactions, 157);
});
