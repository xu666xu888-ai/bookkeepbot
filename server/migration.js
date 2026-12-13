/**
 * Migration / restore engine.
 *
 * 讀取唯讀 SQLite 或邏輯快照，匯入空白的 Firestore 目標，並以 digest 逐欄核對。
 * 任何不一致都 fail closed，且輸出只含 hash / counts，不含財務內容。
 */
const fs = require('fs');
const crypto = require('crypto');
const { SCHEMA_VERSION, nameDocId, META_DOCS, COLLECTIONS } = require('./firestore');
const { createStore } = require('./store');
const { normalizeLedger, ledgerDigest, ledgerCounts } = require('./ledger');

class MigrationError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'MigrationError';
        this.code = code;
    }
}

const LEDGER_COLLECTIONS = [
    COLLECTIONS.accounts,
    COLLECTIONS.accountNames,
    COLLECTIONS.categories,
    COLLECTIONS.categoryNames,
    COLLECTIONS.transactions,
    COLLECTIONS.botUsers,
    COLLECTIONS.idempotencyKeys,
];

function sha256File(filePath) {
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(filePath));
    return hash.digest('hex');
}

function hasColumn(db, table, column) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    return cols.some(c => c.name === column);
}

/**
 * 讀取 SQLite 帳本（唯讀、不修改來源）。
 */
function readSqliteRows(sourcePath) {
    const Database = require('better-sqlite3');
    const db = new Database(sourcePath, { readonly: true, fileMustExist: true });
    try {
        const hasType = hasColumn(db, 'transactions', 'type');
        const typeExpr = hasType ? 'type' : "'expense' AS type";

        const rows = {
            sequences: { accounts: 0, categories: 0, transactions: 0 },
            accounts: db.prepare('SELECT id, name, created_at FROM accounts ORDER BY id').all(),
            categories: db.prepare('SELECT id, name FROM categories ORDER BY id').all(),
            transactions: db.prepare(
                `SELECT id, date, time, item, amount, ${typeExpr}, description, account_id, category_id, created_at
                 FROM transactions ORDER BY id`
            ).all(),
            bot_users: db.prepare('SELECT chat_id, authorized, authorized_at FROM bot_users ORDER BY chat_id').all(),
            idempotency_keys: db.prepare(
                'SELECT key, method, path, status_code, response_body, created_at FROM idempotency_keys ORDER BY key'
            ).all(),
        };

        try {
            const seqRows = db.prepare('SELECT name, seq FROM sqlite_sequence').all();
            for (const row of seqRows) {
                if (Object.prototype.hasOwnProperty.call(rows.sequences, row.name)) {
                    rows.sequences[row.name] = Number(row.seq);
                }
            }
        } catch {
            // 沒有 sqlite_sequence（例如從未 AUTOINCREMENT 寫入）時維持 0
        }

        return rows;
    } finally {
        db.close();
    }
}

function readSnapshotFile(snapshotPath) {
    const raw = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
    if (!raw || typeof raw !== 'object') {
        throw new MigrationError('BAD_SNAPSHOT', '快照格式錯誤');
    }
    if (raw.schema_version !== SCHEMA_VERSION || typeof raw.digest !== 'string') {
        throw new MigrationError('BAD_SNAPSHOT', '快照版本或 digest 缺失');
    }
    const ledger = {
        sequences: raw.sequences || {},
        accounts: raw.accounts || [],
        categories: raw.categories || [],
        transactions: raw.transactions || [],
        bot_users: raw.bot_users || [],
        idempotency_keys: raw.idempotency_keys || [],
    };
    const digest = ledgerDigest(ledger);
    if (raw.digest !== digest) {
        throw new MigrationError('SNAPSHOT_DIGEST_MISMATCH', '快照 digest 與內容不一致');
    }
    return {
        schema_version: raw.schema_version || SCHEMA_VERSION,
        snapshot_seq: Number(raw.snapshot_seq || 0),
        generated_at: raw.generated_at || null,
        digest,
        counts: ledgerCounts(ledger),
        ...ledger,
    };
}

