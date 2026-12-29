// SPDX-License-Identifier: GPL-3.0-only
// 播放取址模块门面：App 端播放地址获取的唯一对外入口。
// 迁移自 app-source.js（fetchAppPlayUrl/fetchAppPlayUrlInner/取址熔断器），
// 并按参考项目 PR#106 将播放域签名切换至 v5 移动端机制（见 v5-sign.js）。
const logger = require('../services/logger');
const { getPlaybackDevice, DEFAULT_PROFILE } = require('../native/playback-device');
const { normalizeDownloadQuality } = require('../native/download-quality');
const { resolveViaOpenhongguo } = require('../native/openhongguo-fallback');
const { resolveUpstreamEntry, clearEntryCache, entryCache, prefetchEntries } = require('./upstream');
const { parseEntryPlayInfo, isHevcCodec } = require('./entry');

/** 取址失败熔断：滑动窗口时长（仅统计 EMPTY_RESPONSE / BUSINESS_REJECTED 两类"服务端拒绝"失败） */
const FAILURE_WINDOW_MS = 60 * 1000;
/** 窗口内允许的失败次数上限（达到即熔断） */
const FAILURE_BUDGET = 5;
/** 熔断持续时间（期间直接快速失败，不再请求取址/设备接口，防风控窗口期高频重试放大风险） */
const CIRCUIT_OPEN_MS = 45 * 1000;
/** 滑动窗口内的取址失败时间戳 */
let playFailureTimestamps = [];
/** 熔断开启时刻（0 = 未熔断） */
let playCircuitOpenedAt = 0;

/** 自研阶梯黑名单阈值：连续全空次数（任务 124，用户确认改为 1 次——上游收紧期首次全空即长冷却，避免无谓自研请求） */
const LADDER_EMPTY_LIMIT = 1;
/** 自研阶梯黑名单窗口（期间跳过自研阶梯直接走 openhongguo SDK；窗口过后首个播放自动重试自研；任务 124 用户确认 24h） */
const LADDER_BLACKOUT_MS = 24 * 60 * 60 * 1000;
/** 自研阶梯连续全空计数（自研成功即清零） */
let ladderEmptyStreak = 0;
/** 自研阶梯黑名单截止时间（0 = 未熔断） */
let ladderBlackoutUntil = 0;
/** openhongguo SDK 取址结果缓存 TTL（与 entryCache 同口径 3 分钟；SDK 播放 URL 带时效签名不宜过长） */
const SDK_CACHE_TTL_MS = 3 * 60 * 1000;
/** SDK 取址结果缓存上限（LRU 淘汰最旧） */
const SDK_CACHE_LIMIT = 8;
/** SDK 取址结果缓存（vid -> { result, opts, expires }；opts 为解析参数快照，命中要求完全一致） */
const sdkPlayInfoCache = new Map();

/** 记录一次取址失败；60s 窗口内累计 ≥5 次则开启熔断 */
function recordPlayFailure() {
    const now = Date.now();
    playFailureTimestamps = playFailureTimestamps.filter(t => now - t < FAILURE_WINDOW_MS);
    playFailureTimestamps.push(now);
    if (playFailureTimestamps.length >= FAILURE_BUDGET) playCircuitOpenedAt = now;
}

/** 熔断检查：开启期内抛 RATE_LIMITED 快速失败；冷却结束后清零预算重新计数 */
function assertCircuitClosed() {
    const now = Date.now();
    if (playCircuitOpenedAt && now - playCircuitOpenedAt < CIRCUIT_OPEN_MS) {
        const wait = Math.ceil((CIRCUIT_OPEN_MS - (now - playCircuitOpenedAt)) / 1000);
        throw Object.assign(new Error(`取址失败过于频繁，请 ${wait}s 后重试`), { code: 'RATE_LIMITED' });
    }
    if (playCircuitOpenedAt) {
        playCircuitOpenedAt = 0;
        playFailureTimestamps = [];
    }
}

/**
 * 解析参数快照键（任务 120）：SDK 缓存命中要求与请求参数完全一致——
 * 不同清晰度/HEVC 能力/转码开关解析出的变体集不可跨参数复用。
 * @param {Object} [options] - 取址选项
 * @returns {string} 参数快照键
 */
