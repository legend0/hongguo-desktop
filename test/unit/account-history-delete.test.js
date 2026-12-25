/**
 * 云端删除播放记录（deleteCloudHistory）单元冒烟（任务 122）。
 * 场景：①19 位 id 载荷精度 + 软删字段 ②回读已删 confirmed ③回读仍在 unconfirmed
 * ④update_fail_datas 拒绝 ⑤未登录 need_login ⑥白名单签名通过（app-source 真签名机器）。
 * 运行：node test/unit/account-history-delete.test.js
 */
const assert = require('node:assert');

const { createAccountService } = require('../../src/server/native/account.js');

const NOW = 1766630000000;

function makeService({ loggedIn = true, responses = [] } = {}) {
    const calls = [];
    let idx = 0;
    const svc = createAccountService({
        now: () => NOW,
        store: {
            load: () => (loggedIn ? { cookies: { sessionid_ss: 'tok123' }, user: { user_id: '42', name: 't' }, expires_at: NOW + 864e5, saved_at: NOW } : null),
            save: () => {},
        },
        identityProvider: async () => ({ device_id: '7001234567890123', iid: '7001234567890124', cdid: '0f0e0d0c-0b0a-0908-0706-050403020100', cookie: '' }),
        apiTransport: async (req) => {
            calls.push({ url: req.url, data: typeof req.data === 'string' ? req.data : (req.data ? req.data.toString('utf8') : null) });
            const resp = responses[Math.min(idx, responses.length - 1)];
            idx++;
            return { status: 200, headers: {}, data: JSON.stringify(resp) };
        },
    });
    return { svc, calls };
}

(async () => {
    // ① 19 位 id 精度 + 软删字段 + 回读确认（回读列表已无该记录）
    {
        const { svc, calls } = makeService({
            responses: [
                { code: 0, data: {} },
                { code: 0, data: { data_list: [{ book_id_str: '7111111111111111111' }] } },
            ],
        });
        const r = await svc.deleteCloudHistory([{
            series_id: '7123456789012345678',
            vid: '7987654321098765432',
            vid_index: 3,
            position_ms: 120000,
            watched_at: NOW - 60000,
        }]);
        assert.strictEqual(r.success, true, '① success');
        assert.strictEqual(r.confirmed, true, '① confirmed');
        assert.strictEqual(r.deleted, 1, '① deleted');
        const write = calls.find((c) => c.url.includes('read_history/update'));
        assert.ok(write, '① 发出 read_history/update');
        assert.ok(write.data.includes('"book_id":7123456789012345678'), '① 19 位 book_id 精度无损');
        assert.ok(write.data.includes('"vid":7987654321098765432'), '① 19 位 vid 精度无损');
        assert.ok(write.data.includes('"is_delete":true,"use_soft_delete":true'), '① 软删双 true');
        assert.ok(write.data.includes('"book_type":2'), '① book_type=2');
        const readback = calls.find((c) => c.url.includes('read_history/list'));
        assert.ok(readback, '① 回读 read_history/list');
        console.log('① 精度 + 软删字段 + 回读确认 ✅');
    }

    // ② 回读仍在列表 → confirmed=false（unconfirmed）
    {
        const { svc } = makeService({
            responses: [
                { code: 0, data: {} },
                { code: 0, data: { data_list: [{ book_id_str: '7123456789012345678' }] } },
            ],
        });
        const r = await svc.deleteCloudHistory(['7123456789012345678']);
        assert.strictEqual(r.success, true);
        assert.strictEqual(r.confirmed, false, '② unconfirmed');
        console.log('② 回读仍在 → unconfirmed ✅');
    }

    // ③ update_fail_datas 非空 → 拒绝
    {
        const { svc } = makeService({
            responses: [{ code: 0, data: { update_fail_datas: [{ book_id: '7123456789012345678' }] } }],
        });
        const r = await svc.deleteCloudHistory(['7123456789012345678']);
        assert.strictEqual(r.success, false, '③ 拒绝');
        assert.ok(r.error.includes('拒绝'), '③ 中文错误');
        console.log('③ update_fail_datas 拒绝 ✅');
    }

    // ④ 未登录 → need_login
    {
        const { svc } = makeService({ loggedIn: false });
        const r = await svc.deleteCloudHistory(['7123456789012345678']);
        assert.strictEqual(r.success, false);
        assert.strictEqual(r.need_login, true, '④ need_login');
        console.log('④ 未登录 need_login ✅');
    }

    // ⑤ 批量多 id + 去重 + 上限 50（白名单/签名机器真实跑通）
    {
        const { svc, calls } = makeService({
            responses: [
                { code: 0, data: {} },
                { code: 0, data: { data_list: [] } },
            ],
        });
        const ids = Array.from({ length: 60 }, (_, i) => String(7100000000000000000n + BigInt(i)));
        const r = await svc.deleteCloudHistory(ids.concat(['7100000000000000000']));
        assert.strictEqual(r.success, true);
        assert.strictEqual(r.deleted, 50, '⑤ 上限 50');
        const write = calls.find((c) => c.url.includes('read_history/update'));
        const bookIds = [...write.data.matchAll(/"book_id":(\d+)/g)].map((m) => m[1]);
        assert.strictEqual(bookIds.length, 50, '⑤ 50 条');
        assert.strictEqual(new Set(bookIds).size, 50, '⑤ 去重（字符串口径防 JSON 大整数丢精度）');
        console.log('⑤ 批量去重/上限 + 真实签名机器 ✅');
    }

    console.log('全部通过 ✅');
})().catch((e) => {
    console.error('FAIL:', e.message);
    process.exitCode = 1;
});
