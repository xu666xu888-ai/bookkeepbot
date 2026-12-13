/**
 * 測試共用設定：必須在任何 server 模組被 require 之前載入。
 * 全部測試只使用 Firestore emulator，絕不接觸雲端資料。
 */
const os = require('os');
const path = require('path');
const fs = require('fs');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN || 'test-telegram-token';
process.env.BOT_ACCESS_TOKEN = process.env.BOT_ACCESS_TOKEN || 'test-bot-token';
process.env.ADMIN_TOTP_SECRET = process.env.ADMIN_TOTP_SECRET || 'JBSWY3DPEHPK3PXP';
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8081';
process.env.FIRESTORE_PROJECT_ID = process.env.FIRESTORE_PROJECT_ID || 'demo-bookkeep';
// 避免測試時對 GCE metadata server 做緩慢的憑證探測（emulator 不需要憑證）
process.env.GCE_METADATA_HOST = process.env.GCE_METADATA_HOST || '127.0.0.1:1';
// 舊 SQLite 後端在 RED 階段仍需要一個可寫目錄；僅使用平台暫存路徑
process.env.DB_PATH = process.env.DB_PATH || fs.mkdtempSync(path.join(os.tmpdir(), 'bookkeep-red-'));
