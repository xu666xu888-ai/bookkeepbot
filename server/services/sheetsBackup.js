const { google } = require('googleapis');
const { createStore } = require('../store');
const { getFirestore } = require('../firestore');
const { buildSnapshot } = require('../migration');

const SHEET_ID = process.env.GOOGLE_SHEET_ID;
const SHEET_TAB = '記帳備份';
const GCS_BACKUP_BUCKET = process.env.GCS_BACKUP_BUCKET;
const SNAPSHOT_LEASE_MS = 120000;

let sheetsClient = null;
let storageClient = null;

/**
 * 取得 Google Sheets API Client (使用 ADC 認證)
 */
async function getSheets() {
    if (sheetsClient) return sheetsClient;

    const auth = new google.auth.GoogleAuth({
        scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });

    sheetsClient = google.sheets({ version: 'v4', auth });
    return sheetsClient;
}

async function getStorage() {
    if (storageClient) return storageClient;

    const auth = new google.auth.GoogleAuth({
        scopes: ['https://www.googleapis.com/auth/devstorage.read_write'],
    });

    storageClient = google.storage({ version: 'v1', auth });
    return storageClient;
}

/**
 * 確保「記帳備份」工作表存在，若不存在則建立
 */
async function ensureSheet(sheets) {
    try {
        const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
        const existing = meta.data.sheets.find(s => s.properties.title === SHEET_TAB);
        const exists = !!existing;

        if (!exists) {
            const created = await sheets.spreadsheets.batchUpdate({
                spreadsheetId: SHEET_ID,
                requestBody: {
                    requests: [{
                        addSheet: {
                            properties: { title: SHEET_TAB }
                        }
                    }]
                }
            });
            return created.data.replies[0].addSheet.properties;
        }
        return existing.properties;
    } catch (err) {
        console.error('❌ 確認工作表失敗:', err.message);
        throw err;
    }
}

// ---------- 一致性快照與排序控制 ----------

/**
 * 配置穩定的快照序號（單調遞增），用於避免較舊的快照覆蓋較新的備份。
 */
async function allocateSnapshotSeq(firestore) {
    const ref = firestore.collection('meta').doc('snapshot_seq');
    return firestore.runTransaction(async (tx) => {
        const doc = await tx.get(ref);
        const next = Number((doc.data() && doc.data().seq) || 0) + 1;
        tx.set(ref, { seq: next, updated_at: new Date().toISOString() }, { merge: true });
        return next;
    });
}

function sheetsStateRef(firestore) {
    return firestore.collection('meta').doc('sheets_state');
}

async function acquireSheetsLease(firestore, token, ttlMs = SNAPSHOT_LEASE_MS) {
    const ref = sheetsStateRef(firestore);
    return firestore.runTransaction(async (tx) => {
        const doc = await tx.get(ref);
        const data = doc.data() || {};
        const now = Date.now();
        if (data.lease_token && data.lease_token !== token && Number(data.lease_expires || 0) > now) {
            return false;
        }
        tx.set(ref, { lease_token: token, lease_expires: now + ttlMs }, { merge: true });
        return true;
    });
}

async function releaseSheetsLease(firestore, token) {
    const ref = sheetsStateRef(firestore);
    try {
        await firestore.runTransaction(async (tx) => {
            const doc = await tx.get(ref);
            const data = doc.data() || {};
            if (data.lease_token === token) {
                tx.set(ref, { lease_token: null, lease_expires: 0 }, { merge: true });
            }
        });
    } catch (err) {
        console.error('❌ 釋放 Sheets 備份鎖失敗:', err.message);
    }
}

async function readSheetsState(firestore) {
    const doc = await sheetsStateRef(firestore).get();
    return doc.exists ? doc.data() : {};
}

/**
 * 只有在 seq 比最後寫入序號新時才允許寫入，避免舊快照覆蓋新快照。
 */
async function commitSheetsSeq(firestore, seq) {
    const ref = sheetsStateRef(firestore);
    return firestore.runTransaction(async (tx) => {
        const doc = await tx.get(ref);
        const last = Number((doc.data() && doc.data().last_written_seq) || 0);
        if (seq < last) return false;
        tx.set(ref, { last_written_seq: seq }, { merge: true });
        return true;
    });
}

/**
 * 由一致的 Firestore 讀取建立 schema 版本化的邏輯快照。
 */
async function buildLogicalSnapshot({ snapshotSeq } = {}) {
    const firestore = getFirestore();
    const store = createStore({ firestore });
    const rows = await store.readConsistentSnapshot({ allocateSequence: snapshotSeq === undefined });
    const seq = snapshotSeq === undefined ? rows.snapshot_seq : snapshotSeq;
    return buildSnapshot(rows, { snapshotSeq: seq });
}

// ---------- Google Sheets ----------

/**
 * 將邏輯快照全量同步到 Google Sheets。
 * 使用 lease + last_written_seq 確保較舊的並行快照不會覆蓋較新的內容。
 */
