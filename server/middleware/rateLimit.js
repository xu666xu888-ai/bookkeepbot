/**
 * F-02: 暴力嘗試防護 — 記憶體計數器
 * 同一 IP 連續失敗 5 次後鎖定 15 分鐘。
 *
 * 每個端點使用獨立的計數器，避免在一個端點的成功回應重設另一個端點的失敗次數。
 */
const MAX_ATTEMPTS = 5;
const LOCK_DURATION = 15 * 60 * 1000; // 15 分鐘

function createRateLimit({ label = '登入', resetOnSuccess = true } = {}) {
    const attempts = new Map();

    function middleware(req, res, next) {
        const ip = req.ip;
        const now = Date.now();
        let record = attempts.get(ip);
        if (record && now >= (record.lockedUntil || record.expiresAt || 0)) {
            attempts.delete(ip);
            record = null;
        }

        if (record && record.locked) {
            const remaining = Math.ceil((record.lockedUntil - now) / 1000 / 60);
            return res.status(429).json({ error: `${label}嘗試過多，請 ${remaining} 分鐘後再試` });
        }

        // 回應送出後依狀態碼記錄；不依賴特定的回應方法
        res.on('finish', () => {
            if (res.statusCode === 401) {
                const rec = attempts.get(ip) || { count: 0, locked: false };
                rec.count++;
                rec.expiresAt = Date.now() + LOCK_DURATION;
                if (rec.count >= MAX_ATTEMPTS) {
                    rec.locked = true;
                    rec.lockedUntil = Date.now() + LOCK_DURATION;
                    console.warn(`⚠️ IP ${ip} ${label}失敗 ${rec.count} 次，鎖定 15 分鐘`);
                }
                attempts.set(ip, rec);
            } else if (resetOnSuccess && res.statusCode === 200) {
                attempts.delete(ip);
            }
        });

        next();
    }

    // 定期清理過期紀錄（每 5 分鐘）
    const cleanupTimer = setInterval(() => {
        const now = Date.now();
        for (const [ip, record] of attempts) {
            if (now >= (record.lockedUntil || record.expiresAt || 0)) attempts.delete(ip);
        }
    }, 5 * 60 * 1000);
    cleanupTimer.unref?.();

    return middleware;
}

const loginRateLimit = createRateLimit({ label: '登入' });
// 存取碼端點在「尚未授權」時也會回 200，成功回應不可重設失敗次數
const accessCodeRateLimit = createRateLimit({ label: '存取碼', resetOnSuccess: false });

module.exports = { createRateLimit, loginRateLimit, accessCodeRateLimit };
