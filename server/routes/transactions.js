const express = require('express');
const db = require('../db');
const { authMiddleware } = require('../middleware/auth');
const { triggerBackup } = require('../services/sheetsBackup');
const { sendError } = require('../errors');

const router = express.Router();

// 所有路由需要認證
router.use(authMiddleware);

function getIdempotencyKey(req) {
    const key = req.get('Idempotency-Key');
    if (!key) return null;
    const normalized = String(key).trim();
    return /^[a-zA-Z0-9:_-]{8,128}$/.test(normalized) ? normalized : null;
}

/**
 * GET /api/transactions
 * 查詢參數: search, account_id, category_id, date_from, date_to, page, limit
 */
router.get('/', async (req, res) => {
    try {
        const result = await db.listTransactions(req.query);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

/**
 * POST /api/transactions
 * Body: { date, time, item, amount, description, account_id, category_id }
 */
router.post('/', async (req, res) => {
    try {
        const { date, time, item, amount, type, description, account_id, category_id } = req.body;

        // F-03: 嚴格輸入校驗
        if (!date || !time || !item || amount === undefined || !account_id) {
            return res.status(400).json({ error: '缺少必要欄位：date, time, item, amount, account_id' });
        }
        const parsedAmount = Math.abs(Number(amount));
        if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
            return res.status(400).json({ error: '金額必須為有效正數' });
        }
        if (type && !['income', 'expense'].includes(type)) {
            return res.status(400).json({ error: 'type 僅允許 income 或 expense' });
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return res.status(400).json({ error: '日期格式錯誤，請使用 YYYY-MM-DD' });
        }
        if (!/^\d{2}:\d{2}$/.test(time)) {
            return res.status(400).json({ error: '時間格式錯誤，請使用 HH:mm' });
        }

        const idempotencyKey = getIdempotencyKey(req);
        const result = await db.createTransaction({
            date, time, item,
            amount: parsedAmount,
            type: type || 'expense',
            description: description || '',
            account_id: Number(account_id),
            category_id: category_id ? Number(category_id) : null,
        }, {
            idempotencyKey,
            method: req.method,
            path: req.baseUrl + req.route.path,
        });

        if (result.replay) {
            res.set('X-Idempotent-Replay', 'true');
            return res.status(result.status_code).json(result.body);
        }

        await triggerBackup();
        res.status(201).json(result.row);
    } catch (err) {
        sendError(res, err);
    }
});

/**
 * PUT /api/transactions/:id
 */
router.put('/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { date, time, item, amount, type, description, account_id, category_id } = req.body;

        const existing = await db.getTransactionById(id);
        if (!existing) {
            return res.status(404).json({ error: '交易記錄不存在' });
        }

        // F-03: PUT 輸入校驗
        if (amount !== undefined) {
            const parsedAmt = Math.abs(Number(amount));
            if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
                return res.status(400).json({ error: '金額必須為有效正數' });
            }
        }
        if (type && !['income', 'expense'].includes(type)) {
            return res.status(400).json({ error: 'type 僅允許 income 或 expense' });
        }
        if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return res.status(400).json({ error: '日期格式錯誤' });
        }
        if (time && !/^\d{2}:\d{2}$/.test(time)) {
            return res.status(400).json({ error: '時間格式錯誤' });
        }

        const updated = await db.updateTransaction(id, {
            date, time, item, amount, type, description, account_id, category_id,
        });

        await triggerBackup();
        res.json(updated);
    } catch (err) {
        sendError(res, err);
    }
});

/**
 * DELETE /api/transactions/:id
 */
router.delete('/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const existing = await db.getTransactionById(id);
        if (!existing) {
            return res.status(404).json({ error: '交易記錄不存在' });
        }

        await db.deleteTransaction(id);
        await triggerBackup();
        res.json({ message: '已刪除', id: Number(id) });
    } catch (err) {
        sendError(res, err);
    }
});

module.exports = router;