async function syncToSheets(snapshot) {
    if (!SHEET_ID) {
        console.warn('⚠️ GOOGLE_SHEET_ID 未設定，跳過備份');
        return { skipped: 'no-sheet-id' };
    }

    try {
        const snap = snapshot || await buildLogicalSnapshot();

        // 🛡️ 安全閥：空帳本絕不覆蓋 Sheet（保護最後一次有效備份）
        if (!snap.transactions || snap.transactions.length === 0) {
            console.warn('⚠️ 快照交易數為 0，跳過同步以保護 Sheet 備份');
            return { skipped: 'empty' };
        }

        const firestore = getFirestore();
        const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;

        let leased = false;
        for (let attempt = 0; attempt < 3 && !leased; attempt++) {
            leased = await acquireSheetsLease(firestore, token);
            if (!leased) await new Promise(r => setTimeout(r, 400));
        }
        if (!leased) {
            console.warn('⚠️ 無法取得 Sheets 備份鎖，跳過本次同步');
            return { skipped: 'lease-unavailable' };
        }

        try {
            const state = await readSheetsState(firestore);
            const lastSeq = Number(state.last_written_seq || 0);
            if (snap.snapshot_seq && snap.snapshot_seq < lastSeq) {
                console.warn('⚠️ 快照序號較舊，跳過以避免覆蓋較新備份');
                return { skipped: 'stale-snapshot' };
            }

            const sheets = await getSheets();
            const sheet = await ensureSheet(sheets);

            const header = ['ID', '日期', '時間', '品項', '類型', '金額', '帳戶', '分類', '備註', '建立時間'];
            const rows = snap.transactions
                .slice()
                .sort((a, b) => {
                    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
                    if (a.time !== b.time) return a.time < b.time ? 1 : -1;
                    return b.id - a.id;
                });

            const accountNames = new Map(snap.accounts.map(a => [a.id, a.name]));
            const categoryNames = new Map(snap.categories.map(c => [c.id, c.name]));

            const data = rows.map(r => [
                r.id, r.date, r.time, r.item,
                r.type === 'income' ? '收入' : '支出',
                Math.abs(r.amount),
                accountNames.get(r.account_id) || '',
                r.category_id === null ? '' : (categoryNames.get(r.category_id) || ''),
                r.description || '', r.created_at || ''
            ]);

            // One atomic request replaces values and clears trailing rows; strings remain literal.
            const values = [header, ...data];
            const rowCount = Math.max(sheet.gridProperties.rowCount, values.length);
            const requests = [];
            if (rowCount > sheet.gridProperties.rowCount) requests.push({
                updateSheetProperties: { properties: { sheetId: sheet.sheetId,
                    gridProperties: { rowCount } }, fields: 'gridProperties.rowCount' }
            });
            requests.push({ updateCells: {
                range: { sheetId: sheet.sheetId, startRowIndex: 0, endRowIndex: rowCount,
                    startColumnIndex: 0, endColumnIndex: 10 },
                rows: values.map(row => ({ values: row.map(value => ({ userEnteredValue:
                    typeof value === 'number' ? { numberValue: value } : { stringValue: String(value) }
                })) })), fields: 'userEnteredValue'
            }});
            await sheets.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID,
                requestBody: { requests } }, { timeout: 10000 });

            await commitSheetsSeq(firestore, snap.snapshot_seq || 0);
            console.log(`📊 備份完成: ${rows.length} 筆交易已同步至 Google Sheets (seq=${snap.snapshot_seq || 0})`);
            return { synced: rows.length, snapshot_seq: snap.snapshot_seq || 0 };
        } finally {
            await releaseSheetsLease(firestore, token);
        }
    } catch (err) {
        // 備份失敗不影響主功能，僅記錄錯誤（不含財務內容）
        console.error('❌ Google Sheets 備份失敗:', err.message);
        return { error: err.message };
    }
}

// ---------- GCS ----------

function snapshotObjectName(snapshot) {
    const seq = String(snapshot.snapshot_seq || 0).padStart(10, '0');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    return `ledger/snapshot-${seq}-${stamp}.json`;
}

/**
 * 將邏輯快照以不可變物件寫入 GCS。
 * 使用 ifGenerationMatch: 0，確保既有物件不被覆蓋。
 */
async function syncToGcsBackup(snapshot) {
    if (!GCS_BACKUP_BUCKET) {
        console.warn('⚠️ GCS_BACKUP_BUCKET 未設定，跳過 GCS 備份');
        return { skipped: 'no-bucket' };
    }

    try {
        const snap = snapshot || await buildLogicalSnapshot();
        if (!snap.transactions || snap.transactions.length === 0) {
            console.warn('⚠️ 快照交易數為 0，跳過 GCS 備份');
            return { skipped: 'empty' };
        }

        const storage = await getStorage();
        const objectName = snapshotObjectName(snap);

        await storage.objects.insert({
            bucket: GCS_BACKUP_BUCKET,
            name: objectName,
            ifGenerationMatch: 0,
            media: {
                mimeType: 'application/json',
                body: JSON.stringify(snap),
            },
        });

        console.log(`🗄️ GCS 備份完成: gs://${GCS_BACKUP_BUCKET}/${objectName} (seq=${snap.snapshot_seq || 0})`);
        return { object: objectName, snapshot_seq: snap.snapshot_seq || 0 };
    } catch (err) {
        console.error('❌ GCS 備份失敗:', err.message);
        return { error: err.message };
    }
}

/**
 * 在當前請求內完成備份。
 * 先建立單一一致快照，再同時寫入 GCS 與 Sheets。
 * 絕不向外拋出錯誤：財務交易已 commit，備份失敗不可回報為記帳失敗。
 */
async function triggerBackup() {
    // 未設定任何備份目標時不需要建立快照
    if (!SHEET_ID && !GCS_BACKUP_BUCKET) return;
    try {
        const snapshot = await buildLogicalSnapshot();
        await Promise.allSettled([
            syncToGcsBackup(snapshot),
            syncToSheets(snapshot),
        ]);
    } catch (err) {
        console.error('❌ 備份流程失敗（交易已成功寫入）:', err.message);
    }
}

module.exports = {
    triggerBackup,
    syncToSheets,
    syncToGcsBackup,
    buildLogicalSnapshot,
    allocateSnapshotSeq,
    snapshotObjectName,
    acquireSheetsLease,
    releaseSheetsLease,
    commitSheetsSeq,
    readSheetsState,
};
