# Firestore 帳本：操作、搬遷與備份

production 帳本已由 SQLite + GCS FUSE 改為 Firestore。SQLite 僅保留在 migration CLI 與測試。
既有 HTTP API 路徑、JSON 形狀、登入/TOTP、數字 ID、排序/篩選/餘額與前端操作皆不變。

## 資料模型（row/document collections）

| Collection | 內容 |
|------------|------|
| `accounts/{id}` | `id`, `name`, `created_at` |
| `account_names/{sha256(name)}` | 帳戶名稱唯一性索引 |
| `categories/{id}` | `id`, `name` |
| `category_names/{sha256(name)}` | 分類名稱唯一性索引 |
| `transactions/{id}` | `id`,`date`,`time`,`item`,`amount`,`type`,`description`,`account_id`,`category_id`,`created_at` |
| `bot_users/{chat_id}` | `chat_id`, `authorized`, `authorized_at` |
| `idempotency_keys/{sha256(method,path,key)}` | `key`,`method`,`path`,`status_code`,`response_body`,`request_hash`,`created_at` |
| `meta/sequences` | `accounts`/`categories`/`transactions` 數字 ID high-water mark |
| `meta/ledger` | schema 版本、來源 hash、counts、sequences（由 CLI 寫入） |
| `meta/snapshot_seq`, `meta/sheets_state` | 備份快照序號與 Sheets 寫入排序控制 |

- 新交易/帳戶/分類的數字 ID 由 `meta/sequences` 在 Firestore transaction 內配發，永不重用。
- 名稱唯一性、關聯完整性、分類刪除的 unlink + delete、冪等建立皆在同一個 transaction 完成。
- 分類刪除採原子性：同一 transaction 內將關聯交易的 `category_id` 設為 `null` 後刪除分類。
- 有交易的帳戶不可刪除（409）。

## 環境變數

| 變數 | 說明 |
|------|------|
| `FIRESTORE_PROJECT_ID` | production 必填（或 `GOOGLE_CLOUD_PROJECT`）；缺少時啟動即失敗 |
| `FIRESTORE_DATABASE_ID` | 選用，預設 `(default)` |
| `FIRESTORE_EMULATOR_HOST` | 僅限本機/測試；production 設定此值會被拒絕 |
| `GCS_BACKUP_BUCKET` | 選用，GCS 邏輯快照備份 bucket |
| `GOOGLE_SHEET_ID` | 選用，Google Sheets 全量備份 |

> 服務啟動只驗證設定、不建立任何空帳本；`GET /health` 讀取搬遷完成標記，不寫入；未完成搬遷時回 503 並拒絕 API 操作。

## Migration CLI

只讀取 SQLite 副本，永不修改來源；目標非空（且非同一來源）時拒絕覆蓋；同一來源重跑安全。
輸出使用 `--json` 取得機器可讀結果，內容只含 hash/counts/sequences，不含財務內容。

```bash
# 目標連線（三選一）
export FIRESTORE_EMULATOR_HOST=127.0.0.1:8081
export FIRESTORE_PROJECT_ID=demo-bookkeep
# 或 --emulator-host / --project

# 1) 乾跑：只讀來源、計算 digest/counts，不寫入
node scripts/firestore-migrate.js --mode dry-run --source ./.scratch/firestore-upgrade/legacy.db --json

# 2) 匯入空白目標並核對
node scripts/firestore-migrate.js --mode import  --source ./.scratch/firestore-upgrade/legacy.db --json

# 3) 核對來源與目標（逐欄 digest、sequence 高水位、外鍵）
node scripts/firestore-migrate.js --mode verify  --source ./.scratch/firestore-upgrade/legacy.db --json
```

Exit code：`0` 成功/相符、`1` 設定或安全條件失敗（例如 `TARGET_NONEMPTY`）、`2` 核對不符。
`import` 後若核對不符會自動 rollback 剛寫入的資料並 fail closed。

保留資料：所有 accounts/categories/transactions/bot_users/idempotency_keys 逐欄等值，
以及 `sqlite_sequence` 的 accounts/categories/transactions 高水位（例如 4 / 9 / 171）。

## 備份與還原

每次財務寫入 commit 後會建立**單一一致的 Firestore 讀取快照**，再同時：

- **GCS**：`ledger/snapshot-<seq>-<timestamp>.json`，使用 `ifGenerationMatch: 0` 確保既有物件不被覆蓋。
- **Sheets**：以 Firestore lease + `last_written_seq` 排序，較舊的並行快照不會覆蓋較新的內容。
- 空帳本（0 筆交易）不覆蓋既有備份。

快照為 schema 版本化邏輯快照（含 `digest`、`sequences`），可用 CLI 還原並核對：

```bash
node scripts/firestore-migrate.js --mode restore         --snapshot ./snapshot.json --json
node scripts/firestore-migrate.js --mode verify-snapshot --snapshot ./snapshot.json --json
```

`triggerBackup()` 絕不向外拋出錯誤：財務交易已在 commit 後，備份失敗不會被回報為記帳失敗，
且日誌不含財務內容或密鑰。

## 正式切換與回退

1. 停止記帳寫入，確認舊 SQLite generation 未變動。
2. 對空白的正式 Firestore 執行 `import`，再執行 `verify`（digest 相符）。
3. 部署新版本，Cloud Run 設定 `FIRESTORE_PROJECT_ID`、最低實例 0、請求制計費。
4. `GET /health` 回應 `{status:"ok",db:"ok"}` 代表可讀取 Firestore。
5. 舊 SQLite、GCS bucket、備份與舊映像全部保留，不刪除。
6. 若切換後尚無新寫入，可將流量切回保留的舊 revision。若已有新寫入，先停止寫入、備份並將 Firestore 新資料與 SQLite 核對／同步，才可切回舊版；直接回退會看不到切換後新增的帳目。不要刪除 Firestore 或舊來源。

## 測試

```bash
npm test          # 自動啟動專案內 Firestore emulator（cache 在 .scratch）並執行所有測試
```

測試僅使用 emulator 與暫存 fixtures；私有 157 筆 fixture 為 `.scratch/firestore-upgrade/legacy.db`，
永不提交或輸出內容。

## 安全與成本

執行身分使用 `bookkeepbot-runtime`：Firestore user、備份 bucket objectCreator、既有六項 Secret 各自 accessor；Sheet 另授予 writer。舊共用身分保留供舊版回退與既有建置，不自行移除其角色。Telegram webhook 使用既有 BOT_ACCESS_TOKEN 的 domain-separated HMAC 派生 secret，部署時同步 setWebhook，無新增第七項付費 Secret。
Cloud Run min 0、max 1、concurrency 1、request CPU billing；Firestore us-central1 Standard Native 免費額度。AI 供應商、Artifact Registry、GCS 等費用分開計算，不保證總帳單為零。

還原 CLI 單筆原子匯入限制為 450 次文件寫入，超過時安全拒絕；目前 157 筆帳目在此上限內。更大帳本需要另外設計分批 staging 還原，不能直接使用此 CLI。
