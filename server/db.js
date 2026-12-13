/**
 * 相容匯出點：舊程式碼以 `require('../db')` 取得帳本存取層。
 * production 已改為 Firestore，SQLite 僅保留在 migration CLI/測試。
 */
module.exports = require('./store');