function buildSnapshot(rows, { snapshotSeq = 0 } = {}) {
    return {
        schema_version: SCHEMA_VERSION,
        snapshot_seq: snapshotSeq,
        generated_at: new Date().toISOString(),
        digest: ledgerDigest(rows),
        counts: ledgerCounts(rows),
        sequences: normalizeLedger(rows).sequences,
        accounts: normalizeLedger(rows).accounts,
        categories: normalizeLedger(rows).categories,
        transactions: normalizeLedger(rows).transactions,
        bot_users: normalizeLedger(rows).bot_users,
        idempotency_keys: normalizeLedger(rows).idempotency_keys,
    };
}

async function hasLedgerData(firestore) {
    for (const name of LEDGER_COLLECTIONS) {
        const snap = await firestore.collection(name).limit(1).get();
        if (!snap.empty) return { nonempty: true, collection: name };
    }
    for (const docName of [META_DOCS.sequences, META_DOCS.ledger]) {
        const doc = await firestore.collection(COLLECTIONS.meta).doc(docName).get();
        if (doc.exists) return { nonempty: true, collection: `meta/${docName}` };
    }
    return { nonempty: false };
}

async function targetStatus(firestore) {
    const marker = await firestore.collection(COLLECTIONS.meta).doc(META_DOCS.ledger).get();
    if (marker.exists) {
        return { nonempty: true, marker: marker.data() };
    }
    const check = await hasLedgerData(firestore);
    return { nonempty: check.nonempty, collection: check.collection || null, marker: null };
}

function estimateWrites(rows) {
    return rows.accounts.length * 2 + rows.categories.length * 2 +
        rows.transactions.length + rows.bot_users.length + rows.idempotency_keys.length + 2;
}

/**
 * 匯入 Firestore。目標非空且來源不同即拒絕；相同來源重跑安全。
 */
async function importLedger(firestore, rows, { sourceHash, sourceLabel = null } = {}) {
    const normalized = normalizeLedger(rows);
    const markerRef = firestore.collection(COLLECTIONS.meta).doc(META_DOCS.ledger);
    const sequencesRef = firestore.collection(COLLECTIONS.meta).doc(META_DOCS.sequences);

    const existing = await markerRef.get();
    if (existing.exists) {
        if (existing.data().source_hash === sourceHash) {
            return { status: 'already-imported', digest: ledgerDigest(rows), counts: ledgerCounts(rows) };
        }
        throw new MigrationError('TARGET_NONEMPTY', '目標已有不同來源的帳本資料，拒絕覆蓋');
    }

    const dataCheck = await hasLedgerData(firestore);
    if (dataCheck.nonempty) {
        throw new MigrationError('TARGET_NONEMPTY', `目標非空（${dataCheck.collection}），拒絕覆蓋`);
    }

    const writes = estimateWrites(normalized);
    if (writes > 450) {
        throw new MigrationError('LEDGER_TOO_LARGE', `單一 transaction 寫入數 ${writes} 超過安全上限`);
    }

    const migratedAt = new Date().toISOString();
    await firestore.runTransaction(async (tx) => {
        const freshMarker = await tx.get(markerRef);
        if (freshMarker.exists) {
            throw new MigrationError('TARGET_NONEMPTY', '目標在匯入期間被其他程序寫入，拒絕覆蓋');
        }

        for (const name of LEDGER_COLLECTIONS) {
            if (!(await tx.get(firestore.collection(name).limit(1))).empty)
                throw new MigrationError('TARGET_NONEMPTY', '目標在匯入期间變成非空');
        }
        if ((await tx.get(sequencesRef)).exists)
            throw new MigrationError('TARGET_NONEMPTY', '目標已有序號');

        for (const account of normalized.accounts) {
            tx.set(firestore.collection(COLLECTIONS.accounts).doc(String(account.id)), account);
            tx.set(firestore.collection(COLLECTIONS.accountNames).doc(nameDocId(account.name)),
                { name: account.name, id: account.id });
        }
        for (const category of normalized.categories) {
            tx.set(firestore.collection(COLLECTIONS.categories).doc(String(category.id)), category);
            tx.set(firestore.collection(COLLECTIONS.categoryNames).doc(nameDocId(category.name)),
                { name: category.name, id: category.id });
        }
        for (const transaction of normalized.transactions) {
            tx.set(firestore.collection(COLLECTIONS.transactions).doc(String(transaction.id)), transaction);
        }
        for (const user of normalized.bot_users) {
            tx.set(firestore.collection(COLLECTIONS.botUsers).doc(String(user.chat_id)), user);
        }
        for (const key of normalized.idempotency_keys) {
            const docId = require('./firestore').idempotencyDocId(key.method, key.path, key.key);
            tx.set(firestore.collection(COLLECTIONS.idempotencyKeys).doc(docId), key);
        }

        tx.set(sequencesRef, { ...normalized.sequences, updated_at: migratedAt }, { merge: true });
        tx.set(markerRef, {
            schema_version: SCHEMA_VERSION,
            source_hash: sourceHash,
            source_label: sourceLabel,
            counts: ledgerCounts(normalized),
            sequences: normalized.sequences,
            migrated_at: migratedAt,
        });
    });

    return { status: 'imported', digest: ledgerDigest(rows), counts: ledgerCounts(rows) };
}

