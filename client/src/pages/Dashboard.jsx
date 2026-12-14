import { useState, useEffect, useCallback, useRef } from 'react';
import { api, logout } from '../api';
import { localDateString } from '../ledgerView';
import { useFeedback } from '../components/Feedback';
import TransactionList from '../components/TransactionList';
import TransactionForm from '../components/TransactionForm';
import BalanceSummary from '../components/BalanceSummary';
import SearchFilter from '../components/SearchFilter';
import AccountManager from '../components/AccountManager';
import CategoryManager from '../components/CategoryManager';

const PAGE_SIZE = 200;

export default function Dashboard() {
    const { toast, confirm } = useFeedback();

    const [transactions, setTransactions] = useState([]);
    const [accounts, setAccounts] = useState([]);
    const [categories, setCategories] = useState([]);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState('');
    const [loadingMore, setLoadingMore] = useState(false);
    const [filters, setFilters] = useState({});
    const [showForm, setShowForm] = useState(false);
    const [editingTx, setEditingTx] = useState(null);

    const [showSearch, setShowSearch] = useState(false);
    const [showAccounts, setShowAccounts] = useState(false);
    const [showCategories, setShowCategories] = useState(false);

    // 最新的篩選條件；避免較慢的舊請求覆蓋較新的結果
    const filtersRef = useRef(filters);
    const requestSeq = useRef(0);
    const hasFilters = Object.keys(filters).length > 0;

    const loadTransactions = useCallback(async (f = filtersRef.current) => {
        const seq = ++requestSeq.current;
        const res = await api.getTransactions({ ...f, limit: PAGE_SIZE, page: 1 });
        if (seq !== requestSeq.current) return;
        setTransactions(res.data);
        setTotal(res.total);
    }, []);

    const loadAccounts = useCallback(async () => setAccounts(await api.getAccounts()), []);
    const loadCategories = useCallback(async () => setCategories(await api.getCategories()), []);

    const loadAll = useCallback(async () => {
        setLoading(true);
        setLoadError('');
        try {
            await Promise.all([loadTransactions(), loadAccounts(), loadCategories()]);
        } catch (err) {
            setLoadError(err.message || '載入失敗');
        } finally {
            setLoading(false);
        }
    }, [loadTransactions, loadAccounts, loadCategories]);

    useEffect(() => { loadAll(); }, [loadAll]);

    /** 寫入成功後重新整理；重新整理失敗不代表寫入失敗，只提示畫面可能不是最新。 */
    const refreshAfterWrite = useCallback(async (...loaders) => {
        try {
            await Promise.all(loaders.map(load => load()));
        } catch {
            toast('已儲存，但畫面更新失敗，請下拉或重新開啟', 'error');
        }
    }, [toast]);

    const handleFilter = async (f) => {
        filtersRef.current = f;
        setFilters(f);
        try {
            await loadTransactions(f);
        } catch (err) {
            toast(err.message || '查詢失敗', 'error');
        }
    };

    const handleLoadMore = async () => {
        if (loadingMore) return;
        setLoadingMore(true);
        const seq = requestSeq.current;
        try {
            const page = Math.floor(transactions.length / PAGE_SIZE) + 1;
            const res = await api.getTransactions({ ...filtersRef.current, limit: PAGE_SIZE, page });
            if (seq !== requestSeq.current) return;
            setTransactions(list => {
                const seen = new Set(list.map(t => t.id));
                return [...list, ...res.data.filter(t => !seen.has(t.id))];
            });
            setTotal(res.total);
        } catch (err) {
            toast(err.message || '載入失敗', 'error');
        } finally {
            setLoadingMore(false);
        }
    };

    const closeForm = () => { setShowForm(false); setEditingTx(null); };

    // 錯誤往上拋給表單顯示（表單需要依錯誤類型決定是否沿用同一個 idempotency key）
    const handleSave = async (data, options = {}) => {
        if (editingTx) await api.updateTransaction(editingTx.id, data);
        else await api.createTransaction(data, options);
        closeForm();
        toast(editingTx ? '已更新' : '已儲存', 'success');
        await refreshAfterWrite(loadTransactions, loadAccounts);
    };

    const handleSaveBatch = async (payloads, options = {}) => {
        const res = await api.createTransactionsBatch(payloads, options);
        closeForm();
        toast(`已儲存 ${res.data.length} 筆`, 'success');
        await refreshAfterWrite(loadTransactions, loadAccounts);
    };

    const handleDelete = async (tx) => {
        const ok = await confirm({
            title: '刪除這筆交易？',
            message: `${tx.item}　$${Math.abs(tx.amount).toLocaleString()}\n刪除後無法復原。`,
            confirmLabel: '刪除',
            danger: true,
        });
        if (!ok) return;
        await api.deleteTransaction(tx.id);
        closeForm();
        toast('已刪除', 'success');
        await refreshAfterWrite(loadTransactions, loadAccounts);
    };

    const handleLogout = async () => {
        if (await confirm({ title: '登出？', confirmLabel: '登出' })) logout();
    };

    if (loading) {
        return (
            <div className="min-h-dvh flex items-center justify-center">
                <div className="w-8 h-8 border-2 border-accent/30 border-t-accent rounded-full animate-spin" />
            </div>
        );
    }

    if (loadError) {
        return (
            <div className="min-h-dvh flex items-center justify-center px-6">
                <div className="glass rounded-2xl p-6 text-center max-w-xs w-full">
                    <p className="font-semibold">無法載入帳本</p>
                    <p className="text-sm text-text-secondary mt-2 break-words">{loadError}</p>
                    <button onClick={loadAll}
                        className="mt-5 w-full py-3 rounded-xl bg-accent text-white text-sm font-medium active:scale-[0.98] transition-all">
                        重試
                    </button>
                </div>
            </div>
        );
    }

    const currentMonth = localDateString().slice(0, 7);
    const periodTransactions = hasFilters
        ? transactions
        : transactions.filter(t => String(t.date).startsWith(currentMonth));
    const periodLabel = hasFilters
        ? (transactions.length < total ? `篩選結果（已載入 ${transactions.length} / ${total} 筆）` : `篩選結果（${total} 筆）`)
        : '本月';

    return (
        <div className="min-h-dvh pb-28 safe-top">
            <header className="sticky top-0 z-30 glass safe-top">
                <div className="max-w-2xl mx-auto px-4 py-3 flex items-center justify-between">
                    <h1 className="text-base font-semibold tracking-tight">史萊姆-好玩遊戲區</h1>
                    <div className="flex items-center gap-1.5">
                        <HeaderButton label="搜尋與篩選" active={hasFilters} onClick={() => setShowSearch(true)}>
                            <path d="M21 21l-4.3-4.3M17 10.5a6.5 6.5 0 11-13 0 6.5 6.5 0 0113 0z" />
                        </HeaderButton>
                        <HeaderButton label="帳戶管理" onClick={() => setShowAccounts(true)}>
                            <path d="M3 10l9-6 9 6M5 10v9M19 10v9M9 10v9M15 10v9M3 20h18" />
                        </HeaderButton>
                        <HeaderButton label="分類管理" onClick={() => setShowCategories(true)}>
                            <path d="M4 7h7l2 2h7v10H4z" />
                        </HeaderButton>
                        <HeaderButton label="登出" onClick={handleLogout}>
                            <path d="M12 3v9M6.3 7.3a8 8 0 1011.4 0" />
                        </HeaderButton>
                    </div>
                </div>
            </header>

            <main className="max-w-2xl mx-auto px-4 mt-4 space-y-5">
                <BalanceSummary accounts={accounts} periodTransactions={periodTransactions} periodLabel={periodLabel} />

                {hasFilters && (
                    <div className="flex items-center justify-between rounded-xl bg-accent/10 border border-accent/20 px-4 py-2.5">
                        <span className="text-xs text-accent-hover">已套用篩選</span>
                        <button onClick={() => handleFilter({})} className="text-xs text-text-secondary underline underline-offset-2">
                            清除
                        </button>
                    </div>
                )}

                {accounts.length === 0 && (
                    <button onClick={() => setShowAccounts(true)}
                        className="w-full glass rounded-2xl p-4 text-sm text-left">
                        還沒有帳戶。<span className="text-accent-hover">先建立一個帳戶</span>才能開始記帳。
                    </button>
                )}

                <TransactionList
                    transactions={transactions}
                    total={total}
                    filtered={hasFilters}
                    onEdit={(tx) => { setEditingTx(tx); setShowForm(true); }}
                    onLoadMore={handleLoadMore}
                    loadingMore={loadingMore}
                />
            </main>

            {showSearch && (
                <SearchFilter
                    accounts={accounts}
                    categories={categories}
                    initial={filters}
                    onFilter={handleFilter}
                    onClose={() => setShowSearch(false)}
                />
            )}

            {showAccounts && (
                <AccountManager
                    accounts={accounts}
                    onUpdate={() => refreshAfterWrite(loadAccounts, loadTransactions)}
                    onClose={() => setShowAccounts(false)}
                />
            )}

            {showCategories && (
                <CategoryManager
                    categories={categories}
                    onUpdate={() => refreshAfterWrite(loadCategories, loadTransactions)}
                    onClose={() => setShowCategories(false)}
                />
            )}

            {showForm && (
                <TransactionForm
                    accounts={accounts}
                    categories={categories}
                    transaction={editingTx}
                    onSave={handleSave}
                    onSaveBatch={handleSaveBatch}
                    onDelete={handleDelete}
                    onClose={closeForm}
                />
            )}

            {!showForm && accounts.length > 0 && (
                <button
                    onClick={() => { setEditingTx(null); setShowForm(true); }}
                    aria-label="新增交易"
                    className="fixed bottom-6 right-6 w-14 h-14 rounded-2xl
                     bg-accent hover:bg-accent-hover
                     text-white text-2xl shadow-lg shadow-accent/20
                     flex items-center justify-center transition-all duration-200
                     active:scale-90 z-40"
                >
                    +
                </button>
            )}
        </div>
    );
}

function HeaderButton({ label, active = false, onClick, children }) {
    return (
        <button
            onClick={onClick}
            aria-label={label}
            title={label}
            className={`w-10 h-10 flex items-center justify-center rounded-xl transition-all
                ${active ? 'bg-accent/20 text-accent-hover' : 'bg-surface-2 text-text-secondary hover:text-text'}`}
        >
            <svg viewBox="0 0 24 24" className="w-[18px] h-[18px]" fill="none" stroke="currentColor"
                strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                {children}
            </svg>
        </button>
    );
}
