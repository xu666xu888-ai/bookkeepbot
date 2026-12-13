/**
 * Ledger digest / equivalence helpers.
 *
 * 只輸出 hash 與計數，永不輸出財務內容。CLI、backup、verify 共用同一套正規化規則，
 * 確保 SQLite 來源與 Firestore 目標可以逐欄等值比對。
 */
const { sha256Hex, SCHEMA_VERSION } = require('./firestore');

function toNumberOrNull(value) {
    return value === null || value === undefined ? null : Number(value);
}

function toStringOrNull(value) {
    return value === null || value === undefined ? null : String(value);
}

function normalizeLedger(input = {}) {
    const sequences = input.sequences || {};
    const accounts = (input.accounts || []).map(a => ({
        id: Number(a.id),
        name: String(a.name),
        created_at: toStringOrNull(a.created_at),
    })).sort((a, b) => a.id - b.id);

    const categories = (input.categories || []).map(c => ({
        id: Number(c.id),
        name: String(c.name),
    })).sort((a, b) => a.id - b.id);

    const transactions = (input.transactions || []).map(t => ({
        id: Number(t.id),
        date: String(t.date),
        time: String(t.time),
        item: String(t.item),
        amount: Number(t.amount),
        type: t.type === null || t.type === undefined ? 'expense' : String(t.type),
        description: t.description === null || t.description === undefined ? '' : String(t.description),
        account_id: Number(t.account_id),
        category_id: toNumberOrNull(t.category_id),
        created_at: toStringOrNull(t.created_at),
    })).sort((a, b) => a.id - b.id);

    const bot_users = (input.bot_users || []).map(u => ({
        chat_id: String(u.chat_id),
        authorized: Number(u.authorized || 0),
        authorized_at: toStringOrNull(u.authorized_at),
    })).sort((a, b) => (a.chat_id < b.chat_id ? -1 : a.chat_id > b.chat_id ? 1 : 0));

    const idempotency_keys = (input.idempotency_keys || []).map(k => ({
        key: String(k.key),
        ...(k.request_hash ? { request_hash: String(k.request_hash) } : {}),
        method: String(k.method),
        path: String(k.path),
        status_code: Number(k.status_code),
        response_body: String(k.response_body),
        created_at: toStringOrNull(k.created_at),
    })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    return {
        schema_version: SCHEMA_VERSION,
        sequences: {
            accounts: Number(sequences.accounts || 0),
            categories: Number(sequences.categories || 0),
            transactions: Number(sequences.transactions || 0),
        },
        accounts,
        categories,
        transactions,
        bot_users,
        idempotency_keys,
    };
}

function ledgerDigest(input) {
    return sha256Hex(JSON.stringify(normalizeLedger(input)));
}

function ledgerCounts(input) {
    const n = normalizeLedger(input);
    return {
        accounts: n.accounts.length,
        categories: n.categories.length,
        transactions: n.transactions.length,
        bot_users: n.bot_users.length,
        idempotency_keys: n.idempotency_keys.length,
    };
}

module.exports = { normalizeLedger, ledgerDigest, ledgerCounts };
