/**
 * 云端播放记录全量分页读取（historyFull）单元冒烟（任务 121 续）。
 * 场景：①分页循环（next_offset）+ has_more 结束 + complete=true ②同剧多集去重保留最新
 * ③is_delete 软删行过滤 ④分页超限仍 has_more → complete=false ⑤未登录 need_login。
 * 运行：node test/unit/account-history-full.test.js
 */
const assert = require('node:assert');

const { createAccountService } = require('../../src/server/native/account.js');

const NOW = 1766630000000;

function makeService({ loggedIn = true, pages = [], logRequests = false } = {}) {
    const urls = [];
    let idx = 0;
    const svc = createAccountService({
        now: () => NOW,
        store: {
            load: () => (loggedIn ? { cookies: { sessionid_ss: 'tok123' }, user: { user_id: '42', name: 't' }, expires_at: NOW + 864e5, saved_at: NOW } : null),
            save: () => {},
        },
        identityProvider: async () => ({ device_id: '7001234567890123', iid: '7001234567890124', cdid: '0f0e0d0c-0b0a-0908-0706-050403020100', cookie: '' }),
        apiTransport: async (req) => {
            urls.push(req.url);
            if (logRequests) console.log('  [req]', req.url.slice(0, 140));
            const resp = pages[Math.min(idx, pages.length - 1)];
            idx++;
            return { status: 200, headers: {}, data: JSON.stringify(resp) };
        },
    });
    return { svc, urls };
}

const row = (bookId, vidIndex, watchedAt, extra = {}) => ({
    book_id_str: bookId,
    vid: String(7000000000000000000n + BigInt(vidIndex)),
    vid_index: vidIndex,
    current_play_time: 120000,
    current_total_time: 300000,
    read_timestamp_ms: watchedAt,
    episode_cnt: 80,
    series_title: `剧${bookId.slice(-3)}`,
    ...extra,
});

(async () => {
    // ① 两页循环 + complete；② 同剧两行去重取最新；③ is_delete 行过滤
    {
        const { svc, urls } = makeService({
            pages: [
                { code: 0, data: { data_list: [
                    row('7100000000000000001', 1, NOW - 5000),
                    row('7100000000000000001', 2, NOW - 1000), // 同剧第二行（更新）
                    row('7100000000000000002', 1, NOW - 2000),
                    { ...row('7100000000000000003', 1, NOW - 3000), is_delete: 1 }, // 软删行
                ], has_more: true, next_offset: 4 } },
                { code: 0, data: { data_list: [
                    row('7100000000000000004', 1, NOW - 4000),
                ], has_more: false } },
            ],
        });
        const r = await svc.historyFull();
        assert.strictEqual(r.success, true, '① success');
        assert.strictEqual(r.complete, true, '① complete');
        assert.strictEqual(r.items.length, 3, '① 去重后 3 条（软删行剔除 + 同剧并 1）');
        const merged = r.items.find((x) => x.series_id === '7100000000000000001');
        assert.strictEqual(merged.watched_at, NOW - 1000, '② 同剧保留最新 watched_at');
        assert.ok(r.items.every((x) => x.series_id !== '7100000000000000003'), '③ 软删行已过滤');
        assert.ok(urls.some((u) => u.includes('offset=4')), '① 第二页 offset=next_offset');
        console.log('①②③ 分页循环 / 去重 / 软删过滤 ✅');
    }

    // ④ 分页超限仍 has_more → complete=false（5 页后停止）
    {
        const page = { code: 0, data: { data_list: [row('7100000000000000009', 1, NOW - 1000)], has_more: true, next_offset: 50 } };
        const { svc } = makeService({ pages: [page] }); // 恒返回同一页（has_more 永真）
        const r = await svc.historyFull();
        assert.strictEqual(r.success, true);
        assert.strictEqual(r.complete, false, '④ 超限不完整');
        console.log('④ 分页超限 → complete=false ✅');
    }

    // ⑤ 未登录 → need_login
    {
        const { svc } = makeService({ loggedIn: false });
        const r = await svc.historyFull();
        assert.strictEqual(r.success, false);
        assert.strictEqual(r.need_login, true, '⑤ need_login');
        console.log('⑤ 未登录 need_login ✅');
    }

    console.log('全部通过 ✅');
})().catch((e) => {
    console.error('FAIL:', e.message);
    process.exitCode = 1;
});
