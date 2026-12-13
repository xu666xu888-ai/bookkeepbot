/**
 * Backup logical-snapshot seam.
 * 只使用 Firestore emulator；GCS/Sheets 以「未設定/不可達」情境驗證失敗被吞掉、不誤報。
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const h = require('./helpers/harness');

// 在載入 backup 模組前設定：GCS 指向不存在的 bucket 讓呼叫失敗；Sheets 未設定→跳過
process.env.GCS_BACKUP_BUCKET = 'bookkeep-nonexistent-bucket';
process.env.GCE_METADATA_HOST = '127.0.0.1:1';
delete process.env.GOOGLE_SHEET_ID;

const { getFirestore } = require('../server/firestore');
const { createStore } = require('../server/db');
const { ledgerDigest } = require('../server/ledger');
const backup = require('../server/services/sheetsBackup');

let store;

before(() => { store = createStore({ firestore: getFirestore() }); });
after(async () => {
    try { await require('../server/db').terminateFirestore(); } catch { /* ignore */ }
    try { await h.testFirestore.terminate(); } catch { /* ignore */ }
});
beforeEach(async () => { await h.clearEmulator(); });

async function seed() {
    const account = await store.createAccount('公積金');
    const category = await store.createCategory('飲食');
    await store.createTransaction({
        date: '2024-01-01', time: '10:00', item: '早餐', amount: 50,
        type: 'expense', description: '', account_id: account.id, category_id: category.id,
    });
    await store.createTransaction({
        date: '2024-01-02', time: '11:00', item: '薪水', amount: 5000,
        type: 'income', description: '', account_id: account.id, category_id: null,
    });
    return { account, category };
}

test('logical snapshot is schema-versioned, digest-stable and includes sequences', async () => {
    await seed();
    const snapshot = await backup.buildLogicalSnapshot();

    assert.equal(snapshot.schema_version, 1);
    assert.ok(snapshot.snapshot_seq >= 1);
    assert.equal(snapshot.counts.transactions, 2);
    assert.equal(snapshot.counts.accounts, 1);
    assert.equal(snapshot.digest, ledgerDigest(snapshot));

    const rows = await store.readLedgerRows();
    assert.equal(snapshot.digest, ledgerDigest(rows), 'snapshot digest must equal a fresh consistent read');
});

test('snapshot object names are ordered by stable sequence', () => {
    const older = backup.snapshotObjectName({ snapshot_seq: 9 });
    const newer = backup.snapshotObjectName({ snapshot_seq: 10 });
    assert.ok(older.includes('snapshot-0000000009-'));
    assert.ok(newer.includes('snapshot-0000000010-'));
    assert.ok(older < newer, 'lexical order must follow sequence order');
});

test('an older snapshot cannot claim/overwrite a newer Sheets write', async () => {
    const firestore = getFirestore();
    const lease1 = await backup.acquireSheetsLease(firestore, 'token-a');
    assert.equal(lease1, true);
    // 同一時間另一個 writer 不能取得鎖
    const lease2 = await backup.acquireSheetsLease(firestore, 'token-b');
    assert.equal(lease2, false);
    await backup.releaseSheetsLease(firestore, 'token-a');
    const lease3 = await backup.acquireSheetsLease(firestore, 'token-b');
    assert.equal(lease3, true);
    await backup.releaseSheetsLease(firestore, 'token-b');

    assert.equal(await backup.commitSheetsSeq(firestore, 5), true);
    assert.equal(await backup.commitSheetsSeq(firestore, 3), false, 'older seq must be rejected');
    const state = await backup.readSheetsState(firestore);
    assert.equal(Number(state.last_written_seq), 5);
});

test('GCS backup failure is contained and never throws', async () => {
    await seed();
    const snapshot = await backup.buildLogicalSnapshot();
    const result = await backup.syncToGcsBackup(snapshot);
    assert.ok(result && (result.error || result.skipped), 'failure must be reported as a value, not thrown');
});

test('triggerBackup resolves even when GCS/Sheets are unavailable (no misreported write failure)', async () => {
    await seed();
    await assert.doesNotReject(() => backup.triggerBackup());
    // 快照序號有前進，證明 triggerBackup 真的執行過
    const state = await getFirestore().collection('meta').doc('snapshot_seq').get();
    assert.ok(Number(state.data().seq) >= 1);
});

test('empty ledger does not overwrite existing backups', async () => {
    const snapshot = await backup.buildLogicalSnapshot();
    const gcs = await backup.syncToGcsBackup(snapshot);
    assert.equal(gcs.skipped, 'empty');
    const sheets = await backup.syncToSheets(snapshot);
    assert.equal(sheets.skipped, 'no-sheet-id');
});

 test('restored snapshot preserves request hash and rejects conflicting retry', async () => {
    const { account } = await seed();
    const payload = { date: '2024-02-01', time: '12:00', item: 'test', amount: 10,
        account_id: account.id, category_id: null, type: 'expense', description: '' };
    await store.createTransaction(payload, { idempotencyKey: 'restore-key-123' });
    const snapshot = await backup.buildLogicalSnapshot();
    await h.clearEmulator();
    await require('../server/migration').importLedger(getFirestore(), snapshot, { sourceHash: snapshot.digest });
    await assert.rejects(() => store.createTransaction({ ...payload, amount: 20 },
        { idempotencyKey: 'restore-key-123' }), /Idempotency-Key/);
});
