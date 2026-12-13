const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');

const db = require('./db');

/**
 * 建立 Express 應用程式（可被 server.js 與測試重複使用）
 */
function createApp() {
    const app = express();
    app.set('trust proxy', 1);

    app.use(helmet({
        contentSecurityPolicy: false, // CSP 由前端 Vite 管理
        crossOriginEmbedderPolicy: false, // Telegram WebApp 需要嵌入
    }));
    app.use(cors({
        origin: process.env.NODE_ENV === 'production'
            ? [process.env.MINI_APP_URL, 'https://web.telegram.org'].filter(Boolean)
            : '*',
        exposedHeaders: ['X-New-Token']
    }));
    app.use(express.json());

    // An accidentally empty/misconfigured production database must never accept writes.
    if (process.env.NODE_ENV === 'production') app.use('/api', async (req, res, next) => {
        try { await db.healthCheck(); next(); }
        catch { res.status(503).json({ error: '帳本暫時無法使用' }); }
    });

    // API 路由
    app.use('/api/auth', require('./routes/auth'));
    app.use('/api/transactions', require('./routes/transactions'));
    app.use('/api/accounts', require('./routes/accounts'));
    app.use('/api/categories', require('./routes/categories'));
    app.use('/api/ai', require('./routes/ai'));
    app.use('/api/telegram', require('./routes/telegram')); // F-07: 掛載 Telegram webhook

    // 健康檢查 (必須在 catch-all 之前)；會實際讀取資料庫，不進行任何寫入
    app.get('/health', async (req, res) => {
        try {
            await db.healthCheck();
            res.json({ status: 'ok', time: new Date().toISOString(), db: 'ok' });
        } catch (err) {
            console.error('❌ 健康檢查失敗:', err.message);
            res.status(503).json({ status: 'error', time: new Date().toISOString(), db: 'unavailable' });
        }
    });

    // 生產環境：提供前端靜態檔案 (catch-all 必須放最後)
    if (process.env.NODE_ENV === 'production') {
        const clientDist = path.join(__dirname, '..', 'client', 'dist');
        app.use(express.static(clientDist));
        app.get('*', (req, res) => {
            res.sendFile(path.join(clientDist, 'index.html'));
        });
    }

    return app;
}

module.exports = { createApp };
