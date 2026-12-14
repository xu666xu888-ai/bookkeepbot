# 史萊姆-好玩遊戲區 (AI Bookkeeping)

個人專用記帳系統，結合 **React 現代化介面** 與 **AI 智能填入** 功能。

## 核心功能

- **AI 智能填入**：輸入「早餐 50」或「房租 28000 電費 2000」，自動解析品項、金額、帳戶與分類。
- **多筆批次處理**：支援一次輸入多筆交易，預覽時可移除個別項目，確認後以單一請求原子寫入（全部成功或全部不寫入），整批只備份一次；網路不確定時重試不會重複記帳。
- **現代化 UI**：採用深色玻璃擬態 (Glassmorphism) 設計，手機操作流暢。
- **安全驗證**：Telegram 授權或存取碼 → TOTP (Google Authenticator) → JWT 滑動視窗。TOTP 登入必須帶著前一關簽發的短效憑證，存取碼與 TOTP 各自有失敗次數限制。
- **Firestore 帳本**：row/document collections + transaction，取代舊 SQLite/GCS FUSE。

## 快速開始 (本地開發)

```bash
# 1. 安裝依賴
npm install
cd client && npm install && cd ..

# 2. 設定環境變數
cp .env.example .env
# 編輯 .env，填入 ADMIN_TOTP_SECRET、FIRESTORE_PROJECT_ID

# 3. 生成 TOTP Secret（加入 Google Authenticator）
node -e "const { authenticator } = require('otplib'); const s = authenticator.generateSecret(); console.log('Secret:', s); console.log('URI:', authenticator.keyuri('admin', 'Bookkeeping', s))"

# 4. 啟動開發伺服器（本機可用 Firestore emulator）
npm run dev
```

## 登入流程

1. `POST /api/auth/telegram`：帶 Telegram `initData`（已授權帳號）或存取碼 `accessToken`，通過後回傳 10 分鐘有效的 `preAuth`。
2. `POST /api/auth/login`：帶 `code`（TOTP）與 `preAuth`，通過後回傳登入用 JWT。

不在 Telegram 內開啟時，需先輸入存取碼（`BOT_ACCESS_TOKEN`）才能進到 TOTP。

## 環境變數

| 變數 | 說明 | 範例 |
|------|------|------|
| `ADMIN_TOTP_SECRET` | TOTP Secret (Google Authenticator) | `JBSWY3DPEHPK3PXP` |
| `JWT_SECRET` | JWT 簽名密鑰 | 隨機長字串 |
| `FIRESTORE_PROJECT_ID` | Firestore 專案（production 必填） | `my-project` |
| `FIRESTORE_EMULATOR_HOST` | 本機測試 emulator | `127.0.0.1:8081` |
| `GCS_BACKUP_BUCKET` | 選用：GCS 邏輯快照備份 bucket | `bookkeeping-backup` |
| `GOOGLE_SHEET_ID` | 選用：Google Sheets 全量備份 | `1rmKO-...` |
| `PORT` | 伺服器埠 | `3000` (Cloud Run 自動注入) |

> production 缺少 `FIRESTORE_PROJECT_ID` 時服務啟動即失敗（fail closed），不會自動建立空帳本。

## Migration / 備份

- 搬遷、備份、還原與正式切換步驟詳見 [`docs/firestore-migration.md`](docs/firestore-migration.md)。
- 測試：`npm test`（自動啟動專案內 Firestore emulator）。

## Cloud Run 部署指引

本專案支援 **Cloud Run (Gen2)** 部署，帳本儲存於 **Firestore**，不再需要 GCS FUSE 掛載 SQLite。

```bash
export PROJECT_ID=你的專案ID
export REGION=asia-east1

gcloud run deploy bookkeeping \
  --source . \
  --region ${REGION} \
  --platform managed \
  --allow-unauthenticated \
  --execution-environment gen2 \
  --min-instances 0 \
  --set-env-vars "ADMIN_TOTP_SECRET=填入你的Secret,JWT_SECRET=填入隨機字串,FIRESTORE_PROJECT_ID=${PROJECT_ID},GOOGLE_SHEET_ID=你的SheetID"
```

> - `source .` 會自動識別 `Dockerfile`（Node 24 alpine）並構建。
> - 服務使用請求制計費；低使用量時帳單仍可能因其他雲端資源而變動，免費額度不等於總帳單為零。
> - 正式切換前務必先對空白 Firestore 執行 migration CLI 的 `import` + `verify`。

## 技術棧

- **前端**: React 19 + Vite 6 + Tailwind CSS 4
- **後端**: Express 4 + `@google-cloud/firestore`
- **AI**: DeepSeek API（維持既有 provider/model）
- **部署**: Google Cloud Run Gen2（Node 24 alpine）
