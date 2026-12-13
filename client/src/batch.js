/**
 * 批次記帳的純狀態邏輯（可獨立 headless 測試）。
 *
 * 保證：
 * - 每一筆在建立時就配發穩定的 idempotency key，重試沿用同一個 key。
 * - 已成功的項目不會被重送；只重試 pending / error 的項目。
 */

export function createBatchItems(transactions, makeKey) {
    const genKey = makeKey || (() => crypto.randomUUID());
    return transactions.map(tx => ({
        ...tx,
        _key: genKey(),
        _status: 'pending',
        _error: '',
    }));
}

/** 尚未成功（需要送出或重試）的索引。 */
export function pendingIndices(items) {
    const out = [];
    items.forEach((item, index) => {
        if (item._status !== 'success') out.push(index);
    });
    return out;
}

/** 更新單一項目狀態，其餘項目（含 key）保持不變。 */
export function withStatus(items, index, status, error = '') {
    return items.map((item, i) => (i === index ? { ...item, _status: status, _error: error } : item));
}

export function batchProgress(items) {
    const pending = pendingIndices(items).length;
    return { pending, done: items.length - pending, total: items.length };
}
