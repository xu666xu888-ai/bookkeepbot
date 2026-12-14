/**
 * 帳本畫面用的純函式（可獨立 headless 測試）：日期、金額格式與月份／日期分組。
 */

const pad = (n) => String(n).padStart(2, '0');

/** 本地時區的 YYYY-MM-DD（不可用 toISOString，會在跨日時差一天）。 */
export function localDateString(date = new Date()) {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function localTimeString(date = new Date()) {
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatMoney(value) {
    return Math.abs(Number(value) || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
}

/** 帶正負號的金額，例如 -$1,200。 */
export function formatSigned(value) {
    const n = Number(value) || 0;
    return `${n < 0 ? '-' : ''}$${formatMoney(n)}`;
}

export function sumByType(transactions) {
    let income = 0;
    let expense = 0;
    for (const t of transactions) {
        const amount = Math.abs(Number(t.amount)) || 0;
        if (t.type === 'income') income += amount;
        else expense += amount;
    }
    return { income, expense, net: income - expense };
}

/**
 * 依月份、再依日期分組，保留傳入的順序（伺服器已由新到舊排序）。
 * 回傳 [{ month: 'YYYY-MM', income, expense, net, count, days: [{ date, income, expense, net, items }] }]
 */
export function groupByMonth(transactions) {
    const months = [];
    const monthIndex = new Map();

    for (const tx of transactions) {
        const month = String(tx.date).slice(0, 7);
        let m = monthIndex.get(month);
        if (!m) {
            m = { month, days: [], dayIndex: new Map(), items: [] };
            monthIndex.set(month, m);
            months.push(m);
        }
        let d = m.dayIndex.get(tx.date);
        if (!d) {
            d = { date: tx.date, items: [] };
            m.dayIndex.set(tx.date, d);
            m.days.push(d);
        }
        d.items.push(tx);
        m.items.push(tx);
    }

    return months.map(m => ({
        month: m.month,
        count: m.items.length,
        ...sumByType(m.items),
        days: m.days.map(d => ({ date: d.date, items: d.items, ...sumByType(d.items) })),
    }));
}

export function formatMonthLabel(month, today = new Date()) {
    const [year, mon] = month.split('-').map(Number);
    return year === today.getFullYear() ? `${mon} 月` : `${year} 年 ${mon} 月`;
}

export function formatDayLabel(dateStr, today = new Date()) {
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    if (dateStr === localDateString(today)) return '今天';
    if (dateStr === localDateString(yesterday)) return '昨天';

    const d = new Date(`${dateStr}T00:00:00`);
    const weekdays = ['日', '一', '二', '三', '四', '五', '六'];
    return `${d.getMonth() + 1}/${d.getDate()} 週${weekdays[d.getDay()]}`;
}
