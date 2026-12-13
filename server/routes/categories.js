const express = require('express');
const db = require('../db');
const { authMiddleware } = require('../middleware/auth');
const { triggerBackup } = require('../services/sheetsBackup');
const { sendError } = require('../errors');

const router = express.Router();

router.use(authMiddleware);

/**
 * GET /api/categories
 */
router.get('/', async (req, res) => {
    try {
        const categories = await db.listCategories();
        res.json(categories);
    } catch (err) {
        sendError(res, err);
    }
});

/**
 * POST /api/categories
 * Body: { name }
 */
router.post('/', async (req, res) => {
    try {
        const { name } = req.body;
        if (!name || !name.trim()) {
            return res.status(400).json({ error: '分類名稱不可為空' });
        }

        const newCat = await db.createCategory(name.trim());
        await triggerBackup();
        res.status(201).json(newCat);
    } catch (err) {
        sendError(res, err);
    }
});

/**
 * DELETE /api/categories/:id
 */
router.delete('/:id', async (req, res) => {
    try {
        const { id } = req.params;

        await db.deleteCategory(id);

        await triggerBackup();
        res.json({ message: '已刪除', id: Number(id) });
    } catch (err) {
        sendError(res, err);
    }
});

module.exports = router;
