// SPDX-License-Identifier: GPL-3.0-only
/**
 * 官网页面嗅探通道（任务 97 + 体验优化）。
 *
 * 背景：官网搜索/列表数据全部由页面 JS 在浏览器内经 XHR 获取（页面为 CSR 空壳，
 * 无 SSR 数据）；这些 XHR 端点对 node 直连返回 HTTP 444（TLS 指纹拦截，2026-12），
 * 但真实 Chromium 内访问正常。本模块用隐藏 Electron 窗口加载官网页面，经 CDP
 * 调试协议（webContents.debugger）捕获页面自身 XHR 的 JSON 响应——请求与用户
 * 浏览器完全同源，反爬无法区分，是 App 签名协议之外的独立兜底通道。
 *
 * 体验设计：
 * - 双窗口池：search / list 各一窗并行，消除搜索与列表互相排队（同季翻页受益）
 * - 启动预热：electron app ready 后后台预建两窗（含风控 Cookie 持久分区），
 *   首次嗅探免去 ~1s 窗口创建
 * - 请求串行队列 + 空闲销毁（15 分钟）；electron 不可用（纯 node 测试场景）时
 *   sniffAvailable() 为 false，调用方跳过本通道
 */
const logger = require('../services/logger');

const SITE_ORIGIN = 'https://hongguoduanju.com';
const PAGE_TIMEOUT_MS = 15000;
const IDLE_DESTROY_MS = 15 * 60 * 1000;
/** 双窗口池槽位：搜索（XHR 捕获）与列表（DOM 抽取）并行不互斥 */
const SLOT_KINDS = ['search', 'list'];

/** 槽位表：kind -> { win, queue, busy, idleTimer } */
const slots = new Map();

function getSlot(kind) {
  let slot = slots.get(kind);
  if (!slot) {
    slot = { win: null, queue: [], busy: false, idleTimer: null };
    slots.set(kind, slot);
  }
  return slot;
}

/**
 * 嗅探通道是否可用（electron 主进程内为 true，纯 node 测试场景为 false）。
 * @returns {boolean}
 */
function sniffAvailable() {
  try {
    const { BrowserWindow } = require('electron');
    return typeof BrowserWindow === 'function';
  } catch (_) {
    return false;
  }
}

function getSession() {
  const { session } = require('electron');
  // 持久分区：风控 Cookie（页面 JS 写入）跨窗口复用，提升通道可信度
  return session.fromPartition('persist:hg-web-sniff');
}

function scheduleIdleDestroy(kind) {
  const slot = slots.get(kind);
  if (!slot) return;
  if (slot.idleTimer) clearTimeout(slot.idleTimer);
  slot.idleTimer = setTimeout(() => destroyWindow(kind), IDLE_DESTROY_MS);
  slot.idleTimer.unref?.();
}

/**
 * 销毁指定（或全部）槽位的窗口本体；保留槽位/队列/busy 状态——
 * 超时可能发生在任务执行中，drain 的 finally 仍需访问 busy，排队请求继续消费新窗口。
 * @param {string} [kind] - 槽位（缺省全部）
 */
function destroyWindow(kind) {
  const kinds = kind ? [kind] : SLOT_KINDS;
  for (const k of kinds) {
    const slot = slots.get(k);
    if (!slot) continue;
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    if (slot.win && !slot.win.isDestroyed()) slot.win.destroy();
    slot.win = null;
  }
}

