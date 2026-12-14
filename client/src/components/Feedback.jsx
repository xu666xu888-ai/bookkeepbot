import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';

/**
 * 全域提示與確認對話框，取代瀏覽器原生的 alert / confirm
 * （原生對話框在 Telegram Mini App 內會被擋下或顯示異常）。
 */
const FeedbackContext = createContext(null);

const TOAST_DURATION = { success: 2200, info: 2600, error: 4500 };

export function FeedbackProvider({ children }) {
    const [toasts, setToasts] = useState([]);
    const [dialog, setDialog] = useState(null);
    const nextId = useRef(1);

    const toast = useCallback((message, type = 'info') => {
        const id = nextId.current++;
        setToasts(list => [...list.slice(-2), { id, message, type }]);
        setTimeout(() => setToasts(list => list.filter(t => t.id !== id)), TOAST_DURATION[type] || 2600);
    }, []);

    const confirm = useCallback((options) => new Promise(resolve => {
        setDialog({ ...options, resolve });
    }), []);

    const closeDialog = (result) => {
        dialog?.resolve(result);
        setDialog(null);
    };

    const value = useMemo(() => ({ toast, confirm }), [toast, confirm]);

    return (
        <FeedbackContext.Provider value={value}>
            {children}

            <div className="fixed top-0 inset-x-0 z-[80] flex flex-col items-center gap-2 px-4 pt-3 safe-top pointer-events-none"
                role="status" aria-live="polite">
                {toasts.map(t => (
                    <div key={t.id}
                        className={`toast pointer-events-auto max-w-sm w-full rounded-xl px-4 py-3 text-sm shadow-xl animate-toast-in
                            ${t.type === 'error' ? 'toast-error' : t.type === 'success' ? 'toast-success' : ''}`}>
                        {t.message}
                    </div>
                ))}
            </div>

            {dialog && (
                <div className="fixed inset-0 z-[70] bg-black/70 backdrop-blur-sm flex items-center justify-center px-6 animate-fade-in"
                    onClick={(e) => { if (e.target === e.currentTarget) closeDialog(false); }}>
                    <div role="alertdialog" aria-modal="true"
                        className="w-full max-w-xs bg-[#1c1c1e] border border-white/10 rounded-2xl p-5 animate-scale-in shadow-2xl">
                        <h3 className="font-semibold text-base">{dialog.title}</h3>
                        {dialog.message && (
                            <p className="text-sm text-text-secondary mt-2 whitespace-pre-line">{dialog.message}</p>
                        )}
                        <div className="flex gap-2 mt-5">
                            <button onClick={() => closeDialog(false)}
                                className="flex-1 py-3 rounded-xl bg-white/5 text-sm text-text-secondary active:scale-[0.98] transition-all">
                                {dialog.cancelLabel || '取消'}
                            </button>
                            <button onClick={() => closeDialog(true)} autoFocus
                                className={`flex-1 py-3 rounded-xl text-sm font-medium text-white active:scale-[0.98] transition-all
                                    ${dialog.danger ? 'bg-expense' : 'bg-accent'}`}>
                                {dialog.confirmLabel || '確定'}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </FeedbackContext.Provider>
    );
}

export function useFeedback() {
    const ctx = useContext(FeedbackContext);
    if (!ctx) throw new Error('useFeedback 必須在 FeedbackProvider 內使用');
    return ctx;
}
