/**
 * 批次記帳的純狀態邏輯（可獨立 headless 測試）。
 *
 * 整批以單一請求原子寫入（全部成功或全部不寫入），所以整批共用一個 idempotency key：
 * - 內容不變的重試必須沿用同一個 key，伺服器才能辨識為同一批而不重複記帳。
 * - 內容一旦改變（例如移除其中一筆）就是新的一批，必須換新 key。
 */

const defaultKey = () => crypto.randomUUID();

export function createBatch(transactions, makeKey = defaultKey) {
    return { key: makeKey(), items: transactions.map(tx => ({ ...tx })) };
}

/** 移除一筆；內容改變所以配發新 key。 */
export function removeBatchItem(batch, index, makeKey = defaultKey) {
    return { key: makeKey(), items: batch.items.filter((_, i) => i !== index) };
}

/** 轉成 API 需要的形狀；缺少的帳戶、日期、時間以預設值補上。 */
export function toBatchPayload(items, defaults = {}) {
    return items.map(tx => ({
        date: tx.date || defaults.date,
        time: tx.time || defaults.time,
        item: tx.item,
        amount: Math.abs(Number(tx.amount)),
        type: tx.isIncome ? 'income' : 'expense',
        description: tx.description || '',
        account_id: Number(tx.account_id || defaults.account_id),
        category_id: tx.category_id ? Number(tx.category_id) : null,
    }));
}

export function batchTotals(items) {
    let income = 0;
    let expense = 0;
    for (const tx of items) {
        const amount = Math.abs(Number(tx.amount)) || 0;
        if (tx.isIncome) income += amount;
        else expense += amount;
    }
    return { income, expense };
}
