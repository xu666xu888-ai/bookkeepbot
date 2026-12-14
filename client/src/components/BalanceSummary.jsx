import { formatMoney, formatSigned, sumByType } from '../ledgerView';

/**
 * 餘額總覽。
 * - 總計餘額與各帳戶餘額來自伺服器（涵蓋全部交易）。
 * - 收入／支出只統計 periodLabel 所指的範圍（本月，或目前的篩選結果）。
 */
export default function BalanceSummary({ accounts, periodTransactions = [], periodLabel }) {
    const totalBalance = accounts.reduce((sum, a) => sum + (a.balance || 0), 0);
    const period = sumByType(periodTransactions);

    return (
        <div className="space-y-3">
            <div className="glass rounded-2xl p-5">
                <p className="text-xs text-text-secondary mb-1 tracking-wider">總計餘額</p>
                <p className={`text-4xl font-bold tracking-tight tabular-nums ${totalBalance >= 0 ? 'text-income' : 'text-expense'}`}>
                    {formatSigned(totalBalance)}
                </p>

                <div className="mt-4 pt-3 border-t border-border">
                    <p className="text-[11px] text-text-secondary mb-2">{periodLabel}</p>
                    <div className="grid grid-cols-3 gap-3">
                        <Stat label="收入" value={`+$${formatMoney(period.income)}`} tone="text-income" />
                        <Stat label="支出" value={`-$${formatMoney(period.expense)}`} tone="text-expense" />
                        <Stat label="結餘" value={formatSigned(period.net)}
                            tone={period.net >= 0 ? 'text-text' : 'text-expense'} />
                    </div>
                </div>
            </div>

            {accounts.length > 1 && (
                <div className="flex gap-2.5 overflow-x-auto pb-1 scrollbar-none -mx-1 px-1">
                    {accounts.map(a => (
                        <div key={a.id} className="flex-shrink-0 glass rounded-xl px-4 py-3 min-w-[140px]">
                            <p className="text-xs text-text-secondary truncate">{a.name}</p>
                            <p className={`text-base font-semibold mt-1 tabular-nums ${(a.balance || 0) >= 0 ? 'text-text' : 'text-expense'}`}>
                                {formatSigned(a.balance)}
                            </p>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}

function Stat({ label, value, tone }) {
    return (
        <div className="min-w-0">
            <p className="text-[11px] text-text-secondary mb-0.5">{label}</p>
            <p className={`text-sm font-semibold tabular-nums truncate ${tone}`}>{value}</p>
        </div>
    );
}
