import { useState, useRef, useEffect } from 'react';
import { api, setToken } from '../api';

export default function LoginPage({ onSuccess, onNeedAccess, telegramUser, preAuth }) {
    const [code, setCode] = useState('');
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(false);
    const inputRef = useRef(null);

    useEffect(() => {
        inputRef.current?.focus();
    }, []);

    // 輸入滿 6 位數字就自動送出（頁面沒有送出按鈕，手機鍵盤不一定有 Enter）
    useEffect(() => {
        if (/^\d{6}$/.test(code) && !loading) handleSubmit();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [code]);

    const handleSubmit = async (e) => {
        e?.preventDefault();
        if (!code.trim() || loading) return;

        setLoading(true);
        setError('');

        try {
            const { token } = await api.login(code.trim(), preAuth);
            setToken(token);
            onSuccess();
        } catch (err) {
            // 存取驗證憑證過期 → 回到上一關重新取得
            if (err.code === 'need_access') { onNeedAccess?.(); return; }
            setError(err.message);
            setCode('');
            inputRef.current?.focus();
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="min-h-dvh flex items-center justify-center px-6">
            <div className="w-full max-w-xs animate-scale-in">
                <div className="text-center mb-8">
                    <h1 className="text-center text-xl font-semibold tracking-tight mb-8 text-text">
                        System Status
                    </h1>
                    {telegramUser && (
                        <p className="text-sm text-text-dim mt-2">
                            Verification Required
                        </p>
                    )}
                </div>

                <form onSubmit={handleSubmit} className="glass rounded-2xl p-5">
                    <input
                        ref={inputRef}
                        type="password"
                        inputMode="numeric"
                        maxLength={6}
                        aria-label="Verification code"
                        autoComplete="one-time-code"
                        value={code}
                        onChange={e => setCode(e.target.value.replace(/\D/g, ''))}
                        disabled={loading}
                        className="w-full bg-surface-2 border border-border rounded-xl px-4 py-4
                       text-center text-lg
                       text-text
                       focus:outline-none focus:border-accent focus:ring-2 focus:ring-accent-glow
                       transition-all duration-200
                       disabled:opacity-50"
                    />

                    {error && (
                        <p className="mt-3 text-sm text-expense text-center">
                            {error}
                        </p>
                    )}

                    {loading && (
                        <div className="mt-4 flex justify-center">
                            <div className="w-5 h-5 border-2 border-accent/30 border-t-accent rounded-full animate-spin" />
                        </div>
                    )}
                </form>
            </div>
        </div>
    );
}