function sdkOptionsKey(options = {}) {
    return [
        options.quality ?? '',
        options.allowLowerQuality === true ? 'lq' : '',
        options.allowBytevc2 === true ? 'bv2' : '',
        options.allowHevc === false ? 'nohevc' : '',
        options.allowHevcTranscode === true ? 'hevcTc' : '',
    ].join('|');
}

/**
 * 写入 openhongguo SDK 取址结果缓存（LRU 上限淘汰最旧；任务 120）。
 * @param {string} vid - 分集编号
 * @param {Object} result - resolveViaOpenhongguo 返回的播放信息
 * @param {Object} options - 本次取址选项（快照入缓存）
 * @returns {void}
 */
function rememberSdkResult(vid, result, options) {
    sdkPlayInfoCache.set(String(vid), {
        result, opts: sdkOptionsKey(options), expires: Date.now() + SDK_CACHE_TTL_MS,
    });
    while (sdkPlayInfoCache.size > SDK_CACHE_LIMIT) {
        sdkPlayInfoCache.delete(sdkPlayInfoCache.keys().next().value);
    }
}

/**
 * 读取 SDK 取址结果缓存：TTL 过期或解析参数不一致视为未命中（并清除该条目）。
 * @param {string} vid - 分集编号
 * @param {Object} [options] - 当前取址选项（与快照比对）
 * @returns {Object|null} 命中返回播放信息，未命中返回 null
 */
function cachedSdkResult(vid, options = {}) {
    const key = String(vid);
    const cached = sdkPlayInfoCache.get(key);
    if (!cached) return null;
    if (cached.expires <= Date.now() || cached.opts !== sdkOptionsKey(options)) {
        sdkPlayInfoCache.delete(key);
        return null;
    }
    return cached.result;
}

/**
 * openhongguo SDK 后台预取（任务 120）：自研阶梯熔断期间，对随行下一集逐个走
 * SDK 取址并写入 SDK 结果缓存，恢复无感切集（切集命中缓存零请求零等待）；
 * 串行执行（SDK 内部设备互斥），失败静默不影响当前播放。
 * @param {string[]} vids - 随行预取分集编号（≤3 个）
 * @param {Object} options - 主集解析参数快照（预取结果按同参数缓存，保证切集命中）
 * @param {AbortSignal} [signal] - 中止信号
 * @returns {void}
 */
function sdkPrefetch(vids, options, signal) {
    if (!Array.isArray(vids) || !vids.length) return;
    void (async () => {
        for (const nVid of vids) {
            if (signal?.aborted) return;
            if (cachedSdkResult(nVid, options) || entryCache.has(nVid)) continue;
            try {
                const result = await resolveViaOpenhongguo(nVid, { signal, timeoutMs: 10000 });
                if (result) rememberSdkResult(nVid, result, options);
            } catch { /* 预取失败静默 */ }
        }
    })();
}

// 同 vid 并发共享（vid -> Promise）：StrictMode 双挂载/双击重试会让签名请求翻倍，放大风控风险
const playInflight = new Map();

/**
 * 在途共享等待者与底层任务解耦取消：底层 promise 绑定的超时信号由主任务持有，
 * 等待者各自的 abort 信号只影响自身返回（提前 reject），不波及其它共享者（任务 85）。
 * @param {Promise<Object>} p - 共享的取址 promise
 * @param {AbortSignal} [signal] - 当前等待者的取消信号
 * @returns {Promise<Object>} 仅受当前等待者 signal 与底层任务结果影响的 promise
 */
function detachSignal(p, signal) {
    if (!signal) return p;
    if (signal.aborted) {
        return Promise.reject(Object.assign(new Error('已取消'), { code: 'ERR_CANCELED' }));
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error('已取消'), { code: 'ERR_CANCELED' }));
        signal.addEventListener('abort', onAbort, { once: true });
        p.then(
            (v) => {
                signal.removeEventListener('abort', onAbort);
                resolve(v);
            },
            (e) => {
                signal.removeEventListener('abort', onAbort);
                reject(e);
            },
        );
    });
}

