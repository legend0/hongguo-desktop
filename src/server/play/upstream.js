// SPDX-License-Identifier: GPL-3.0-only
// 上游取址编排：多端点阶梯 / 设备偏好路由 / 在途去重 / 缓存 / 三轮设备恢复阶梯。
// 迁移自 app-source.js（entryCache/preferredRoute/inFlight/buildPlaybackSteps/
// runPlaybackSteps/resolveUpstreamEntry）。2026-12-18 起主通道切换为播放器签名
// video_tab GET（参考 zfdang PR#143；v5 POST video_model/v1 已被网关全量空响应淘汰）。
const crypto = require('node:crypto');
const logger = require('../services/logger');
const { getPlaybackDevice, DEFAULT_VERIFIED_DEVICE } = require('../native/playback-device');
const loginState = require('../native/login-state');
const { deviceKey } = require('../native/device-session');
const { videoTabRequest, shortplayRequest, SHORTPLAY_APIS, VIDEO_TAB_APIS } = require('./requests');

const entryCache = new Map();
// 设备偏好路由（该设备上次成功的通道类型+端点，下次直接首选）与取址并发去重
const preferredRouteByDevice = new Map();
const inFlightEntryRequests = new Map();
const SHORTPLAY_PREF_TTL_MS = 300000;
/** 新注册设备跨集群同步窗口：注册后 15s 内全空响应视为"同步未完成"，等待 1.5s 重试一轮 */
const FRESH_DEVICE_SYNC_WINDOW_MS = 15000;
const FRESH_DEVICE_RETRY_DELAY_MS = 1500;

/**
 * 清空取址缓存与在途请求。
 * @param {string} [vid] - 分集编号；省略时全量清空（同时重置设备偏好路由）
 * @returns {void}
 */
function clearEntryCache(vid) {
    if (vid) {
        const key = String(vid);
        entryCache.delete(key);
        inFlightEntryRequests.delete(key);
    } else {
        entryCache.clear();
        preferredRouteByDevice.clear();
        inFlightEntryRequests.clear();
    }
}