async function getWindow(kind) {
  const { BrowserWindow } = require('electron');
  const slot = getSlot(kind);
  if (slot.win && !slot.win.isDestroyed()) return slot.win;
  const win = new BrowserWindow({
    show: false,
    width: 1100,
    height: 900,
    webPreferences: {
      session: getSession(),
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  slot.win = win;
  // 先加载 about:blank 建立 CDP target：调试器 Network.enable 在空白 target 上
  // 会挂起（实测），必须在已有文档的 webContents 上执行，之后导航不会丢事件；
  // 前一个窗口刚销毁时 about:blank 偶发 ERR_FAILED，重试一次
  for (let i = 0; i < 2; i++) {
    try {
      await win.webContents.loadURL('about:blank');
      break;
    } catch (e) {
      if (i === 1) logger.warn('HongguoWebSniff', `[${kind}] about:blank 预加载失败（继续挂载调试器）: ${e.message}`);
    }
  }
  return win;
}

/**
 * 启动预热：预建双窗口（app ready 后调用；幂等，已有窗口则跳过）。
 * 搜索窗口额外导航官网搜索首页：提前建立 bdms 签名环境（页面内直调层依赖），
 * 首次搜索即享 ~150ms 直调而无需懒建立（实测懒建立会让首搜错失竞速窗口）。
 * @returns {Promise<void>}
 */
function prewarm() {
  if (!sniffAvailable()) return;
  const { app } = require('electron');
  const whenReady = app.isReady() ? Promise.resolve() : app.whenReady();
  whenReady.then(() => {
    for (const kind of SLOT_KINDS) {
      const slot = getSlot(kind);
      if (slot.win && !slot.win.isDestroyed()) continue;
      getWindow(kind).then((win) => {
        if (kind === 'search') {
          // 建立签名环境（bdms SDK 加载 + 风控 Cookie）；失败不影响后续按需懒建立
          win.webContents.loadURL(`${SITE_ORIGIN}/search/%E9%87%8D%E7%94%9F?page=1`).catch(() => {});
        }
      }).catch((e) => logger.warn('HongguoWebSniff', `[${kind}] 预热失败: ${e.message}`));
    }
  }).catch(() => {});
}

function enqueue(task, kind) {
  const slot = getSlot(kind);
  return new Promise((resolve, reject) => {
    slot.queue.push({ task, resolve, reject });
    if (!slot.busy) drain(kind);
  });
}

// ── search 通道熔断（任务 104）──
// 官网风控会拉黑嗅探窗口身份（同持久 Cookie+指纹高频请求后，搜索 XHR 一律 403），
// 被拉黑后每次嗅探只能空耗超时。连续失败达阈值即熔断冷却：冷却期内嗅探入口直接
// 失败（调用方 dramaService 立即降级 App 通道），并销毁窗口（下次用时重建重试）。
const SNIFF_BREAKER_THRESHOLD = 2;
const SNIFF_BREAKER_COOLDOWN_MS = 5 * 60 * 1000;
const searchBreaker = { failures: 0, until: 0 };

/**
 * search 槽位嗅探入口统一走熔断：成功清零失败计数；失败累计，达阈值进入冷却并销毁窗口。
 * @param {() => Promise<any>} run - 实际嗅探任务（含 enqueue）
 * @returns {Promise<any>}
 */
function runWithBreaker(run) {
  if (Date.now() < searchBreaker.until) {
    return Promise.reject(Object.assign(
      new Error(`嗅探通道熔断冷却中（至 ${new Date(searchBreaker.until).toLocaleTimeString()}）`),
      { code: 'SNIFF_BREAKER' },
    ));
  }
  return run().then(
    (value) => { searchBreaker.failures = 0; return value; },
    (e) => {
      searchBreaker.failures += 1;
      if (searchBreaker.failures >= SNIFF_BREAKER_THRESHOLD) {
        searchBreaker.until = Date.now() + SNIFF_BREAKER_COOLDOWN_MS;
        searchBreaker.failures = 0;
        destroyWindow('search');
        logger.warn('HongguoWebSniff', `[search] 连续 ${SNIFF_BREAKER_THRESHOLD} 次嗅探失败，熔断冷却 ${Math.round(SNIFF_BREAKER_COOLDOWN_MS / 1000)}s（窗口已销毁，冷却结束自动重建）`);
      }
      throw e;
    },
  );
}

async function drain(kind) {
  const slot = getSlot(kind);
  if (slot.busy || !slot.queue.length) return;
  slot.busy = true;
  const item = slot.queue.shift();
  try {
    item.resolve(await item.task());
  } catch (e) {
    item.reject(e);
  } finally {
    // 任务内可能销毁窗口（超时自愈留待后续），槽位对象保留（仅 win 置空），此处安全
    slot.busy = false;
    scheduleIdleDestroy(kind);
    if (slot.queue.length) drain(kind);
  }
}

/**
 * 捕获等待器：注册 CDP 监听并返回 { promise, start, stop, seen }。
 * 页面加载前必须先挂载，避免漏掉首屏 XHR。
 * @param {Electron.BrowserWindow} win - 嗅探窗口
 * @param {{urlMatch: (url: string) => boolean, bodyMatch?: (body: string) => boolean, timeout: number, collectAll?: boolean}} options
 *   collectAll=true 时持续收集匹配响应直到超时（解析为 {collected}），false 时首个匹配即完成
 */
function createCapture(win, { urlMatch, bodyMatch, timeout, collectAll = false }) {
  const dbg = win.webContents.debugger;
  let settled = false;
  let pending = new Map(); // requestId -> url
  const collected = []; // {url, body}
  /** 已见匹配响应诊断（任务 104）：{url, status}——超时时区分"XHR 被风控拒绝"vs"页面未发请求" */
  const seen = [];
  let timer = null;
  const onMessage = async (_event, method, params) => {
    if (settled) return;
    try {
      if (method === 'Network.responseReceived') {
        const type = params.type;
        const url = String(params.response?.url || '');
        if ((type === 'XHR' || type === 'Fetch') && urlMatch(url)) {
          const status = Number(params.response?.status) || 0;
          seen.push({ url, status });
          // 任务 104：4xx = 官网风控拒绝嗅探窗口身份（与直连 444 同类）——立即失败，
          // 不空等超时（5xx 属官网接口间歇故障，交由既有重试/超时逻辑处理）
          if (status >= 400 && status < 500) {
            if (settled) return;
            settled = true;
            cleanup();
            reject(Object.assign(
              new Error(`官网接口拒绝嗅探请求（HTTP ${status}），窗口身份疑似被风控拉黑`),
              { code: 'SNIFF_HTTP_BLOCKED', httpStatus: status },
            ));
            return;
          }
          pending.set(params.requestId, url);
        }
      } else if (method === 'Network.loadingFinished' && pending.has(params.requestId)) {
        const url = pending.get(params.requestId);
        pending.delete(params.requestId);
        const { body, base64Encoded } = await dbg.sendCommand('Network.getResponseBody', { requestId: params.requestId });
        const text = base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
        if (bodyMatch && !bodyMatch(text)) return;
        if (settled) return;
        if (collectAll) {
          collected.push({ url, body: text });
          return;
        }
        settled = true;
        cleanup();
        resolve({ url, body: text });
      }
    } catch (_) { /* 单个响应读取失败不致命，继续等下一个 */ }
  };
  const onDetached = (_event, reason) => {
    if (settled) return;
    settled = true;
    cleanup();
    reject(new Error(`调试器被分离（${reason || 'unknown'}）`));
  };
  let resolve;
  let reject;
  const cleanup = () => {
    if (timer) clearTimeout(timer);
    try { dbg.removeListener('message', onMessage); dbg.removeListener('detached', onDetached); } catch (_) {}
    pending = new Map();
  };
  const promise = new Promise((_resolve, _reject) => {
    resolve = _resolve;
    reject = _reject;
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      if (collectAll && collected.length) {
        // 收集模式超时：返回已捕获集
        resolve({ collected });
      } else {
        reject(Object.assign(new Error('页面嗅探超时'), { code: 'SNIFF_TIMEOUT' }));
      }
    }, timeout);
    timer.unref?.();
  });
  return {
    promise,
    seen,
    async start() {
      if (!dbg.isAttached()) await dbg.attach();
      try { await dbg.sendCommand('Network.enable', { maxResourceBufferSize: 20 * 1024 * 1024 }); } catch (_) { /* 重复 enable 幂等失败可忽略 */ }
      dbg.on('message', onMessage);
      dbg.on('detached', onDetached);
    },
    stop: cleanup,
  };
}

async function sniffOnce(kind, pageUrl, urlMatch, bodyMatch, timeout) {
  const win = await getWindow(kind);
  const capture = createCapture(win, { urlMatch, bodyMatch, timeout });
  const started = Date.now();
  await capture.start();
  let pageLoaded = false;
  try {
    const loaded = win.webContents.loadURL(pageUrl).then(() => { pageLoaded = true; });
    // loadURL 失败立即失败；成功仅消除 dangling rejection，等待权仍在捕获器
    // （CSR 页面 loadURL 返回时 XHR 往往未完成，数据以捕获器为准）
    const loadFailed = loaded.then(() => new Promise(() => {}), (e) => { throw e; });
    return await Promise.race([capture.promise, loadFailed]);
  } catch (e) {
    if (e?.code === 'SNIFF_TIMEOUT') {
      // 不销毁窗口：卡住的只是当次捕获监听（stop 已清理），窗口可继续复用——
      // 实测销毁重建会在新窗口 about:blank 上报 ERR_FAILED；下次导航自带中断恢复
      // 任务 104：附已捕获响应摘要，区分"XHR 被风控拒绝（有响应但 body 不匹配）"vs"页面未发请求"
      const last = capture.seen[capture.seen.length - 1];
      const hint = capture.seen.length
        ? `已捕获 ${capture.seen.length} 条匹配 XHR（末次 HTTP ${last.status}）但均不含目标数据`
        : '未捕获到任何目标 XHR（页面未发请求）';
      e.message = `页面嗅探超时（页面加载${pageLoaded ? '已完成' : '未完成'}，耗时 ${Date.now() - started}ms；${hint}）`;
    }
    logger.warn('HongguoWebSniff', `[${kind}] 嗅探失败 url=${pageUrl.slice(0, 80)}: ${e.message}`);
    throw e;
  } finally {
    capture.stop();
  }
}

/**
 * 加载官网页面并捕获首个匹配的 XHR JSON 响应（search 槽位串行队列）。
 * @param {string} pageUrl - 官网页面完整地址
 * @param {(url: string) => boolean} urlMatch - XHR URL 匹配器
 * @param {(body: string) => boolean} [bodyMatch] - 响应体校验（结构嗅探，可选）
 * @param {number} [timeout] - 超时毫秒（默认 15s）
 * @returns {Promise<{url: string, body: string}>} 首个匹配响应
 */
function sniffPage(pageUrl, urlMatch, bodyMatch, timeout = PAGE_TIMEOUT_MS) {
  return runWithBreaker(() => enqueue(() => sniffOnce('search', pageUrl, urlMatch, bodyMatch, timeout), 'search'));
}

/**
 * 收集模式：加载页面并在时限内收集所有匹配的 XHR JSON 响应（端点发现/结构嗅探用）。
 * @param {string} pageUrl - 页面地址
 * @param {(url: string) => boolean} urlMatch - XHR URL 匹配器
 * @param {{collectMs?: number, bodyMatch?: (body: string) => boolean}} [options]
 * @returns {Promise<{collected: Array<{url: string, body: string}>}>} 捕获集（至少 1 条，否则超时抛错）
 */
function sniffCollect(pageUrl, urlMatch, { collectMs = 9000, bodyMatch } = {}) {
  return runWithBreaker(() => enqueue(() => sniffCollectOnce(pageUrl, urlMatch, bodyMatch, collectMs), 'search'));
}

async function sniffCollectOnce(pageUrl, urlMatch, bodyMatch, collectMs) {
  const win = await getWindow('search');
  const capture = createCapture(win, { urlMatch, bodyMatch, timeout: collectMs, collectAll: true });
  await capture.start();
  try {
    win.webContents.loadURL(pageUrl).catch(() => {});
    const { collected } = await capture.promise;
    return { collected };
  } finally {
    capture.stop();
  }
}

// 分类/榜单页卡片抽取（页面内执行）：官网卡片类名带构建 hash（pc-card-DQXf3W），
// 不能按类名精确匹配，统一用 a[href*=series_id] + class 片段匹配；
// 标题兜底 img.alt，封面取 picture 内真实图（排除 empty 占位图）。
// MutationObserver 等待卡片出现（出现即返回，替代 800ms 轮询，省 0-0.8s）
const LIST_EXTRACT_FN = `(deadline) => new Promise((resolve) => {
  const grab = () => [...document.querySelectorAll('a[href*="series_id="]')].map((a) => {
    const href = a.getAttribute('href') || '';
    const id = (href.match(/series_id=(\\d+)/) || [])[1] || '';
    const img = a.querySelector('picture img') || a.querySelector('img:not([class*="empty"])');
    const titleEl = a.querySelector('[class*="title"]');
    const episodeEl = a.querySelector('[class*="episode"]');
    const tags = [...a.querySelectorAll('[class*="tag-text"]')].map((t) => (t.textContent || '').trim());
    return {
      series_id: id,
      title: ((titleEl && titleEl.textContent) || (img && img.alt) || '').trim(),
      cover: ((img && (img.getAttribute('src') || img.getAttribute('srcset'))) || '').split(' ')[0],
      episode_text: ((episodeEl && episodeEl.textContent) || '').trim(),
      tags,
    };
  }).filter((x) => /^\\d+$/.test(x.series_id) && x.title);
  const first = grab();
  if (first.length) return resolve(JSON.stringify(first));
  const obs = new MutationObserver(() => {
    const found = grab();
    if (found.length) { obs.disconnect(); resolve(JSON.stringify(found)); }
  });
  obs.observe(document.body, { childList: true, subtree: true });
  setTimeout(() => { obs.disconnect(); resolve(JSON.stringify(grab())); }, Math.max(0, deadline - Date.now()));
})`;

/**
 * 嗅探官网分类/榜单列表（页面渲染后的卡片 DOM，list 槽位）。
 * 官网分类页数据经受保护通道拉取且不落 XHR 明文，唯一稳定入口是渲染后的
 * DOM 卡片（a[href*=series_id]）：series_id/标题/封面（byteimg 免签名模板）/
 * 集数文案/标签。MutationObserver 等待至卡片出现或超时。
 * @param {string} listPath - 页面路径（/category/<key> 或 /rank/<key>）
 * @param {{timeout?: number}} [options]
 * @returns {Promise<{url: string, cards: Array<{series_id: string, title: string, cover: string, episode_text: string, tags: string[]}>}>}
 * @throws {Error} 超时/导航失败时抛出（调用方降级 App 目录）
 */
function sniffListDom(listPath, { timeout = 20000 } = {}) {
  const path = String(listPath || '').replace(/^https?:\/\/[^/]+/, '');
  return enqueue(async () => {
    const win = await getWindow('list');
    const { webContents } = win;
    const pageUrl = `${SITE_ORIGIN}${path}`;
    const deadline = Date.now() + timeout;
    await webContents.loadURL(pageUrl);
    const json = await webContents.executeJavaScript(
      `(${LIST_EXTRACT_FN})(${deadline})`, true,
    );
    const cards = JSON.parse(json || '[]');
    if (!cards.length) throw Object.assign(new Error('页面卡片未渲染'), { code: 'SNIFF_TIMEOUT' });
    return { url: pageUrl, cards };
  }, 'list');
}

/**
 * 嗅探官网搜索结果（页面 /search/<kw>?page=N，捕获 /api/search/result 响应）。
 * 响应体与直连 API 完全同构，复用 parseSearchResponse 解析。
 * @param {string} keyword - 搜索关键词
 * @param {number} [page] - 页码
 * @param {number} [timeout] - 超时毫秒
 * @returns {Promise<{url: string, body: string}>} 原始响应
 */
function sniffSearch(keyword, page = 1, timeout) {
  const kw = encodeURIComponent(String(keyword ?? '').trim());
  const pageUrl = `${SITE_ORIGIN}/search/${kw}?page=${page}`;
  return sniffPage(
    pageUrl,
    (url) => url.includes('/api/search/result'),
    (body) => body.includes('searchList'),
    timeout,
  );
}

/**
 * 页面内 fetch 直调官网接口（任务 99：签名环境复用，接口优先最优形态）。
 * 官网 bdms SDK 劫持 window.fetch 自动附加 msToken/a_bogus——窗口已加载官网任意页面
 * 后，在页面上下文直接 fetch /api/* 即可拿到已签名响应（实测 ~150ms，整页导航的 1/20）。
 * 环境未建立（窗口空白/非官网域）时先导航搜索页首页建立一次。
 * @param {string} apiPath - 接口路径（含 query，如 /api/search/result?aid=8662&query=...&page=1）
 * @param {{timeout?: number}} [options] - 超时毫秒（默认 10s，页面侧 race）
 * @returns {Promise<{url: string, body: string}>} 响应（url 为最终签名 URL）
 * @throws {Error} 页面 fetch 失败/超时/非 JSON 时抛出（调用方降级整页嗅探/App）
 */
function sniffApi(apiPath, { timeout = 10000 } = {}) {
  return runWithBreaker(() => enqueue(async () => {
    const win = await getWindow('search');
    const { webContents } = win;
    const url = webContents.getURL();
    // 签名环境 = bdms SDK 已加载：官网任意页面均可（懒建立，一次导航长期复用）；
    // 等待以轮询 window.bdms 为准（SDK 加载完成后即可直调，替代固定睡眠）
    if (!/hongguoduanju\.com/.test(url)) {
      await webContents.loadURL(`${SITE_ORIGIN}/search/%E9%87%8D%E7%94%9F?page=1`);
    }
    const hasBdms = await webContents.executeJavaScript(`Promise.race([
      new Promise((resolve) => {
        const check = () => { if (window.bdms) resolve(true); else setTimeout(check, 300); };
        check();
      }),
      new Promise((resolve) => setTimeout(() => resolve(Boolean(window.bdms)), ${Math.max(0, timeout - 2000)})),
    ])`, true);
    if (!hasBdms) {
      throw Object.assign(new Error('bdms 签名环境未就绪'), { code: 'SNIFF_API_FAIL' });
    }
    const started = Date.now();
    const json = await webContents.executeJavaScript(`Promise.race([
      fetch(${JSON.stringify(apiPath)}).then((r) => r.text().then((body) => JSON.stringify({ status: r.status, url: r.url, body }))),
      new Promise((_r, rej) => setTimeout(() => rej(new Error('页面内 fetch 超时')), ${timeout})),
    ])`, true).then((s) => JSON.parse(s));
    const { status, url: finalUrl, body } = json;
    if (status !== 200 || body == null) {
      throw Object.assign(new Error(`页面内接口直调失败 HTTP ${status}（耗时 ${Date.now() - started}ms）`), { code: 'SNIFF_API_FAIL' });
    }
    logger.info('HongguoWebSniff', `[search] 页面内直调成功 path=${apiPath.split('?')[0]} bytes=${body.length} 耗时=${Date.now() - started}ms`);
    return { url: finalUrl, body };
  }, 'search'));
}

/**
 * 嗅探官网详情页 SSR router 数据（list 槽位，任务 102）。
 * 详情页与搜索/分类页不同：分集 vid_list 与剧名/封面等元数据由服务端渲染直出
 * （window._ROUTER_DATA 内嵌 JSON），无独立 XHR——官网直连被 TLS 指纹拦截（444）时，
 * 嗅探窗口（真实 Chromium TLS）导航详情页后页面上下文直读即可一次拿全 vid + 元数据，
 * 免去目录接口（只有 vid，元数据还需再走一次官网直连）的二次缺口。
 * @param {string|number} seriesId - 剧集编号
 * @param {{timeout?: number}} [options] - 预留（当前导航本身受 electron 默认超时约束）
 * @returns {Promise<object>} window._ROUTER_DATA 原始结构（loaderData.detail_page 等）
 * @throws {Error} 导航失败/页面无 router 数据时抛出（调用方回退目录接口）
 */
function sniffDetailRouter(seriesId) {
  const sid = String(seriesId ?? '').trim();
  if (!/^\d{1,30}$/.test(sid)) throw new Error('剧集编号无效');
  return enqueue(async () => {
    const win = await getWindow('list');
    const { webContents } = win;
    const pageUrl = `${SITE_ORIGIN}/detail?series_id=${encodeURIComponent(sid)}`;
    const started = Date.now();
    await webContents.loadURL(pageUrl);
    const json = await webContents.executeJavaScript(
      `(window._ROUTER_DATA ? JSON.stringify(window._ROUTER_DATA) : '')`, true,
    );
    if (!json) {
      throw Object.assign(new Error('详情页未内嵌 router 数据'), { code: 'SNIFF_DETAIL_FAIL' });
    }
    logger.info('HongguoWebSniff', `[list] 详情页嗅探成功 sid=${sid} bytes=${json.length} 耗时=${Date.now() - started}ms`);
    return JSON.parse(json);
  }, 'list');
}

// electron app ready 后自动预热双窗口（纯 node 场景 require('electron') 抛错，静默跳过）；
// 延迟 2s：避免与主进程启动首屏加载争抢 IO（实测立即预热会导致首搜嗅探页面 XHR 不触发）
try {
  const { app } = require('electron');
  if (app?.isReady()) setTimeout(() => prewarm(), 2000);
  else app?.whenReady?.().then(() => setTimeout(() => prewarm(), 2000)).catch(() => {});
} catch (_) { /* 非 electron 环境 */ }

module.exports = { sniffAvailable, sniffPage, sniffCollect, sniffSearch, sniffListDom, sniffApi, sniffDetailRouter, prewarm, destroyWindow, SITE_ORIGIN };