/**
 * App 端取址入口（含失败熔断 + 并发去重）：
 * - 每次调用先做熔断检查（60s 内 ≥5 次服务端拒绝失败 → 45s 内快速失败）；
 * - 仅统计 EMPTY_RESPONSE / BUSINESS_REJECTED（服务端拒绝类），网络/超时类不计入，
 *   避免弱网环境被误熔断；
 * - 并发去重按「vid + 全部解析参数」为键共享同一次取址（任务 85），refresh=true 不参与；
 *   等待者各自的 abort 信号经 detachSignal 解耦，只取消自身不波及其它共享者。
 * @param {string} vid - 分集编号
 * @param {{quality?: string, allowLowerQuality?: boolean, allowBytevc2?: boolean, allowHevc?: boolean, allowHevcTranscode?: boolean, refresh?: boolean, nextVid?: string, nextVids?: string[], signal?: AbortSignal}} [options] - 取址选项
 * @returns {Promise<Object>} 播放信息（首选变体 + variants 全集 + duration）
 * @throws {Error} RATE_LIMITED / EMPTY_RESPONSE / BUSINESS_REJECTED 等取址错误
 */
async function fetchAppPlayUrl(vid, options = {}) {
    assertCircuitClosed();
    // 共享键纳入全部解析参数：不同清晰度/HEVC 能力/续播预取参数的调用不共享结果，
    // 避免后到者拿到按首个调用者参数过滤的变体（任务 85）
    const key = [
        String(vid || ''),
        options.quality ?? '',
        options.allowLowerQuality === true ? 'lq' : '',
        options.allowBytevc2 === true ? 'bv2' : '',
        options.allowHevc === false ? 'nohevc' : '',
        options.allowHevcTranscode === true ? 'hevcTc' : '',
        options.nextVid ? String(options.nextVid) : '',
        Array.isArray(options.nextVids) ? options.nextVids.join(',') : '',
    ].join('|');
    if (!options.refresh && playInflight.has(key)) {
        return detachSignal(playInflight.get(key), options.signal);
    }
    const p = (async () => {
        try {
            return await fetchAppPlayUrlInner(vid, options);
        } catch (error) {
            if (error.code === 'EMPTY_RESPONSE' || error.code === 'BUSINESS_REJECTED') recordPlayFailure();
            throw error;
        }
    })().finally(() => playInflight.delete(key));
    if (!options.refresh) playInflight.set(key, p);
    return p;
}

/**
 * 取址内部实现：缓存命中直读 → 上游取址（三轮设备阶梯）→ 片源解析；
 * 空响应/缺模型类失败追加 openhongguo SDK 终局兜底（任务 63 追加）。
 * @param {string} vid - 分集编号
 * @param {{quality?: string, allowLowerQuality?: boolean, allowBytevc2?: boolean, allowHevc?: boolean, allowHevcTranscode?: boolean, refresh?: boolean, nextVid?: string, nextVids?: string[], signal?: AbortSignal}} [options] - 取址选项
 * @returns {Promise<Object>} 播放信息
 * @throws {Error} 兜底耗尽后上抛原始错误
 */
