import { useState, useEffect, useCallback } from 'react';
import { isLoggedIn, api } from './api';
import TelegramGate from './components/TelegramGate';
import LoginPage from './pages/LoginPage';
import Dashboard from './pages/Dashboard';

/**
 * App — 三階段認證流程
 * 1. Telegram initData 驗簽（已授權的 Telegram 帳號可直接進入第 3 步）
 * 2. 存取碼授權（首次使用，或不在 Telegram 內開啟時）
 * 3. TOTP 登入（必須帶著前兩步取得的 preAuth 憑證）
 */
export default function App() {
    const [loggedIn, setLoggedIn] = useState(isLoggedIn());
    // 'checking' | 'need_token' | 'need_totp'
    const [stage, setStage] = useState('checking');
    const [telegramUser, setTelegramUser] = useState(null);
    const [preAuth, setPreAuth] = useState(null);

    const applyAuthResult = useCallback((result) => {
        if (result.user) setTelegramUser(result.user);
        if (result.status === 'need_totp' && result.preAuth) {
            setPreAuth(result.preAuth);
            setStage('need_totp');
        } else {
            setPreAuth(null);
            setStage('need_token');
        }
    }, []);

    const checkTelegram = useCallback(async () => {
        const tg = window.Telegram?.WebApp;
        if (tg) {
            tg.ready();
            tg.expand();
            if (tg.themeParams) {
                document.documentElement.style.setProperty('--tg-bg', tg.themeParams.bg_color || '#0a0a0a');
            }
        }

        if (isLoggedIn()) {
            setLoggedIn(true);
            return;
        }

        if (tg?.initData) {
            try {
                applyAuthResult(await api.telegramAuth(tg.initData));
                return;
            } catch {
                // 驗簽失敗時不封鎖，改走存取碼
            }
        }
        setPreAuth(null);
        setStage('need_token');
    }, [applyAuthResult]);

    useEffect(() => { checkTelegram(); }, [checkTelegram]);

    // 錯誤往上拋，由 TelegramGate 顯示在輸入框下方
    const handleAuthorize = async (accessToken) => {
        const initData = window.Telegram?.WebApp?.initData || '';
        let result;
        try {
            result = await api.telegramAuth(initData, accessToken);
        } catch (err) {
            // initData 驗簽失敗（403）時，仍可只靠存取碼通過這一關
            if (!initData || err.status !== 403) throw err;
            result = await api.telegramAuth('', accessToken);
        }
        applyAuthResult(result);
    };

    if (loggedIn) return <Dashboard />;

    if (stage === 'need_totp') {
        return <LoginPage
            preAuth={preAuth}
            telegramUser={telegramUser}
            onSuccess={() => setLoggedIn(true)}
            onNeedAccess={() => { setPreAuth(null); setStage('need_token'); }}
        />;
    }

    return <TelegramGate status={stage} user={telegramUser} onAuthorized={handleAuthorize} />;
}