function sleepWithSignal(ms, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
        const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

function getPreferredRoute(devKey) {
    if (!devKey) return null;
    const pref = preferredRouteByDevice.get(devKey);
    if (!pref) return null;
    if (pref.expires && pref.expires <= Date.now()) {
        preferredRouteByDevice.delete(devKey);
        return null;
    }
    return pref;
}

function setPreferredRoute(devKey, kind, apiBase) {
    if (!devKey || !apiBase) return;
    preferredRouteByDevice.delete(devKey);
    preferredRouteByDevice.set(devKey, kind === 'shortplay'
        ? { kind, apiBase, expires: Date.now() + SHORTPLAY_PREF_TTL_MS }
        : { kind, apiBase });
    while (preferredRouteByDevice.size > 32) {
        preferredRouteByDevice.delete(preferredRouteByDevice.keys().next().value);
    }
}

/**
 * 构建设备的播放通道尝试序列（任务 63 风暴治理：每台设备最多 2 个通道）。
 * 主通道为播放器签名 video_tab GET（zfdang PR#143，v5 POST 已被上游空响应淘汰）；
 * 偏好路由（该设备上次成功的通道）置顶，再补一个异构备通道（番茄短剧）；
 * 不再按全阶梯扫端点——空响应根因是设备/身份被风控标记，
 * 在同一设备上换端点只会烧请求配额（对齐 openhongguo：空响应即弃用设备）。
 * @param {string} devKey - 设备键（device_id）
 * @returns {{kind: 'tab'|'shortplay', apiBase: string}[]} 有序尝试步骤（长度 ≤ 2）
 */
function buildPlaybackSteps(devKey) {
    const pref = getPreferredRoute(devKey);
    const shortPrimary = pref?.kind === 'shortplay' && SHORTPLAY_APIS.includes(pref.apiBase) ? pref.apiBase : SHORTPLAY_APIS[0];
    if (pref?.kind === 'shortplay') {
        return [{ kind: 'shortplay', apiBase: pref.apiBase }, { kind: 'tab', apiBase: VIDEO_TAB_APIS[0] }];
    }
    return [{ kind: 'tab', apiBase: VIDEO_TAB_APIS[0] }, { kind: 'shortplay', apiBase: shortPrimary }];
}

/** 响应批量写入取址缓存（3 分钟 TTL，容量 64，与 demo cacheResponseEntries 一致） */
function cacheResponseEntries(response) {
    // data["1004"] 嵌套结构兼容（参考 hongguoTV MobilePlayback.kt entries 取值，
    // `data["1004"] || data` 两种形态都支持）
    const data = response?.data?.['1004'] || response?.data;
    if (data && typeof data === 'object') {
        const now = Date.now();
        for (const [id, entry] of Object.entries(data)) {
            if (entry && (entry.video_model || entry.fallback_api)) {
                entryCache.set(id, { entry, expires: now + 180000 });
            }
        }
        while (entryCache.size > 64) {
            entryCache.delete(entryCache.keys().next().value);
        }
    }
}

/**
 * 统一降级循环（demo 重构 + 任务 63 风暴治理收敛）：
 * - 播放通道业务拒绝（BUSINESS_REJECTED）直接上抛终止阶梯；
 * - 业务码 10001/10002/110001（设备身份被上游拒绝，参考 14771e0 DeviceRejectedException）
 *   抛 DEVICE_REJECTED 交由上层标记失败并走阶梯下一轮换设备；
 * - 上游显式限流（RATE_LIMITED，参考 478f006 Retry-After 判定）直接上抛终止本轮，
 *   不换端点、不换设备、不烧注册配额；
 * - 空响应/未含当前集模型立即终止本设备全部通道（设备身份已被风控标记，换端点无效，
 *   返回 allEmpty=true 交由上层换设备，对齐 openhongguo 空响应即弃用设备）；
 * - 网络类错误（非空响应）换端点重试（video_tab 三域名阶梯）；
 * 步骤序列由 buildPlaybackSteps 提供（≤2 步），单设备请求量上限 2。
 * @param {{kind: string, apiBase: string}[]} steps - 通道尝试序列
 * @param {string} vid - 分集编号
 * @param {Object} device - 设备身份
 * @param {Function} execRequestJson - 传输层执行器（requestJson 包装，附诊断字段）
 * @param {number} deadline - 取址截止时间戳（毫秒）
 * @param {AbortSignal} signal - 中止信号
 * @returns {Promise<{response: Object|null, lastError: Error|null, allEmpty: boolean}>} 取址结果
 */
async function runPlaybackSteps(steps, vid, device, execRequestJson, deadline, signal) {
    const devKey = deviceKey(device);
    let lastError = null;
    let allEmpty = true;
    let loggedShortplay = false;

    for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        signal.throwIfAborted();
        if (deadline - Date.now() <= 0) break;

        try {
            if (step.kind === 'tab') {
                // 播放器签名 video_tab GET 主通道（zfdang PR#143）：
                // 响应 video_model_data（顶层或 data 包装）→ 统一为 { data: { [vid]: { video_model } } }
                const signed = videoTabRequest(vid, device, step.apiBase);
                const resp = await execRequestJson(signed.url, { method: 'GET', headers: signed.headers }, deadline, signal);
                if (Number(resp?.Code || resp?.code || 0) !== 0) {
                    throw Object.assign(new Error('App 接口暂未提供本集播放信息'), { code: 'BUSINESS_REJECTED' });
                }
                const data = resp?.data?.video_model_data || resp?.video_model_data || resp?.data?.['1004'] || resp?.data;
                const model = data?.[vid]?.video_model;
                if (!model) {
                    throw Object.assign(new Error('video_tab 未返回当前集模型'), { code: 'EMPTY_RESPONSE' });
                }
                const normalized = { code: 0, data: { [vid]: { video_model: model } } };
                cacheResponseEntries(normalized);
                setPreferredRoute(devKey, 'tab', step.apiBase);
                return { response: normalized, allEmpty: false };
            }

            const shortSigned = shortplayRequest(vid, device, step.apiBase);
            const shortResp = await execRequestJson(shortSigned.url, { method: 'POST', headers: shortSigned.headers, data: shortSigned.body }, deadline, signal);
            const entry = shortResp?.data?.[vid] || (shortResp?.data?.video_model ? shortResp.data : null);
            if (entry) {
                const resp = { code: 0, data: { [vid]: entry } };
                cacheResponseEntries(resp);
                setPreferredRoute(devKey, 'shortplay', step.apiBase);
                return { response: resp, allEmpty: false };
            }
            allEmpty = false;
        } catch (err) {
            signal.throwIfAborted();
            if (err.code === 'BUSINESS_REJECTED' || err.code === 'DEVICE_REJECTED') throw err;
            // 上游显式限流（Retry-After）：直接终止本轮，不换端点不换设备（参考 478f006）
            if (err.code === 'RATE_LIMITED') throw err;
            lastError = err;
            if (err.code !== 'EMPTY_RESPONSE') {
                allEmpty = false;
                // 网络类错误：video_tab 换域名重试一次（阶梯下一格的 tab 步骤）
            }
            const nextStep = steps.slice(i + 1).find(candidate => candidate.kind === 'tab');
            if (nextStep && err.code !== 'EMPTY_RESPONSE' && step.kind === 'tab') {
                logger.warn('AppSource', `video_tab 网络异常（${err.code}），换域名重试...`);
                steps.splice(i + 1, 0, { kind: 'tab', apiBase: VIDEO_TAB_APIS[(VIDEO_TAB_APIS.indexOf(step.apiBase) + 1) % VIDEO_TAB_APIS.length] });
                continue;
            }
            if (steps.slice(i + 1).some(candidate => candidate.kind === 'shortplay') && !loggedShortplay) {
                loggedShortplay = true;
                logger.warn('AppSource', '红果接口受阻，降级至番茄小说短剧备用通道...');
            }
            // 任务 63：空响应 → 设备已被标记，立即终止本设备剩余端点（不再烧请求）
            if (err.code === 'EMPTY_RESPONSE') return { response: null, lastError, allEmpty: true };
        }
    }
    return { response: null, lastError, allEmpty };
}