async function fetchAppPlayUrlInner(vid, options = {}) {
    const requestedQuality = normalizeDownloadQuality(options.quality);
    const allowLowerQuality = options.allowLowerQuality === true && requestedQuality !== 'auto';
    vid = String(vid || '');
    if (!/^\d{1,30}$/.test(vid)) throw new Error('分集编号无效');
    const deadline = Date.now() + 12000;
    const timeoutSignal = AbortSignal.timeout(12000);
    // 底层任务只绑超时信号（任务 85）：等待者的个人取消由共享层 detachSignal 解耦，
    // 避免首个调用者 abort 使共享中的其它等待者一并失败；12s 超时兜底仍然生效
    const signal = timeoutSignal;
    // 当前设备机型档案（同步读取内存/持久化身份，不触发注册请求），用于流 UA 与设备参数一致
    const profile = getPlaybackDevice.currentProfile?.() || DEFAULT_PROFILE;
    // HEVC 能力透传（渲染层硬解探测结果；allowHevcTranscode 表示可用 ffmpeg 兜底转码）
    const allowHevc = options.allowHevc !== false;
    const allowHevcTranscode = options.allowHevcTranscode === true;

    if (!options.refresh && entryCache.has(vid)) {
        const cached = entryCache.get(vid);
        if (cached?.expires > Date.now()) {
            try {
                return await parseEntryPlayInfo(vid, cached.entry, requestedQuality, allowLowerQuality, deadline, signal, options.allowBytevc2 === true, allowHevc, allowHevcTranscode, profile);
            } catch (error) {
                if (error.code === 'UNSUPPORTED_BYTEVC2' || error.code === 'UNSUPPORTED_HEVC') throw error;
                entryCache.delete(vid);
            }
        } else {
            entryCache.delete(vid);
        }
    }

    // 随行预取分集（nextVid/nextVids，≤3 个）：单集扁平协议下由主集成功后
    // prefetchEntries 后台逐集补取进 entryCache（speculative 模式，不触发设备恢复）
    const extras = [];
    const requested = Array.isArray(options.nextVids) ? options.nextVids : options.nextVid ? [options.nextVid] : [];
    for (const next of requested) {
        const nVid = String(next || '');
        if (/^\d{1,30}$/.test(nVid) && nVid !== vid && !extras.includes(nVid)) {
            extras.push(nVid);
            if (extras.length >= 3) break;
        }
    }

    // 取址主流程（任务 120 重构）：自研三轮设备阶梯（黑名单窗口内跳过）
    // → openhongguo SDK 终局兜底。黑名单（任务 120，用户确认）：自研阶梯连续 2 次
    // 全空响应 → 1 小时内直接走 SDK，避免每次播放重复消耗三轮设备阶梯的无效请求
    // 与等待（3~6s）；窗口过后首个播放自动重试自研（上游恢复即成功清零）。
    // SDK 结果缓存 + SDK 预取：自研不可用期间随行预取也走 SDK 写缓存，
    // 切集命中缓存零请求零等待（无感切集恢复）。
    let ladderError = null;
    const ladderBlocked = Date.now() < ladderBlackoutUntil;
    if (!ladderBlocked) {
        try {
            const currentEntry = await resolveUpstreamEntry(vid, options.refresh === true, signal);
            // 自研取址成功：清零黑名单计数（上游恢复即回归自研主通道）
            ladderEmptyStreak = 0;
            ladderBlackoutUntil = 0;
            prefetchEntries(extras, signal);
            return await parseEntryPlayInfo(vid, currentEntry, requestedQuality, allowLowerQuality, deadline, signal, options.allowBytevc2 === true, allowHevc, allowHevcTranscode, getPlaybackDevice.currentProfile?.() || DEFAULT_PROFILE);
        } catch (error) {
            if (error.code !== 'EMPTY_RESPONSE' && error.code !== 'MISSING_MODEL') throw error;
            ladderError = error;
        }
    }
    if (!ladderBlocked) {
        ladderEmptyStreak += 1;
        if (ladderEmptyStreak >= LADDER_EMPTY_LIMIT && Date.now() >= ladderBlackoutUntil) {
            ladderBlackoutUntil = Date.now() + LADDER_BLACKOUT_MS;
            logger.warn('PlaySource', `自研取址阶梯连续 ${ladderEmptyStreak} 次全空，${LADDER_BLACKOUT_MS / 60000} 分钟内跳过自研阶梯直接走 openhongguo SDK（任务 120）`);
        }
    }
    // SDK 结果缓存命中（预取写入）：零请求返回（refresh=true 强制重新取址不命中）
    if (!options.refresh) {
        const cachedSdk = cachedSdkResult(vid, options);
        if (cachedSdk) {
            logger.info('PlaySource', `SDK 取址缓存命中（无感切集）: vid=${vid}`);
            return cachedSdk;
        }
    }
    logger.warn('PlaySource', '自研取址阶梯耗尽，尝试 openhongguo SDK 兜底...');
    const fallback = await resolveViaOpenhongguo(vid, { signal, timeoutMs: Math.max(3000, deadline - Date.now()) });
    if (!fallback) throw ladderError || Object.assign(new Error('App 接口返回空响应，可能是签名或设备鉴权问题'), { code: 'EMPTY_RESPONSE' });
    rememberSdkResult(vid, fallback, options);
    sdkPrefetch(extras, options, signal);
    return fallback;
}

module.exports = {
    fetchAppPlayUrl,
    // 清缓存同时清 SDK 取址结果缓存（任务 120：refresh/清理入口保持语义一致）
    clearEntryCache: () => { clearEntryCache(); sdkPlayInfoCache.clear(); },
    // 解除自研阶梯黑名单并清零计数（任务 124）：手动「重置设备」换新身份后立即
    // 恢复自研阶梯重试，不等 24h 窗口自然过期
    resetLadderBlackout: () => { ladderEmptyStreak = 0; ladderBlackoutUntil = 0; },
    isHevcCodec,
};
