/**
 * Firestore 連線與低階工具。
 *
 * 設計原則：
 * - production 必須有明確的 Firestore 設定，缺少設定即 fail closed，
 *   不會像舊 SQLite 後端一樣自動建立一個空帳本。
 * - emulator 僅供本機/測試使用。
 * - 初始化只驗證設定，不進行任何寫入。
 */
const crypto = require('crypto');
const { Firestore } = require('@google-cloud/firestore');

const SCHEMA_VERSION = 1;

const COLLECTIONS = {
    accounts: 'accounts',
    accountNames: 'account_names',
    categories: 'categories',
    categoryNames: 'category_names',
    transactions: 'transactions',
    botUsers: 'bot_users',
    idempotencyKeys: 'idempotency_keys',
    meta: 'meta',
};

const META_DOCS = {
    ledger: 'ledger',
    sequences: 'sequences',
    snapshotSeq: 'snapshot_seq',
    sheetsState: 'sheets_state',
};

let cachedClient = null;

function resolveConfig(env = process.env) {
    const emulator = env.FIRESTORE_EMULATOR_HOST || null;
    const projectId = env.FIRESTORE_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT || env.GCLOUD_PROJECT || null;
    const databaseId = env.FIRESTORE_DATABASE_ID || '(default)';
    const isProduction = env.NODE_ENV === 'production';
    return { emulator, projectId, databaseId, isProduction };
}

/**
 * 驗證 Firestore 設定；缺少必要設定時丟出錯誤（fail closed）。
 */
function assertFirestoreConfig(env = process.env) {
    const cfg = resolveConfig(env);

    if (cfg.isProduction && cfg.emulator) {
        throw new Error('Firestore 設定錯誤：生產環境不得使用 FIRESTORE_EMULATOR_HOST');
    }

    if (cfg.emulator) {
        // emulator 只需要一個 demo project id，不允許讀取任何憑證
        cfg.projectId = cfg.projectId || 'demo-bookkeep';
        return cfg;
    }

    if (!cfg.projectId) {
        throw new Error(
            'Firestore 設定缺失：請設定 FIRESTORE_PROJECT_ID（或 GOOGLE_CLOUD_PROJECT）。' +
            '本機測試請設定 FIRESTORE_EMULATOR_HOST 使用 emulator。'
        );
    }

    return cfg;
}

function getFirestore() {
    if (cachedClient) return cachedClient;
    const cfg = assertFirestoreConfig();
    cachedClient = new Firestore({ projectId: cfg.projectId, databaseId: cfg.databaseId });
    return cachedClient;
}

/** 測試用：丟棄快取 client。 */
function resetFirestoreForTests() {
    cachedClient = null;
}

/** 釋放 gRPC 連線，讓測試程序能正常結束。 */
async function terminateFirestore() {
    if (!cachedClient) return;
    const client = cachedClient;
    cachedClient = null;
    await client.terminate();
}

function sha256Hex(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
}

/** idempotency doc id：method + path + key 的唯一代表（不含財務內容）。 */
function idempotencyDocId(method, path, key) {
    return sha256Hex(`${method}\n${path}\n${key}`);
}

/** 名稱唯一性索引 doc id：只存 hash，避免 Firestore doc id 限制。 */
function nameDocId(name) {
    return sha256Hex(String(name));
}

function localDateTimeString(date = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
        `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function withTimeout(promise, ms, message) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * 健康檢查：只讀取一筆文件，不進行任何寫入。
 */
async function healthCheck({ timeoutMs = 5000 } = {}) {
    const firestore = getFirestore();
    const read = process.env.NODE_ENV === 'production'
        ? firestore.collection(COLLECTIONS.meta).doc(META_DOCS.ledger).get().then(doc => {
            if (!doc.exists || doc.data().schema_version !== SCHEMA_VERSION)
                throw new Error('Firestore 帳本尚未完成搬遷');
        })
        : firestore.collection(COLLECTIONS.accounts).limit(1).get();
    // 逾時後才失敗的請求不應變成 unhandledRejection
    read.catch(() => {});
    await withTimeout(read, timeoutMs, 'Firestore 健康檢查逾時');
}

module.exports = {
    SCHEMA_VERSION,
    COLLECTIONS,
    META_DOCS,
    resolveConfig,
    assertFirestoreConfig,
    getFirestore,
    resetFirestoreForTests,
    terminateFirestore,
    sha256Hex,
    idempotencyDocId,
    nameDocId,
    localDateTimeString,
    healthCheck,
};