/** 等待在途取址任务完成（跟随调用方 signal 中止；最后一个等待者被中止时取消任务本身） */
function waitForInFlightEntry(job, signal) {
    if (!signal) return job.promise;
    if (signal.aborted) return Promise.reject(signal.reason);
    const waiter = Symbol();
    job.waiters.add(waiter);
    return new Promise((resolve, reject) => {
        const cleanup = () => {
            signal.removeEventListener('abort', onAbort);
            job.waiters.delete(waiter);
        };
        const onAbort = () => {
            cleanup();
            if (!job.waiters.size) job.controller.abort(signal.reason);
            reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        job.promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    });
}

/** 当前设备是否已成功取到过播放地址（设备健康度）。
 *  空响应多数是服务端对当前设备身份的静默拒绝（内置基准设备为公开共享身份，易被标记）；
 *  降级链终局会注册全新匿名设备重试（实测可恢复）。
 *  设备一旦验证可用，同进程内的空响应仍优先按风控窗口处理——同设备重试收敛，
 *  避免每次失败都消耗注册配额；熔断器与用户手动「重置设备」兜底。 */
let deviceProvenGood = false;

/**
 * 上游取址（含在途去重与本地自研终局恢复阶梯）：
 * 同 vid 的并发取址共享同一次上游请求（调用方中止传播由 waitForInFlightEntry 处理）；
 * 强制刷新（refresh=true）清缓存与在途任务后重建。
 * 任务内部阶梯（本机自研，叠加于多端点阶梯之上）：
 * ① 当前设备通道阶梯（播放器签名 video_tab GET 主通道 + 番茄短剧备通道，zfdang PR#143）
 * → ② 新注册设备同步窗口重试 → ③ 非基准设备切基准重试（任务 53）
 * → ④ 设备池轮换重试（任务 74，参考 zfdang #108：空响应场景切历史可用设备，5 分钟防风暴）
 * → ⑤ 注册全新匿名设备重试（任务 53 实测可恢复）。
 * 业务码 10001/10002/110001（参考 14771e0）视为设备身份被拒，走阶梯下一轮换设备；
 * 上游显式限流（Retry-After，参考 478f006）直接终止本轮，不换设备不烧注册配额。
 * @param {string} vid - 分集编号
 * @param {boolean} refresh - 是否强制刷新（绕过缓存与在途共享）
 * @param {AbortSignal} callerSignal - 调用方中止信号
 * @param {{speculative?: boolean}} [opts] - speculative=true 时为后台预取模式：
 *   只用当前设备打通道阶梯，不触发任何设备恢复/注册阶梯（对齐上游
 *   streamLadderWithCompatibility speculative 语义），空响应直接上抛由调用方静默
 * @returns {Promise<Object>} 上游分集条目（含 video_model）
 * @throws {Error} 三轮设备阶梯耗尽后上抛 lastError 或 MISSING_MODEL
 */
/** 设备池轮换防风暴间隔（任务 74，参考 zfdang #108）：5 分钟内最多自动轮换一次 */
const POOL_ROTATE_GUARD_MS = 5 * 60 * 1000;
/** 上次设备池轮换时间戳 */
let lastPoolRotateAt = 0;

async function resolveUpstreamEntry(vid, refresh, callerSignal, { speculative = false } = {}) {
    if (refresh) {
        entryCache.delete(vid);
        inFlightEntryRequests.delete(vid);
    } else if (inFlightEntryRequests.has(vid)) {
        return await waitForInFlightEntry(inFlightEntryRequests.get(vid), callerSignal);
    }

    const controller = new AbortController();
    const timeoutSignal = AbortSignal.timeout(12000);
    const internalSignal = AbortSignal.any([timeoutSignal, controller.signal]);
    const deadline = Date.now() + 12000;

    const job = { controller, waiters: new Set(), promise: null };
    job.promise = (async () => {
        const playbackId = crypto.randomUUID();
        // 传输层（requestJson）留在 app-source：设备会话注入/Cookie 合并对全接口统一生效
        const { requestJson, runWarmup } = require('../native/app-source');
        const execRequestJson = (url, requestOptions, ...args) => requestJson(url,
            { ...requestOptions, diagnostics: { playback_id: playbackId, vid } }, ...args);
        const device = await getPlaybackDevice(execRequestJson, internalSignal);
        // 新注册的匿名设备异步预热（本机自研；登录态/基准设备/已验证设备无需预热）
        if (!loginState.hasToken() && !deviceProvenGood && !getPlaybackDevice.currentProvenGood?.()
            && device?.device_id !== DEFAULT_VERIFIED_DEVICE.device_id) {
            void runWarmup(device);
        }

        // 单设备的通道尝试（≤2 请求）；新注册设备（15s 内）空响应时按同步窗口
        // 逻辑等待 1.5s 后仅重试主端点一次（任务 63：不再重跑全阶梯）
        const runDeviceSteps = async (dev, { singleStep = false, syncRetry = true } = {}) => {
            const allSteps = buildPlaybackSteps(deviceKey(dev));
            const steps = singleStep ? allSteps.slice(0, 1) : allSteps;
            let result = await runPlaybackSteps(steps, vid, dev, execRequestJson, deadline, internalSignal);
            if (!result.response && result.allEmpty && syncRetry && dev?.created_at
                && (Date.now() - dev.created_at < FRESH_DEVICE_SYNC_WINDOW_MS)
                && (deadline - Date.now() > FRESH_DEVICE_RETRY_DELAY_MS + 1000)) {
                logger.info('AppSource', `新设备刚完成注册可能仍在跨集群同步中，等待 ${FRESH_DEVICE_RETRY_DELAY_MS}ms 后重试主端点...`);
                await sleepWithSignal(FRESH_DEVICE_RETRY_DELAY_MS, internalSignal);
                result = await runPlaybackSteps(allSteps.slice(0, 1), vid, dev, execRequestJson, deadline, internalSignal);
            }
            return result;
        };

        // 空响应诊断字段（本机自研）：bytes/logid/设备后四位/机型，一行日志定位拒绝层
        const diag = (err) => [err.bytes != null ? `bytes=${err.bytes}` : '', err.logid ? `logid=${err.logid}` : '',
            `iid=…${String(device.iid).slice(-4)}`, device.profile?.model ? `model=${device.profile.model}` : ''].filter(Boolean).join(', ');

        let result = null;
        try {
            result = await runDeviceSteps(device, { syncRetry: !speculative });
        } catch (err) {
            if (err.code !== 'DEVICE_REJECTED') throw err;
            // 业务码 10001/10002/110001（参考 14771e0 DeviceRejectedException）：当前设备
            // 身份被上游拒绝 → 标记失败（传输层 recordResponse 已计入 consecutive_failures）
            // 并走阶梯下一轮换设备重试；防循环沿用既有 RESET_COOLDOWN/注册失败冷却与
            // 单轮注册上限，不另设新冷却
            logger.warn('AppSource', `播放接口业务码 ${err.bizCode} 拒绝当前设备身份，切换设备重试... [iid=…${String(device.iid).slice(-4)}]`);
            result = { response: null, allEmpty: true, lastError: err };
        }
        if (!result.response && result.allEmpty && !speculative && typeof getPlaybackDevice.fallbackToDefault === 'function'
            && DEFAULT_VERIFIED_DEVICE && device?.device_id !== DEFAULT_VERIFIED_DEVICE.device_id) {
            // 任务 53：全部通道空响应且当前设备非基准设备 → 切内置基准设备重试（不消耗注册配额）；
            // 任务 63：基准设备只试主端点一次（基准身份大概率同样被标记，不值得多烧请求）
            logger.warn('AppSource', `播放通道空响应，切换至基准设备重试... [${diag(result.lastError || {})}]`);
            result = await runDeviceSteps(getPlaybackDevice.fallbackToDefault(), { singleStep: true, syncRetry: false });
        }
        if (!result.response && result.allEmpty && !speculative) {
            // 设备池轮换（参考 zfdang #108）：空响应场景下，切到"有成功取流历史"的池内
            // 老设备（上游已信任过的身份，cookie/统计随池无损恢复）比注册全新设备可靠
            // 且零注册配额；5 分钟内最多轮换一次防连环失败风暴。切到池设备后单步重试一次。
            // 业务码拒绝 / 限流等非空响应错误不进入此分支，走原有阶梯。
            if (result.lastError?.code === 'EMPTY_RESPONSE'
                && Date.now() - lastPoolRotateAt >= POOL_ROTATE_GUARD_MS) {
                lastPoolRotateAt = Date.now();
                let pooled = null;
                try { pooled = getPlaybackDevice.rotateToPooledDevice?.() || null; } catch { pooled = null; }
                if (pooled) {
                    logger.warn('AppSource', `设备池轮换成功，以历史可用设备重试: device_id=…${String(pooled.device_id).slice(-6)}`);
                    result = await runDeviceSteps(pooled, { singleStep: true, syncRetry: false });
                }
            }
        }
        if (!result.response && result.allEmpty && !speculative) {
            // 任务 53：终局恢复——注册全新匿名设备再试一轮（实测可恢复）。
            // 任务 63：换机上限于 2 台（对齐 openhongguo defaultDeviceResets=2），
            // 当前设备 + 基准设备已构成 2 轮，注册新设备为最后一轮；仍空响应则直接报错，
            // 不再无限轮换烧注册配额与请求量。
            // 任务 74：被换下的设备进入设备池保留（含完整会话），之后可经设备池轮换复用
            let fresh = null;
            try {
                fresh = await getPlaybackDevice.rotateDevice(execRequestJson, internalSignal);
                logger.warn('AppSource', `播放通道空响应，已注册全新匿名设备重试: device_id=…${String(fresh.device_id).slice(-6)}, model=${fresh.profile?.model ?? '-'}`);
            } catch { /* 注册失败（网络/冷却）不阻塞错误上抛 */ }
            if (fresh) result = await runDeviceSteps(fresh);
        }
        if (!result.response) {
            throw result.lastError || Object.assign(new Error('App 接口未返回所选分集，已停止取址'), { code: 'MISSING_MODEL' });
        }
        // 取址成功：当前设备验证可用（此后空响应按 IP 风控窗口处理，不再换设备）；
        // 同时持久化健康度时间戳，下次进程重启复用设备时同样受护栏保护（本机自研）
        deviceProvenGood = true;
        getPlaybackDevice.markDeviceGood?.();
        // data["1004"] 嵌套结构兼容（参考 MobilePlayback.kt entries 取值）
        const dataEntries = result.response.data?.['1004'] || result.response.data;
        const currentEntry = dataEntries?.[vid] || entryCache.get(vid)?.entry;
        if (!currentEntry) throw Object.assign(new Error('App 接口未返回所选分集，已停止取址'), { code: 'MISSING_MODEL' });
        return currentEntry;
    })().finally(() => {
        if (inFlightEntryRequests.get(vid) === job) inFlightEntryRequests.delete(vid);
    });

    inFlightEntryRequests.set(vid, job);
    return await waitForInFlightEntry(job, callerSignal);
}

/**
 * 后台预取分集（speculative 模式）：主集解析成功后对随行 nextVid(s) 逐集补取进 entryCache。
 * 只用当前设备打通道阶梯，不触发设备恢复/注册阶梯，失败静默。
 * @param {string[]} vids - 待预取的分集编号列表
 * @param {AbortSignal} [signal] - 中止信号
 * @returns {void}
 */
function prefetchEntries(vids, signal) {
    for (const raw of Array.isArray(vids) ? vids : []) {
        const key = String(raw || '');
        if (!/^\d{1,30}$/.test(key) || entryCache.has(key) || inFlightEntryRequests.has(key)) continue;
        void resolveUpstreamEntry(key, false, signal, { speculative: true }).catch(() => { /* 预取失败静默 */ });
    }
}

module.exports = { resolveUpstreamEntry, clearEntryCache, buildPlaybackSteps, prefetchEntries, entryCache };
