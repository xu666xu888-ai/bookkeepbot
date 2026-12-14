/** AI 解析路由：上游逾時、非 JSON、格式異常都要有明確回應，且結果會被清理。 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.DEEPSEEK_API_KEY = 'test-deepseek-key';
const h = require('./helpers/harness');

let srv;
let upstream;
const realFetch = global.fetch;

before(async () => {
    srv = await h.startTestServer();
    await h.clearEmulator();
    await h.request(srv.base, '/api/accounts', { method: 'POST', body: { name: '公積金' } });
    await h.request(srv.base, '/api/categories', { method: 'POST', body: { name: '飲食' } });
    // 只攔截對 DeepSeek 的請求，其餘（測試對本機 server 的請求）照常
    global.fetch = (url, options) => (String(url).includes('api.deepseek.com')
        ? upstream(url, options) : realFetch(url, options));
});
after(async () => { global.fetch = realFetch; await srv.close(); });
beforeEach(() => { upstream = null; });

const parse = (text) => h.request(srv.base, '/api/ai/parse', { method: 'POST', body: { text } });
const reply = (content, status = 200) => async () => new Response(
    JSON.stringify({ choices: [{ message: { content } }] }), { status, headers: { 'content-type': 'application/json' } });

test('valid reply is mapped to ids and sanitized', async () => {
    upstream = reply(JSON.stringify({ transactions: [
        { item: '早餐', amount: -50, isIncome: false, category: '飲食', account: '公積金', date: '2026-12-14', time: '08:00' },
        { item: '怪日期', amount: 10, date: '12/14', time: '8點', category: '不存在' },
        { item: '', amount: 10 },
        { item: '零元', amount: 0 },
        null,
    ] }));
    const res = await parse('早餐 50');
    assert.equal(res.status, 200);
    assert.equal(res.body.transactions.length, 2);
    const [a, b] = res.body.transactions;
    assert.equal(a.amount, 50);
    assert.equal(a.category_id, 1);
    assert.equal(a.account_id, 1);
    assert.match(b.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(b.time, /^\d{2}:\d{2}$/);
    assert.equal(b.category_id, '');
});

test('reply wrapped in a code fence is still parsed', async () => {
    upstream = reply('```json\n{"transactions":[{"item":"午餐","amount":120}]}\n```');
    const res = await parse('午餐 120');
    assert.equal(res.status, 200);
    assert.equal(res.body.transactions[0].item, '午餐');
});

test('non-JSON or wrong-shape reply returns 502 instead of crashing', async () => {
    upstream = reply('抱歉，我無法處理');
    assert.equal((await parse('x')).status, 502);
    upstream = reply('{"transactions":"none"}');
    assert.equal((await parse('x')).status, 502);
});

test('upstream HTTP error returns 502', async () => {
    upstream = reply('{}', 500);
    assert.equal((await parse('x')).status, 502);
});

test('upstream timeout returns 504 with a usable message', async () => {
    upstream = async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
    const res = await parse('x');
    assert.equal(res.status, 504);
    assert.match(res.body.error, /逾時/);
});

test('network failure returns 502', async () => {
    upstream = async () => { throw new TypeError('fetch failed'); };
    assert.equal((await parse('x')).status, 502);
});
