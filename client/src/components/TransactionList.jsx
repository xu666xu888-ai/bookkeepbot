import { formatDayLabel, formatMoney, formatMonthLabel, formatSigned, groupByMonth } from '../ledgerView';

export default function TransactionList({ transactions, total, filtered, onEdit, onLoadMore, loadingMore }) {
    if (transactions.length === 0) {
        return (
            <div className="glass rounded-2xl p-10 text-center">
                <p className="text-text-secondary text-sm">{filtered ? '沒有符合條件的交易' : '尚無交易記錄'}</p>
                {!filtered && <p className="text-xs text-text-dim mt-1">點擊右下角 + 新增第一筆</p>}
            </div>
        );
    }

    const months = groupByMonth(transactions);
    const remaining = total - transactions.length;

    return (
        <div className="space-y-6">
            {months.map(m => (
                <section key={m.month} aria-label={formatMonthLabel(m.month)}>
                    <div className="flex items-baseline justify-between px-1 mb-3">
                        <h2 className="text-lg font-semibold tracking-tight">{formatMonthLabel(m.month)}</h2>
                        <p className="text-xs tabular-nums text-text-secondary">
                            <span className="text-income">+${formatMoney(m.income)}</span>
                            <span className="mx-1.5 text-text-dim">/</span>
                            <span className="text-expense">-${formatMoney(m.expense)}</span>
                            <span className="mx-1.5 text-text-dim">·</span>
                            {m.count} 筆
                        </p>
                    </div>

                    <div className="space-y-4">
                        {m.days.map(day => (
                            <div key={day.date}>
                                <div className="flex items-center gap-3 mb-2 px-1">
                                    <p className="text-xs font-medium text-text-secondary">{formatDayLabel(day.date)}</p>
                                    <div className="flex-1 h-px bg-border" />
                                    <p className="text-xs text-text-secondary tabular-nums">{formatSigned(day.net)}</p>
                                </div>

                                <div className="glass rounded-2xl divide-y divide-border overflow-hidden">
                                    {day.items.map(tx => (
                                        <button
                                            type="button"
                                            key={tx.id}
                                            className="w-full text-left flex items-center px-4 py-3.5 gap-3 active:bg-surface-2 transition-colors"
                                            onClick={() => onEdit(tx)}
                                        >
                                            <div className="flex-1 min-w-0">
                                                <div className="flex items-center gap-2">
                                                    <p className="font-medium text-sm truncate">{tx.item}</p>
                                                    {tx.category_name && (
                                                        <span className="text-[10px] bg-surface-3 text-text-secondary px-1.5 py-0.5 rounded-md flex-shrink-0">
                                                            {tx.category_name}
                                                        </span>
                                                    )}
                                                </div>
                                                <p className="text-xs text-text-secondary mt-0.5 truncate">
                                                    {tx.time?.slice(0, 5)} · {tx.account_name}
                                                    {tx.description ? ` · ${tx.description}` : ''}
                                                </p>
                                            </div>

                                            <p className={`font-semibold text-sm tabular-nums flex-shrink-0 ${tx.type === 'income' ? 'text-income' : 'text-expense'}`}>
                                                {tx.type === 'income' ? '+' : '-'}${formatMoney(tx.amount)}
                                            </p>
                                        </button>
                                    ))}
                                </div>
                            </div>
                        ))}
                    </div>
                </section>
            ))}

            {remaining > 0 ? (
                <button
                    type="button"
                    onClick={onLoadMore}
                    disabled={loadingMore}
                    className="w-full py-3 rounded-xl bg-surface-2 text-sm text-text-secondary
                     active:scale-[0.99] transition-all disabled:opacity-50"
                >{loadingMore ? '載入中…' : `載入更多（還有 ${remaining} 筆）`}</button>
            ) : (
                <p className="text-xs text-text-dim text-center">共 {total} 筆</p>
            )}
        </div>
    );
}
