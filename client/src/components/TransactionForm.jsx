import { useState } from 'react';
import { api } from '../api';
import ActionSheet from './ActionSheet';
import { createBatch, removeBatchItem, toBatchPayload, batchTotals } from '../batch';
import { formatMoney, localDateString, localTimeString } from '../ledgerView';

const UNCERTAIN_MESSAGE = '結果尚未確認（可能是網路問題）。請直接再按一次，系統不會重複記帳。';

export default function TransactionForm({ accounts, categories, transaction, onSave, onSaveBatch, onDelete, onClose }) {
    // F-04: 使用本地時區避免跨日錯誤
    const todayStr = localDateString();
    const timeStr = localTimeString();

    const [form, setForm] = useState({
        date: transaction?.date || todayStr,
        time: transaction?.time || timeStr,
        item: transaction?.item || '',
        amount: transaction ? String(transaction.amount) : '',
        type: transaction?.type || 'expense',
        description: transaction?.description || '',
        account_id: transaction?.account_id || (accounts[0]?.id || ''),
        category_id: transaction?.category_id || '',
    });

    // AI 智能輸入
    const [aiText, setAiText] = useState('');
    const [aiLoading, setAiLoading] = useState(false);
    const [batch, setBatch] = useState(null); // 多筆解析結果 { key, items }
    const [aiError, setAiError] = useState('');

    // Bottom Sheet 狀態
    const [showAccountSheet, setShowAccountSheet] = useState(false);
    const [showCategorySheet, setShowCategorySheet] = useState(false);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [submitError, setSubmitError] = useState('');
    // 「不確定是否已寫入」時鎖住內容，重試必須送出完全相同的資料與同一個 key，
    // 伺服器才能辨識為同一筆而不重複記帳。
    const [uncertain, setUncertain] = useState(false);
    const [submitKey, setSubmitKey] = useState(() => crypto.randomUUID());

    const locked = uncertain || isSubmitting;
    const update = (key, value) => { if (!locked) setForm(f => ({ ...f, [key]: value })); };

    /** 送出並依錯誤類型決定是否能換新 key：只有伺服器明確拒絕（4xx）才算確定失敗。 */
    const submitWithKey = async (send, onDefinitiveFailure) => {
        setSubmitError('');
        setIsSubmitting(true);
        try {
            await send();
            setUncertain(false);
        } catch (err) {
            if (err.definitive) {
                setUncertain(false);
                setSubmitError(err.message || '儲存失敗');
                onDefinitiveFailure();
            } else {
                setUncertain(true);
                setSubmitError(UNCERTAIN_MESSAGE);
            }
        } finally {
            setIsSubmitting(false);
        }
    };

    const handleSubmit = async (e) => {
        e.preventDefault();
        const amount = Math.abs(parseFloat(form.amount));
        if (isSubmitting || !form.item.trim() || !form.account_id) return;
        if (!Number.isFinite(amount) || amount <= 0) {
            setSubmitError('請輸入大於 0 的金額');
            return;
        }

        await submitWithKey(
            () => onSave({
                date: form.date, time: form.time, item: form.item.trim(),
                amount, type: form.type, description: form.description,
                account_id: Number(form.account_id),
                category_id: form.category_id ? Number(form.category_id) : null,
            }, { idempotencyKey: submitKey }),
            () => setSubmitKey(crypto.randomUUID()),
        );
    };

    const handleAiParse = async (e) => {
        e?.preventDefault();
        if (!aiText.trim() || locked) return;

        setAiLoading(true);
        setAiError('');
        setSubmitError('');
        setBatch(null);

        try {
            const { transactions } = await api.aiParse(aiText.trim());

            if (!transactions || transactions.length === 0) {
                setAiError('AI 無法解析，請換個說法');
                return;
            }

            if (transactions.length === 1) {
                // 單筆：直接填入表單（新的草稿 → 新的 idempotency key）
                const tx = transactions[0];
                setSubmitKey(crypto.randomUUID());
                setForm({
                    item: tx.item,
                    amount: String(tx.amount),
                    type: tx.isIncome ? 'income' : 'expense',
                    account_id: tx.account_id || accounts[0]?.id || '',
                    category_id: tx.category_id || '',
                    date: tx.date || todayStr,
                    time: tx.time || timeStr,
                    description: tx.description || '',
                });
                setAiText('');
            } else {
                setBatch(createBatch(transactions));
            }
        } catch (err) {
            setAiError(err.message || '解析失敗');
        } finally {
            setAiLoading(false);
        }
    };

    // 整批原子寫入：全部成功或全部沒寫入
    const handleBatchSave = async () => {
        if (isSubmitting || !batch || batch.items.length === 0) return;
        const payload = toBatchPayload(batch.items, {
            date: todayStr, time: timeStr, account_id: accounts[0]?.id,
        });
        await submitWithKey(
            () => onSaveBatch(payload, { idempotencyKey: batch.key }),
            () => setBatch(b => (b ? createBatch(b.items) : b)),
        );
    };

    const handleRemoveBatchItem = (index) => {
        if (locked || !batch) return;
        const next = removeBatchItem(batch, index);
        setBatch(next.items.length > 0 ? next : null);
    };

    const handleCancelBatch = () => {
        if (isSubmitting) return;
        setBatch(null);
        setUncertain(false);
        setSubmitError('');
    };

    const handleBackdrop = (e) => {
        if (e.target === e.currentTarget && !isSubmitting) onClose();
    };

    const handleDelete = async () => {
        if (isSubmitting || !transaction || !onDelete) return;
        setSubmitError('');
        setIsSubmitting(true);
        try {
            await onDelete(transaction);
        } catch (err) {
            setSubmitError(err.message || '刪除失敗');
        } finally {
            setIsSubmitting(false);
        }
    };

    const getCategoryName = (id) => categories.find(c => c.id === Number(id))?.name || '';
    const getAccountName = (id) => accounts.find(a => a.id === Number(id))?.name || '';

    const totals = batchTotals(batch?.items || []);

    return (
        <div
            className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-end justify-center animate-fade-in"
            onClick={handleBackdrop}
        >
            <div className="w-full max-w-lg bg-bg rounded-t-3xl border-t border-x border-border
                        max-h-[92dvh] overflow-y-auto animate-slide-up safe-bottom">
                {/* 拉桿 */}
                <div className="flex justify-center pt-3 pb-1">
                    <div className="w-10 h-1 rounded-full bg-surface-3" />
                </div>

                {/* 標題列 */}
                <div className="flex items-center justify-between px-5 py-2">
                    <h2 className="font-semibold text-base">
                        {transaction ? '編輯交易' : '新增交易'}
                    </h2>
                    <button onClick={onClose} disabled={isSubmitting} aria-label="關閉"
                        className="w-9 h-9 flex items-center justify-center rounded-lg text-text-secondary hover:text-text disabled:opacity-30">✕</button>
                </div>

                {/* AI 智能輸入（僅新增模式） */}
                {!transaction && (
                    <div className="px-5 mb-4">
                        <form onSubmit={handleAiParse} className="flex gap-2">
                            <input
                                type="text"
                                value={aiText}
                                onChange={e => setAiText(e.target.value)}
                                placeholder="試試「早餐 50」或「房租28000 電費2000」"
                                aria-label="用一句話記帳"
                                disabled={aiLoading || locked}
                                className="flex-1 bg-accent/5 border border-accent/20 rounded-xl px-4 py-3 text-sm
                                 placeholder:text-text-dim/40
                                 focus:outline-none focus:border-accent focus:ring-2 focus:ring-accent-glow
                                 transition-all disabled:opacity-50"
                            />
                            <button
                                type="submit"
                                disabled={aiLoading || locked || !aiText.trim()}
                                aria-label="AI 解析"
                                className="px-4 py-3 bg-accent text-white text-sm rounded-xl
                                 hover:bg-accent-hover active:scale-[0.98] transition-all
                                 disabled:opacity-50 flex-shrink-0"
                            >
                                {aiLoading ? (
                                    <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                                ) : '✨'}
                            </button>
                        </form>

                        {aiError && (
                            <p className="text-xs text-expense mt-2">{aiError}</p>
                        )}

                        {/* 多筆解析預覽 */}
                        {batch && (
                            <div className="mt-3 glass rounded-xl p-3">
                                <div className="flex items-baseline justify-between mb-1">
                                    <p className="text-xs text-text-secondary">解析出 {batch.items.length} 筆，確認後一次儲存</p>
                                    <p className="text-xs tabular-nums">
                                        {totals.income > 0 && <span className="text-income">+${formatMoney(totals.income)}</span>}
                                        {totals.income > 0 && totals.expense > 0 && <span className="text-text-dim mx-1">/</span>}
                                        {totals.expense > 0 && <span className="text-expense">-${formatMoney(totals.expense)}</span>}
                                    </p>
                                </div>
                                <ul className="divide-y divide-border">
                                    {batch.items.map((tx, i) => (
                                        <li key={i} className="flex items-center gap-2 py-2">
                                            <div className="flex-1 min-w-0">
                                                <p className="text-sm font-medium truncate">{tx.item}</p>
                                                <p className="text-[11px] text-text-secondary truncate">
                                                    {tx.date} · {getCategoryName(tx.category_id) || '無分類'} · {getAccountName(tx.account_id || accounts[0]?.id)}
                                                </p>
                                            </div>
                                            <p className={`text-sm font-semibold tabular-nums flex-shrink-0 ${tx.isIncome ? 'text-income' : 'text-expense'}`}>
                                                {tx.isIncome ? '+' : '-'}${formatMoney(tx.amount)}
                                            </p>
                                            <button
                                                type="button"
                                                onClick={() => handleRemoveBatchItem(i)}
                                                disabled={locked}
                                                aria-label={`移除 ${tx.item}`}
                                                className="w-8 h-8 flex-shrink-0 flex items-center justify-center rounded-lg
                                                 text-text-secondary hover:bg-surface-2 disabled:opacity-30"
                                            >✕</button>
                                        </li>
                                    ))}
                                </ul>
                                {submitError && <p className="text-xs text-expense mt-2">{submitError}</p>}
                                <div className="flex gap-2 pt-3">
                                    <button
                                        type="button"
                                        onClick={handleCancelBatch}
                                        disabled={isSubmitting}
                                        className="flex-1 py-3 text-sm rounded-xl bg-surface-2 text-text-secondary
                                         active:scale-[0.98] transition-all disabled:opacity-50"
                                    >取消</button>
                                    <button
                                        type="button"
                                        onClick={handleBatchSave}
                                        disabled={isSubmitting}
                                        className="flex-[2] py-3 text-sm font-medium rounded-xl bg-accent text-white
                                         active:scale-[0.98] transition-all disabled:opacity-50"
                                    >{isSubmitting ? '儲存中…' : uncertain ? '重試儲存' : `全部儲存（${batch.items.length} 筆）`}</button>
                                </div>
                            </div>
                        )}
                    </div>
                )}

                {/* 分隔線 */}
                {!transaction && !batch && (
                    <div className="flex items-center gap-3 px-5 mb-3">
                        <div className="flex-1 h-px bg-border" />
                        <span className="text-[11px] text-text-secondary">或手動輸入</span>
                        <div className="flex-1 h-px bg-border" />
                    </div>
                )}

                {/* 手動表單（多筆預覽時隱藏） */}
                {!batch && (
                    <form onSubmit={handleSubmit} className="px-5 pb-6 space-y-4">
                        <fieldset disabled={locked} className="contents">
                        {/* 收入/支出 切換 */}
                        <div className="flex rounded-xl overflow-hidden bg-surface p-1 gap-1">
                            <button
                                type="button"
                                onClick={() => update('type', 'expense')}
                                className={`flex-1 py-2.5 text-sm font-medium rounded-lg transition-all ${form.type === 'expense'
                                    ? 'bg-expense text-white shadow-sm'
                                    : 'text-text-dim'
                                    }`}
                            >支出</button>
                            <button
                                type="button"
                                onClick={() => update('type', 'income')}
                                className={`flex-1 py-2.5 text-sm font-medium rounded-lg transition-all ${form.type === 'income'
                                    ? 'bg-income text-white shadow-sm'
                                    : 'text-text-dim'
                                    }`}
                            >收入</button>
                        </div>

                        {/* 品項 + 金額 */}
                        <div className="grid grid-cols-2 gap-3">
                            <div>
                                <label className="text-xs text-text-secondary mb-1.5 block">品項</label>
                                <input
                                    type="text" value={form.item}
                                    onChange={e => update('item', e.target.value)}
                                    placeholder="早餐" required
                                    className="w-full bg-surface border border-border rounded-xl px-4 py-3 text-sm
                                   focus:outline-none focus:border-accent focus:ring-2 focus:ring-accent-glow transition-all"
                                />
                            </div>
                            <div>
                                <label className="text-xs text-text-secondary mb-1.5 block">金額</label>
                                <input
                                    type="number" value={form.amount}
                                    onChange={e => update('amount', e.target.value)}
                                    placeholder="50" required min="0" step="0.01" inputMode="decimal"
                                    className="w-full bg-surface border border-border rounded-xl px-4 py-3 text-sm
                                   focus:outline-none focus:border-accent focus:ring-2 focus:ring-accent-glow transition-all"
                                />
                            </div>
                        </div>

                        {/* 帳戶 + 分類 (改為 Bottom Sheet) */}
                        <div className="grid grid-cols-2 gap-3">
                            <div className="relative">
                                <label className="text-xs text-text-secondary mb-1.5 block">帳戶</label>
                                <div
                                    onClick={() => { if (!locked) setShowAccountSheet(true); }}
                                    className="w-full bg-[#1c1c1e] text-white border border-border rounded-xl px-3 py-3 text-sm
                                       flex items-center justify-between active:scale-[0.98] transition-all cursor-pointer select-none"
                                >
                                    <span className={!form.account_id ? 'text-text-dim' : ''}>
                                        {accounts.find(a => a.id == form.account_id)?.name || '選擇'}
                                    </span>
                                    <svg className="fill-current h-4 w-4 text-text-dim" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path d="M5.293 7.293a1 1 0 011.414 0L10 10.586l3.293-3.293a1 1 0 111.414 1.414l-4 4a1 1 0 01-1.414 0l-4-4a1 1 0 010-1.414z" /></svg>
                                </div>
                            </div>
                            <div className="relative">
                                <label className="text-xs text-text-secondary mb-1.5 block">分類</label>
                                <div
                                    onClick={() => { if (!locked) setShowCategorySheet(true); }}
                                    className="w-full bg-[#1c1c1e] text-white border border-border rounded-xl px-3 py-3 text-sm
                                       flex items-center justify-between active:scale-[0.98] transition-all cursor-pointer select-none"
                                >
                                    <span className={!form.category_id ? 'text-text-dim' : ''}>
                                        {categories.find(c => c.id == form.category_id)?.name || '無'}
                                    </span>
                                    <svg className="fill-current h-4 w-4 text-text-dim" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path d="M5.293 7.293a1 1 0 011.414 0L10 10.586l3.293-3.293a1 1 0 111.414 1.414l-4 4a1 1 0 01-1.414 0l-4-4a1 1 0 010-1.414z" /></svg>
                                </div>
                            </div>
                        </div>

                        {/* 日期 + 時間 */}
                        <div className="grid grid-cols-2 gap-3">
                            <div>
                                <label className="text-xs text-text-secondary mb-1.5 block">日期</label>
                                <input
                                    type="date" value={form.date}
                                    onChange={e => update('date', e.target.value)}
                                    className="w-full bg-surface border border-border rounded-xl px-3 py-3 text-sm
                                   focus:outline-none focus:border-accent transition-all"
                                />
                            </div>
                            <div>
                                <label className="text-xs text-text-secondary mb-1.5 block">時間</label>
                                <input
                                    type="time" value={form.time}
                                    onChange={e => update('time', e.target.value)}
                                    className="w-full bg-surface border border-border rounded-xl px-3 py-3 text-sm
                                   focus:outline-none focus:border-accent transition-all"
                                />
                            </div>
                        </div>

                        {/* 描述 */}
                        <div>
                            <label className="text-xs text-text-secondary mb-1.5 block">備註</label>
                            <input
                                type="text" value={form.description}
                                onChange={e => update('description', e.target.value)}
                                placeholder="選填"
                                className="w-full bg-surface border border-border rounded-xl px-4 py-3 text-sm
                               focus:outline-none focus:border-accent focus:ring-2 focus:ring-accent-glow transition-all"
                            />
                        </div>

                        </fieldset>
                        {/* 按鈕 */}
                        <div className="flex gap-3 pt-1">
                            {transaction && (
                                <button
                                    type="button" onClick={handleDelete} disabled={isSubmitting}
                                    className="px-5 py-3 text-sm rounded-xl bg-expense-bg text-expense
                                     active:scale-[0.98] transition-all disabled:opacity-50"
                                >刪除</button>
                            )}
                            <button
                                type="submit"
                                disabled={isSubmitting}
                                className="flex-1 py-3 bg-accent hover:bg-accent-hover text-white font-medium
                               rounded-xl transition-all active:scale-[0.98] disabled:opacity-50"
                            >{isSubmitting ? '處理中…' : uncertain ? '重試儲存' : (transaction ? '更新' : '儲存')}</button>
                        </div>
                        {submitError && <p className="text-xs text-expense">{submitError}</p>}
                    </form>
                )}
            </div>

            <ActionSheet
                visible={showAccountSheet}
                onClose={() => setShowAccountSheet(false)}
                title="選擇帳戶"
                options={accounts.map(a => ({ label: a.name, value: a.id }))}
                onSelect={(val) => update('account_id', val)}
                selectedValue={Number(form.account_id)}
            />

            <ActionSheet
                visible={showCategorySheet}
                onClose={() => setShowCategorySheet(false)}
                title="選擇分類"
                options={[
                    { label: '無', value: '' },
                    ...categories.map(c => ({ label: c.name, value: c.id }))
                ]}
                onSelect={(val) => update('category_id', val)}
                selectedValue={form.category_id ? Number(form.category_id) : ''}
            />
        </div>
    );
}
