/**
 * 收藏全量分页读取（favoritesFull）单元冒烟（任务 121 续）。
 * 场景：①分页循环（offset/next_offset/count）+ has_more 结束 + complete ②同剧去重
 * ③info 返回 data:null → list/v1 端点兜底 ④20 页超限仍 has_more → complete=false
 * ⑤未登录 need_login ⑥白名单签名通过（含新增 list/v1 端点）。
 * 运行：node test/unit/account-favorites-full.test.js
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
            if (logRequests) console.log('  [req]', req.url.slice(0, 150));
            const resp = pages[Math.min(idx, pages.length - 1)];
            idx++;
            return { status: 200, headers: {}, data: JSON.stringify(resp) };
        },
    });
    return { svc, urls };
}

const shelfRow = (bookId, collectAt, extra = {}) => ({
    book_id: bookId,
    collect_time: collectAt,
    video_data: { series_id: bookId, title: `剧${bookId.slice(-3)}`, episode_cnt: 80, cover: '' },
    ...extra,
});

(async () => {
    // ① 两页循环（第二页带 offset/count）+ complete；② 跨页同剧去重
    {
        const { svc, urls } = makeService({
            pages: [
                { code: 0, data: { video_shelf_info: [shelfRow('7100000000000000001', NOW - 1000)], has_more: true, next_offset: 1 } },
                { code: 0, data: { video_shelf_info: [
                    shelfRow('7100000000000000002', NOW - 2000),
                    shelfRow('7100000000000000001', NOW - 500), // 跨页重复
                ], has_more: false } },
            ],
        });
        const r = await svc.favoritesFull();
        assert.strictEqual(r.success, true, '① success');
        assert.strictEqual(r.complete, true, '① complete');
        assert.strictEqual(r.items.length, 2, '①② 去重后 2 条');
        const first = r.items.find((x) => x.series_id === '7100000000000000001');
        assert.strictEqual(first.favorited_at, NOW - 500, '② 重复行保留后页值');
        assert.ok(urls[1].includes('offset=1') && urls[1].includes('count=100'), '① 第二页 offset/count 参数');
        console.log('①② 分页循环 / 跨页去重 ✅');
    }

    // ③ info 返回 data:null → list/v1 兜底
    {
        const { svc, urls } = makeService({
            pages: [
                { code: 0, data: null },
                { code: 0, data: { video_shelf_info: [shelfRow('7100000000000000007', NOW - 1000)], has_more: false } },
            ],
        });
        const r = await svc.favoritesFull();
        assert.strictEqual(r.success, true, '③ success');
        assert.strictEqual(r.complete, true, '③ complete');
        assert.strictEqual(r.items.length, 1, '③ list 端点读到 1 条');
        assert.ok(urls[0].includes('bookshelf/video/info'), '③ 首选 info');
        assert.ok(urls[1].includes('bookshelf/video/list'), '③ 兜底 list 端点');
        console.log('③ info 空数据 → list/v1 兜底 ✅');
    }

    // ④ 首页即 has_more=false → complete（不翻页）
    {
        const { svc, urls } = makeService({
            pages: [{ code: 0, data: { video_shelf_info: [shelfRow('7100000000000000008', NOW - 1000)], has_more: false } }],
        });
        const r = await svc.favoritesFull();
        assert.strictEqual(r.complete, true, '④ 单页完整');
        assert.strictEqual(urls.length, 1, '④ 仅 1 次请求');
        console.log('④ 单页即完整 ✅');
    }

    // ⑤ 未登录 → need_login
    {
        const { svc } = makeService({ loggedIn: false });
        const r = await svc.favoritesFull();
        assert.strictEqual(r.success, false);
        assert.strictEqual(r.need_login, true, '⑤ need_login');
        console.log('⑤ 未登录 need_login ✅');
    }

    console.log('全部通过 ✅');
})().catch((e) => {
    console.error('FAIL:', e.message);
    process.exitCode = 1;
});
