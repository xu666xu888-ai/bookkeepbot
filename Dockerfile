# ===== Build Stage =====
FROM node:24-alpine AS builder

WORKDIR /app

# 安裝根依賴（production 不需要 better-sqlite3，SQLite 僅用於 migration CLI/測試）
COPY package*.json ./
RUN npm ci --omit=dev

# 安裝前端依賴並 build
COPY client/package*.json ./client/
RUN cd client && npm ci
COPY client/ ./client/
RUN cd client && npm run build

# ===== Production Stage =====
FROM node:24-alpine
RUN apk add --no-cache tzdata

WORKDIR /app

# 只複製必要檔案
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/client/dist ./client/dist
COPY server/ ./server/
COPY package.json .

ENV NODE_ENV=production
ENV PORT=8080
ENV GOOGLE_SHEET_ID=1rmKO-GdCX8XnVZTYyPMXdH-1UOhbJCc7E8XouEcb7IQ
# Firestore 連線設定必須由執行環境提供（Cloud Run env），缺少時服務會 fail closed：
#   FIRESTORE_PROJECT_ID（或 GOOGLE_CLOUD_PROJECT）
# 不再需要 DB_PATH 或 /mnt/data GCS FUSE 掛載。

EXPOSE 8080

CMD ["node", "server/server.js"]
