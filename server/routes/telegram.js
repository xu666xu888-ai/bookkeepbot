const express = require('express');
const crypto = require('crypto');
function webhookSecret(accessToken) {
    return accessToken ? crypto.createHmac('sha256', accessToken).update('bookkeepbot:telegram-webhook:v1').digest('hex') : null;
}
const { handleUpdate } = require('../bot/handler');

const router = express.Router();

/**
 * POST /api/telegram/webhook
 * Telegram Webhook 入口 (不需要 JWT 驗證)
 */
router.post('/webhook', async (req, res) => {
    const expected = webhookSecret(process.env.BOT_ACCESS_TOKEN);
    const actual = req.get('X-Telegram-Bot-Api-Secret-Token') || '';
    if (!expected || actual.length !== expected.length ||
        !crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected))) {
        return res.sendStatus(403);
    }
    try {
        await handleUpdate(req.body);
        res.sendStatus(200);
    } catch (err) {
        console.error('Telegram webhook error:', err);
        res.sendStatus(200); // 即使出錯也回 200，避免 Telegram 重試
    }
});

module.exports = router;
module.exports.webhookSecret = webhookSecret;
