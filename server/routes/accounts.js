const express = require('express');
const db = require('../db');
const { authMiddleware } = require('../middleware/auth');
const { triggerBackup } = require('../services/sheetsBackup');
const { sendError } = require('../errors');

const router = express.Router();

router.use(authMiddleware);

/**
 * GET /api/accounts
 * 回傳帳戶列表，含各帳戶餘額
 */
router.get('/', async (req, res) => {
    try {
        const accounts = await db.listAccounts();
        res.json(accounts);
    } catch (err) {
        sendError(res, err);
    }
});

/**
 * POST /api/accounts
 * Body: { name }
 */
router.post('/', async (req, res) => {
    try {
        const { name } = req.body;
        if (!name || !name.trim()) {
            return res.status(400).json({ error: '帳戶名稱不可為空' });
        }

        const newAccount = await db.createAccount(name.trim());
        await triggerBackup();
        res.status(201).json(newAccount);
    } catch (err) {
        sendError(res, err);
    }
});

/**
 * PUT /api/accounts/:id
 * Body: { name }
 */
router.put('/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { name } = req.body;

        if (!name || !name.trim()) {
            return res.status(400).json({ error: '帳戶名稱不可為空' });
        }

        const updated = await db.updateAccount(id, name.trim());
        await triggerBackup();
        res.json(updated);
    } catch (err) {
        sendError(res, err);
    }
});

/**
 * DELETE /api/accounts/:id
 */
router.delete('/:id', async (req, res) => {
    try {
        const { id } = req.params;

        await db.deleteAccount(id);
        await triggerBackup();
        res.json({ message: '已刪除', id: Number(id) });
    } catch (err) {
        sendError(res, err);
    }
});

module.exports = router;