/**
 * 匯入後核對；不一致就清除剛寫入的資料並 fail closed。
 */
async function verifyTarget(firestore, expectedRows) {
    const store = createStore({ firestore });
    const targetRows = await store.readLedgerRows();
    const expected = normalizeLedger(expectedRows);
    const target = normalizeLedger(targetRows);

    const expectedDigest = ledgerDigest(expected);
    const targetDigest = ledgerDigest(target);

    const problems = [];
    if (expectedDigest !== targetDigest) problems.push('ledger digest mismatch');

    const targetMax = {
        accounts: target.accounts.reduce((m, a) => Math.max(m, a.id), 0),
        categories: target.categories.reduce((m, c) => Math.max(m, c.id), 0),
        transactions: target.transactions.reduce((m, t) => Math.max(m, t.id), 0),
    };
    for (const key of ['accounts', 'categories', 'transactions']) {
        if (target.sequences[key] < targetMax[key]) problems.push(`sequence high-water mark too low for ${key}`);
        if (target.sequences[key] < expected.sequences[key]) problems.push(`sequence ${key} below source high-water mark`);
    }

    const accountIds = new Set(target.accounts.map(a => a.id));
    const categoryIds = new Set(target.categories.map(c => c.id));
    for (const t of target.transactions) {
        if (!accountIds.has(t.account_id)) problems.push(`transaction ${t.id} references missing account`);
        if (t.category_id !== null && !categoryIds.has(t.category_id)) problems.push(`transaction ${t.id} references missing category`);
    }

    return {
        ok: problems.length === 0,
        problems,
        expected_digest: expectedDigest,
        target_digest: targetDigest,
        counts: ledgerCounts(target),
        sequences: target.sequences,
    };
}

async function cleanupTarget(firestore) {
    for (const name of LEDGER_COLLECTIONS) {
        try {
            await firestore.recursiveDelete(firestore.collection(name));
        } catch {
            const snap = await firestore.collection(name).get();
            const batch = firestore.batch();
            snap.docs.forEach(d => batch.delete(d.ref));
            await batch.commit();
        }
    }
    for (const docName of [META_DOCS.ledger, META_DOCS.sequences]) {
        await firestore.collection(COLLECTIONS.meta).doc(docName).delete();
    }
}

module.exports = {
    MigrationError,
    sha256File,
    readSqliteRows,
    readSnapshotFile,
    buildSnapshot,
    targetStatus,
    importLedger,
    verifyTarget,
    cleanupTarget,
    ledgerDigest,
    ledgerCounts,
    normalizeLedger,
};
