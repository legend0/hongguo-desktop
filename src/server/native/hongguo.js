const axios = require('axios');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('node:url');
const { normalizeDownloadQuality } = require('./download-quality');
const { isPublicMediaUrl, webMediaRequestOptions } = require('./web-media-guard');
const logger = require('../services/logger');
const appSource = require('./app-source');
const { getPlaybackDevice, DEFAULT_VERIFIED_DEVICE } = require('./playback-device');
const { directoryItemsRequest, DIRECTORY_APIS } = require('../play/requests');
const hgSniff = require('./hongguo-web-sniff');

const API = "https://api5-normal-sinfonlineb.fqnovel.com";
const UA = "com.phoenix.read/71532 (Linux; U; Android 9; SM-N9860; Build/PQ3A.190705.10241111;tt-ok/3.12.13.20)";
const VIDEO_REFERER = "https://novelquickapp.com/";

// ===== 优先使用官网网页版，App 接口保留为回退 =====
// 官网 player 页是服务端渲染的：完整分集 vid 列表与可直接下载的 MP4 直链
// 都内嵌在 HTML 里，无需任何签名。走的是官网对普通用户开放的同一层。
const SITE_ORIGIN = "https://hongguoduanju.com";
const WEB_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
const WEB_REFERER = SITE_ORIGIN + "/";

/** 详情/分集域 apiCall 已迁移到真 Argus/Ladon + 播放设备（PR#92 同构）。
 *  旧静态 71532 无签名身份（env 设备号 + 固定 UA）已被网关静默拒绝
 *  （HTTP 200 + 0 字节，2026-11-11 实测），COMMON_QUERY/HEADERS 静态定义随之移除。 */

const MODEL_BIZ_PARAM = {
  detail_page_version: 0,
  device_level: 3,
  disable_digg_stat: false,
  need_all_video_definition: true,
  need_mp4_align: false,
  use_os_player: false,
  use_server_dns: false,
  video_platform: 1024,
};

/**
 * App 详情/分集接口调用封装（真 Argus/Ladon 签名，每次尝试重新签名）。
 * @param {string} apiPath - 接口路径（如 /novel/player/multi_video_model/preload/v1）
 * @param {Object} body - 业务 JSON 请求体
 * @param {number} [retries=3] - 最大尝试次数
 * @param {number} [timeout=25000] - 单次请求超时（毫秒）
 * @param {number} [deadline=0] - 总截止时间戳（毫秒，0 表示不限）
 * @returns {Promise<Object>} 接口 JSON 响应
 * @throws {Error} 空响应（EMPTY_RESPONSE）或重试耗尽后抛出
 */
async function apiCall(apiPath, body, retries = 3, timeout = 25000, deadline = 0) {
  const payload = JSON.stringify(body);
  // 详情/分集域与播放域同族（novel/player/*）：PR#92 后网关同样要求真 Argus/Ladon；
  // 复用播放设备身份（基准设备优先，无本地身份时不触发注册）
  let device = await getPlaybackDevice(appSource.requestJson);
  for (let i = 0; i < retries; i++) {
    const remaining = deadline ? deadline - Date.now() : timeout;
    if (remaining <= 0) throw new Error('请求超时');
    const signal = {}; // 供错误信息回溯（HTTP 状态 / 字节数 / CDN logid）
    try {
      // 每次尝试重新签名（签名内嵌 khronos/ticket，禁止复用旧签名）
      const signed = appSource.playbackRequest(payload, device, API + apiPath);
      const res = await axios.post(signed.url, signed.body, {
        headers: signed.headers,
        timeout: Math.min(timeout, remaining),
        // 200 + 空 body 时 axios 会解析成 ''，这里统一按原始字节处理便于判断
        responseType: 'arraybuffer',
        transformResponse: [(d) => d],
      });
      signal.status = res.status;
      signal.logid = res.headers?.['x-tt-logid'];
      const buf = Buffer.from(res.data || []);
      signal.bytes = buf.length;
      if (res.status !== 200) {
        throw new Error(`HTTP ${res.status}`);
      }
      if (buf.length === 0) {
        // 服务端返回 200 但无任何内容：网关在做业务处理前就丢弃了请求
        const err = new Error(
          `接口返回空响应（HTTP 200，0 字节）${signal.logid ? ' logid=' + signal.logid : ''}`
        );
        err.code = 'EMPTY_RESPONSE';
        err.emptyResponse = true;
        err.detail = signal;
        throw err;
      }
      const text = buf.toString('utf8');
      try {
        return JSON.parse(text);
      } catch (e) {
        const err = new Error(`响应不是合法 JSON（HTTP 200，${buf.length} 字节）: ${text.slice(0, 100)}`);
        err.detail = signal;
        throw err;
      }
    } catch (err) {
      // PR#92 verified recovery：空响应且当前设备非基准设备时切换基准设备重试
      // （不消耗注册配额；同一设备空响应仍不盲目重试）
      if (err.emptyResponse && device.device_id !== DEFAULT_VERIFIED_DEVICE.device_id
        && typeof getPlaybackDevice.fallbackToDefault === 'function') {
        device = getPlaybackDevice.fallbackToDefault();
        logger.warn('HongguoNative', `详情接口空响应，已切换基准设备重试: device_id=${device.device_id}`);
        continue;
      }
      if (i === retries - 1) {
        if (err.detail === undefined) err.detail = signal;
        throw err;
      }
      // A 200 with no body has no transient payload. Retrying the same request
      // only adds latency and misleading status text.
      if (err.emptyResponse) {
        if (err.detail === undefined) err.detail = signal;
        throw err;
      }
      const wait = 2000 * (i + 1);
      if (deadline && Date.now() + wait >= deadline) {
        if (err.detail === undefined) err.detail = signal;
        throw err;
      }
      await new Promise(r => setTimeout(r, wait));
    }
  }
}

// ===== 官网网页版数据源实现 =====

const responseCache = new Map();
const pendingRequests = new Map();
const failedWebMedia = new Map();

/** A real media GET failed; keep retries off that episode's web CDN briefly. */
function markWebMediaFailure(playInfo) {
  if (playInfo?.source !== 'web' || !playInfo.vid) return;
  failedWebMedia.set(String(playInfo.vid), Date.now() + 5 * 60 * 1000);
  if (failedWebMedia.size > 128) failedWebMedia.delete(failedWebMedia.keys().next().value);
}

/** 仅保留短期成功结果；重复点击共享请求，失败后立即允许重试。 */
async function cachedRequest(key, ttl, load, { force = false } = {}) {
  const cached = responseCache.get(key);
  if (!force && cached && cached.expires > Date.now()) return cached.value;
  responseCache.delete(key);
  if (!force && pendingRequests.has(key)) return pendingRequests.get(key);
  const request = Promise.resolve().then(load).then(value => {
    // A forced lookup owns the cache even if an older request finishes later.
    if (pendingRequests.get(key) === request) {
      responseCache.set(key, { value, expires: Date.now() + ttl });
      if (responseCache.size > 128) responseCache.delete(responseCache.keys().next().value);
    }
    return value;
  }).finally(() => {
    if (pendingRequests.get(key) === request) pendingRequests.delete(key);
  });
  pendingRequests.set(key, request);
  return request;
}

/** MP4 直链：去掉 HTML 转义并剥掉 Range 头，让 CDN 回整段 */
function normalizeVideoUrl(raw) {
  return String(raw || '')
    .replace(/\\u002F/g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/&amp;/g, '&')
    .replace(/([?&])Range=[^&]*/gi, '$1')
    .replace(/[?&]$/, '');
}

/** 拉取官网页面 HTML */
async function fetchSiteHtml(url, timeout = 30000, signal, { trustedOfficialDns = false } = {}) {
  let guarded = {};
  if (trustedOfficialDns) {
    try {
      if (new URL(url).origin === SITE_ORIGIN) {
        guarded = { ...webMediaRequestOptions(url, { trustedOfficialDns: true }), adapter: 'http' };
      }
    } catch (_) { /* a malformed URL is rejected by axios below */ }
  }
  const res = await axios.get(url, {
    ...guarded,
    headers: {
      'User-Agent': WEB_UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'Referer': WEB_REFERER,
    },
    timeout,
    responseType: 'text',
    maxRedirects: 5,
    signal,
  });
  return typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
}

/**
 * 从官网 player 页内嵌 JSON 取完整分集列表
 * vid_list 按下标即集数顺序（下标 i → 第 i+1 集）
 */
function parseEpisodeListHtml(html, seriesId) {
  const router = require('./catalog').readRouterData(html);
  return parseRouterDetail(router, seriesId, 'web');
}

/**
 * 官网 router 数据 → 分集列表解析核心（parseEpisodeListHtml 与嗅探通道共用，任务 102）。
 * 输入为 readRouterData 产物或嗅探窗口直读的 window._ROUTER_DATA，结构同构。
 * @param {object} router - loaderData 结构（detail_page / player 页键）
 * @param {string} seriesId - 剧集编号（身份校验，防止把推荐位元数据当成当前剧）
 * @param {string} source - 来源标记（'web' 直连 / 'web-sniff' 嗅探窗口）
 * @returns {object} 与官网路径同构的分集数据
 * @throws {Error} 身份校验失败或 vid_list 缺失/异常时抛出
 */
function parseRouterDetail(router, seriesId, source) {
  const data = router.loaderData?.['player_(series_id)/page']
    ?? router.loaderData?.['player_(series_id)/(vid)/page']
    ?? router.loaderData?.detail_page;
  const detail = data?.seriesDetail;
  // Read identity and episodes from the same current-player object, never recommendations.
  if (!data || data.isSuccess === false || !/^\d{1,30}$/.test(String(detail?.series_id || '')) ||
      String(detail.series_id) !== String(seriesId) ||
      (data.series_id != null && String(data.series_id) !== String(seriesId))) {
    throw new Error('官网返回的剧集与请求不一致或缺少剧集身份');
  }
  if (!Array.isArray(detail.vid_list)) throw new Error('官网页面未找到分集数据（vid_list）');
  const vids = detail.vid_list.map(String);
  if (vids.some(vid => !/^\d{1,30}$/.test(vid)) || new Set(vids).size !== vids.length) {
    throw new Error('官网分集数据异常');
  }
  if (!vids.length) throw new Error('官网分集列表为空');

  const seriesTitle = typeof detail.series_name === 'string' ? detail.series_name : '未命名短剧';
  const cover = typeof detail.series_cover === 'string' ? detail.series_cover : '';
  const accessible = detail.accessible_episode_cnt;
  const webAccessibleEpisodes = accessible != null && /^\d+$/.test(String(accessible))
    ? Math.min(Number(accessible), vids.length) : null;

  const episodes = vids.map((vid, i) => ({
    vid,
    vid_index: i + 1,
    title: '',
    series_id: String(seriesId),
    series_title: seriesTitle,
    cover,
    web_available: webAccessibleEpisodes === null ? null : i < webAccessibleEpisodes,
  }));

  const intro = typeof detail.series_intro === 'string' ? detail.series_intro.trim() : '';
  const tags = Array.isArray(detail.tags) ? detail.tags.map(t => String(t).trim()).filter(Boolean) : [];
  const episodeLabel = typeof detail.episode_right_text === 'string' ? detail.episode_right_text.trim() : '';
  const celebrities = Array.isArray(detail.celebrities) ? detail.celebrities
    .filter(c => c && !c.is_label && (c.nickname || c.name))
    .map(c => ({
      actor_id: String(c.celebrity_id || c.actor_id || ''),
      name: String(c.nickname || c.name || '').trim(),
      avatar: typeof c.avatar === 'string' ? c.avatar : '',
      role: String(c.sub_title || c.role || '').trim()
    })) : [];
  const socialInfo = data?.seriesSocialInfo ? {
    rating: Number(data.seriesSocialInfo.rating) || null,
    rating_count: data.seriesSocialInfo.rating_count ? String(data.seriesSocialInfo.rating_count) : '',
    hot_text: data.seriesSocialInfo.hot_score_data?.text || '',
    like_count: data.seriesSocialInfo.series_like_count ? String(data.seriesSocialInfo.series_like_count) : '',
    favorite_count: data.seriesSocialInfo.series_favorite_count ? String(data.seriesSocialInfo.series_favorite_count) : ''
  } : null;

  return {
    series_id: String(seriesId),
    series_title: seriesTitle,
    cover: cover || (episodes[0] && episodes[0].cover) || '',
    total: episodes.length,
    web_accessible_episodes: webAccessibleEpisodes,
    episodes,
    intro,
    tags,
    episode_label: episodeLabel,
    social_info: socialInfo,
    celebrities,
    source, // 标记来源（'web' 官网直连 / 'web-sniff' 嗅探窗口），便于排查
  };
}

/**
 * 从官网 detail 页内嵌 JSON 提取剧集元数据（不读 vid_list）。
 * 目录接口回退路径使用：2026-11-27 官网 player 页 vid_list 已混淆为 v1_ 不透明标识，
 * 但详情页的剧名/封面/简介等元数据仍可靠，配合目录接口的纯数字 item_id 组装分集。
 * @param {string} html - 官网 detail 页 HTML
 * @param {string} seriesId - 剧集编号（身份校验，防止把推荐位元数据当成当前剧）
 * @returns {{series_title: string, cover: string, intro: string, tags: string[], celebrities: Array, social_info: Object|null}} 剧集元数据
 * @throws {Error} 身份校验失败（响应不含当前剧或明确报错）时抛出
 */
function parseSeriesMetaHtml(html, seriesId) {
  const router = require('./catalog').readRouterData(html);
  return parseSeriesMetaRouter(router, seriesId);
}

/**
 * 官网 router 数据 → 剧集元数据解析核心（直连 HTML 与嗅探窗口共用，任务 102）。
 * 输入为 readRouterData 产物或嗅探窗口直读的 window._ROUTER_DATA，结构同构。
 * @param {object} router - loaderData 结构（detail_page / player 页键）
 * @param {string} seriesId - 剧集编号（身份校验，防止把推荐位元数据当成当前剧）
 * @returns {{series_title: string, cover: string, intro: string, tags: string[], celebrities: Array, social_info: Object|null}} 剧集元数据
 * @throws {Error} 身份校验失败（响应不含当前剧或明确报错）时抛出
 */
function parseSeriesMetaRouter(router, seriesId) {
  const data = router.loaderData?.detail_page
    ?? router.loaderData?.['player_(series_id)/page']
    ?? router.loaderData?.['player_(series_id)/(vid)/page'];
  const detail = data?.seriesDetail;
  if (!data || data.isSuccess === false || !/^\d{1,30}$/.test(String(detail?.series_id || '')) ||
      String(detail.series_id) !== String(seriesId) ||
      (data.series_id != null && String(data.series_id) !== String(seriesId))) {
    throw new Error('官网返回的剧集与请求不一致或缺少剧集身份');
  }
  const intro = typeof detail.series_intro === 'string' ? detail.series_intro.trim() : '';
  const tags = Array.isArray(detail.tags) ? detail.tags.map(t => String(t).trim()).filter(Boolean) : [];
  const celebrities = Array.isArray(detail.celebrities) ? detail.celebrities
    .filter(c => c && !c.is_label && (c.nickname || c.name))
    .map(c => ({
      actor_id: String(c.celebrity_id || c.actor_id || ''),
      name: String(c.nickname || c.name || '').trim(),
      avatar: typeof c.avatar === 'string' ? c.avatar : '',
      role: String(c.sub_title || c.role || '').trim()
    })) : [];
  const socialInfo = data?.seriesSocialInfo ? {
    rating: Number(data.seriesSocialInfo.rating) || null,
    rating_count: data.seriesSocialInfo.rating_count ? String(data.seriesSocialInfo.rating_count) : '',
    hot_text: data.seriesSocialInfo.hot_score_data?.text || '',
    like_count: data.seriesSocialInfo.series_like_count ? String(data.seriesSocialInfo.series_like_count) : '',
    favorite_count: data.seriesSocialInfo.series_favorite_count ? String(data.seriesSocialInfo.series_favorite_count) : ''
  } : null;
  return {
    series_title: typeof detail.series_name === 'string' ? detail.series_name : '',
    cover: typeof detail.series_cover === 'string' ? detail.series_cover : '',
    intro,
    tags,
    celebrities,
    social_info: socialInfo,
  };
}

/**
 * 从官网取单集可直接下载的 MP4 直链
 * 官网页里与当前分集绑定的 VideoObject.contentUrl 是明文 MP4，无 CENC 加密，
 * 因此不需要 spade_a / 解密这一步。
 * sid 已知时用 /player/{sid}/{vid}；未知时退回 /player/_/{vid} 再自行解析。
 */
async function fetchPlayUrlFromWeb(vid, sid, onFailure) {
  const candidates = [];
  if (sid) candidates.push(`${SITE_ORIGIN}/player/${encodeURIComponent(sid)}/${encodeURIComponent(vid)}`);
  candidates.push(`${SITE_ORIGIN}/player/_/${encodeURIComponent(vid)}`);

  let lastErr = null;
  for (const url of candidates) {
    try {
      const html = await fetchSiteHtml(url, 4000);
      const router = require('./catalog').readRouterData(html);
      const data = router.loaderData?.['player_(series_id)/(vid)/page'];
      const actualSid = String(data?.series_id || '');
      lastErr = { code: !data ? 'MISSING_MODEL' : data.isSuccess === false ? 'BUSINESS_REJECTED'
        : data.publicVideoSeo?.available === false ? 'NO_PLAYABLE_SOURCE' : 'INVALID_RESPONSE' };
      if (!data || data.isSuccess === false || String(data.vid) !== String(vid) || !/^\d+$/.test(actualSid) ||
          (sid && actualSid !== String(sid)) || String(data.seriesDetail?.series_id) !== actualSid ||
          data.publicVideoSeo?.available !== true || String(data.publicVideoSeo.itemId) !== String(vid) ||
          String(data.publicVideoSeo.seriesId) !== actualSid) continue;
      // Protected pages expose a short SEO preview even when metadata claims the full duration.
      if (data.protectedPlayback === true) { lastErr = { code: 'PREVIEW_ONLY' }; break; }
      // Bind media to the current player, never a recommended video's URL elsewhere in the page.
      const matchesPlayer = (value, videoUrl) => {
        try {
          const target = new URL(value);
          return target.origin === SITE_ORIGIN && !target.username && !target.password &&
            (target.pathname === `/player/${actualSid}/${String(vid)}` ||
              // The current canonical page omits vid; its official media path must still identify this episode.
              target.pathname === `/player/${actualSid}` && videoUrl.origin === SITE_ORIGIN &&
                videoUrl.pathname.startsWith(`/video/public/${String(vid)}/`));
        } catch (_) { return false; }
      };
      for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
        if (!/\btype\s*=\s*["']application\/ld\+json["']/i.test(script[1])) continue;
        let video;
        try { video = JSON.parse(script[2]); } catch (_) { continue; }
        if (video?.['@type'] !== 'VideoObject') continue;
        let videoUrl;
        try { videoUrl = new URL(normalizeVideoUrl(video.contentUrl)); } catch (_) { continue; }
        if (!matchesPlayer(video.url, videoUrl) || (video['@id'] && !matchesPlayer(video['@id'], videoUrl))) continue;
        if (!isPublicMediaUrl(videoUrl.href)) { lastErr = { code: 'SECURITY_BLOCKED' }; continue; }
        return { url: videoUrl.href, spadeA: null, codec: '', source: 'web', vid: String(vid), userAgent: WEB_UA, referer: WEB_REFERER };
      }
    } catch (e) {
      lastErr = e;
    }
  }
  if (lastErr) console.warn('[Web] 取播放直链失败:', sourceFailure('web', lastErr).message);
  onFailure?.(lastErr);
  return null;
}

/**
 * 分享链接 -> series_id
 */
function shareHttpUrl(value, base) {
  // Validate before Axios or URL parsing: network timeouts cannot stop synchronous data: parsing.
  if (typeof value !== 'string' || value.length > 4096 || /[\s\\]/.test(value)) {
    throw new Error('分享链接无效或过长');
  }
  let url;
  try { url = new URL(value, base); }
  catch (_) { throw new Error('请输入有效的 HTTP 或 HTTPS 分享链接'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 4096) {
    throw new Error('仅支持不含账号密码的 HTTP 或 HTTPS 分享链接');
  }
  if (!isPublicMediaUrl(url.href)) throw new Error('分享链接必须指向公网 HTTP 或 HTTPS 地址');
  return url.href;
}

/** 直接从分享 URL 里取剧集编号；取到就不需要再发网络请求。 */
function seriesIdFromShareUrl(value) {
  let url;
  try { url = new URL(value); } catch (_) { return ''; }
  const direct = url.searchParams.get('video_series_id') || url.searchParams.get('series_id');
  if (/^\d{1,30}$/.test(direct || '')) return direct;
  const player = url.pathname.match(/^\/player\/(\d{1,30})(?:\/|$)/);
  if (player) return player[1];
  const scheme = url.searchParams.get('schemeParams');
  if (scheme) {
    try {
      const raw = decodeURIComponent(scheme);
      const match = raw.match(/"video_id"\s*:\s*"(\d{1,30})"/);
      if (match) return match[1];
    } catch (_) { /* 可选参数损坏时继续走页面解析 */ }
  }
  return '';
}

async function resolveSeriesId(shareUrl) {
  if (typeof shareUrl !== 'string' || shareUrl.length > 8192) throw new Error('分享内容无效或过长');
  const trimmed = shareUrl.trim();
  if (/^\d{1,30}$/.test(trimmed)) return trimmed;
  const linkPattern = /https?:\/\/[^\s<>"'，。！？；、【】（）]+/gi;
  // An explicit ID outside URLs is local input; attached links need not be visited or validated.
  const textId = trimmed.replace(linkPattern, ' ').match(/(?:^|[^A-Za-z0-9_])(?:video_)?series_id["']?\s*[:=]\s*["']?(\d{1,30})(?![A-Za-z0-9_])/i)?.[1];
  if (textId) return textId;
  const link = trimmed.match(linkPattern)?.[0];
  let finalUrl = link ? shareHttpUrl(link.replace(/[),.;!]+$/, '')) : '';
  // Decode URL values separately so encoded digits cannot be truncated by the text matcher.
  const initialId = finalUrl ? seriesIdFromShareUrl(finalUrl) : '';
  if (initialId) return initialId;
  if (!finalUrl) throw new Error('请输入有效的 HTTP 或 HTTPS 分享链接，或剧集 ID');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  let bodyText;
  try {
    for (let redirects = 0; ; redirects++) {
      const res = await axios.get(finalUrl, {
        ...webMediaRequestOptions(finalUrl),
        headers: { 'User-Agent': WEB_UA },
        adapter: 'http',
        timeout: 25000,
        signal: controller.signal,
        responseType: 'text',
        transformResponse: [(data) => data],
        maxContentLength: 2 * 1024 * 1024,
        maxBodyLength: 1024,
        // Follow manually so every Location is bounded and validated before Axios sees it.
        maxRedirects: 0,
        validateStatus: (status) => (status >= 200 && status < 300) || [301, 302, 303, 307, 308].includes(status),
      });
      if (res.status >= 300 && res.status < 400) {
        if (redirects >= 5) throw new Error('分享链接跳转次数过多');
        finalUrl = shareHttpUrl(res.headers.location, finalUrl);
        const redirectId = seriesIdFromShareUrl(finalUrl);
        if (redirectId) return redirectId;
        continue;
      }
      bodyText = typeof res.data === 'string' ? res.data : '';
      break;
    }
  } catch (error) {
    const reason = controller.signal.aborted
      ? '分享链接加载超时，请重试'
      : `分享链接加载失败：${error.message || '请检查链接后重试'}`;
    throw new Error(reason);
  } finally { clearTimeout(timer); }

  const urlId = seriesIdFromShareUrl(finalUrl);
  if (urlId) return urlId;
  const match = bodyText.match(/video_series_id=(\d{1,30})(?!\d)/)
    || bodyText.match(/"(?:video_id|series_id)"\s*:\s*"(\d{1,30})"/);
  if (match) return match[1];
  throw new Error('无法从分享链接解析剧集 ID');
}

/**
 * 获取全集剧集列表
 */
async function fetchEpisodeList(seriesId, options = {}) {
  if (!/^\d{1,30}$/.test(String(seriesId))) throw Object.assign(new Error('剧集编号无效'), { status: 400 });
  return cachedRequest(`episodes:${seriesId}`, 60000,
    () => fetchEpisodeListFresh(seriesId, { deadline: Number(options.deadline) || 0 }),
    { force: options.force === true });
}

function describeWebLoadError(error) {
  const message = String(error?.message || '');
  if (error?.code === 'ERR_CANCELED' || /aborted|canceled|timeout|ECONNABORTED|ETIMEDOUT/i.test(message)) {
    return '加载超时或连接中断';
  }
  return message || '加载失败';
}

async function fetchEpisodeListFromWeb(seriesId, deadline = 0) {
  // Some /player pages are served from a broken CDN edge (hang then abort), while the
  // detail route for the same series is healthy. Race both; parse whichever is valid.
  const id = String(seriesId);
  const race = async (timeout, trustedOfficialDns) => {
    const budget = deadline ? Math.min(timeout, deadline - Date.now()) : timeout;
    if (budget <= 0) throw new Error('加载超时或连接中断');
    const controller = new AbortController();
    const attempts = [
      () => fetchSiteHtml(`${SITE_ORIGIN}/player/${encodeURIComponent(id)}`, budget, controller.signal, { trustedOfficialDns }),
      () => fetchSiteHtml(`${SITE_ORIGIN}/detail?series_id=${encodeURIComponent(id)}`, budget, controller.signal, { trustedOfficialDns }),
    ].map(run => run().then(html => parseEpisodeListHtml(html, id)));
    attempts.forEach(promise => promise.catch(() => {}));
    try { return await Promise.any(attempts); }
    catch (aggregate) { throw aggregate.errors?.[0] || aggregate; }
    finally { controller.abort(); }
  };
  // A healthy page normally returns in well under a second. Do not leave the user
  // staring at a hung CDN edge for eight seconds; retry on fresh connections sooner.
  let firstValue = null;
  let firstError = null;
  const first = race(1500, true).then(value => {
    firstValue = value; return value;
  }, error => {
    firstError = error; throw error;
  });
  const hedge = (async () => {
    // Give the first attempt a short head start. A hung CDN edge usually reveals
    // itself within this window; a healthy page has already returned by then.
    const wait = deadline ? Math.min(600, Math.max(0, deadline - Date.now())) : 600;
    await new Promise(resolve => setTimeout(resolve, wait));
    if (firstValue) return firstValue; // the first attempt won; do not add traffic
    if (deadline && Date.now() >= deadline) throw new Error('加载超时或连接中断');
    // Keep trusted DNS for speed, but also retry the ordinary resolver so a blocked
    // DoH endpoint cannot take the whole episode list down.
    return Promise.any([race(3500, true), race(3500, false)]);
  })();
  try { return await Promise.any([first, hedge]); }
  catch (aggregate) {
    const nested = (aggregate.errors || [aggregate]).flatMap(error => error?.errors || [error]);
    const second = nested.find(error => error !== firstError) || nested[0] || aggregate;
    throw new Error(`${describeWebLoadError(firstError)}；重试失败：${describeWebLoadError(second)}`);
  }
}

/**
 * 从站方 App 目录接口取全集纯数字分集 id（官网 vid_list 混淆后的全集来源）。
 * 参考 hongguoTV（miaoxiaohu）2026-11-27 方案：`/reading/bookapi/directory/all_items/v/`
 * GET + v5 移动端签名（复用已注册播放设备身份，不重新注册），hosts 阶梯逐个尝试。
 * 响应 data.item_data_list[].item_id 必须全为纯数字且非空，任何一条不满足整体作废
 * （fail closed，绝不把推荐位/异常数据当分集）。
 * @param {string} seriesId - 剧集编号（即 book_id）
 * @param {number} [deadline=0] - 总截止时间戳（毫秒，0 表示不限）
 * @returns {Promise<string[]>} 全集纯数字 vid 列表（保序去重）
 * @throws {Error} 阶梯耗尽仍无有效目录时抛出（含各端点失败原因）
 */
async function fetchEpisodeVidsFromDirectory(seriesId, deadline = 0) {
  const errors = [];
  for (const apiBase of DIRECTORY_APIS) {
    const remaining = deadline ? deadline - Date.now() : 0;
    if (deadline && remaining <= 0) break;
    try {
      const device = await getPlaybackDevice(appSource.requestJson);
      const req = directoryItemsRequest(String(seriesId), device, apiBase);
      const res = await axios.get(req.url, {
        headers: req.headers,
        timeout: deadline ? Math.min(8000, remaining) : 8000,
        responseType: 'arraybuffer',
        transformResponse: [(d) => d],
      });
      const buf = Buffer.from(res.data || []);
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      if (!buf.length) throw new Error('空响应（HTTP 200，0 字节）');
      let j;
      try { j = JSON.parse(buf.toString('utf8')); }
      catch { throw new Error(`响应不是合法 JSON（${buf.length} 字节）`); }
      const code = j?.code ?? j?.Code;
      if (code !== 0 && code !== undefined) throw new Error(`业务失败 code=${code}`);
      const list = j?.data?.item_data_list;
      if (!Array.isArray(list) || !list.length) throw new Error('目录列表为空');
      const ids = [];
      for (const item of list) {
        const itemId = String(item?.item_id ?? '').trim();
        if (!/^\d{1,30}$/.test(itemId)) throw new Error(`目录含非纯数字 item_id（${itemId.slice(0, 12)}…）`);
        ids.push(itemId);
      }
      logger.info('HongguoNative', `目录接口获取全集成功: seriesId=${seriesId}, 共 ${ids.length} 集, endpoint=${apiBase}`);
      return [...new Set(ids)];
    } catch (error) {
      errors.push(`${apiBase.split('/')[2]}：${error.message}`);
      logger.warn('HongguoNative', `目录接口失败: seriesId=${seriesId}, endpoint=${apiBase}, 原因: ${error.message}`);
    }
  }
  throw new Error(`目录接口无有效响应（${errors.join('；')}）`);
}

/**
 * 目录接口 + 官网详情页元数据的分集组装（fetchEpisodeListFresh 的回退路径）。
 * 分集 vid 走 App 目录接口；剧名/封面/简介等元数据尽力从官网 detail 页提取
 * （官网 player 页 vid_list 混淆但详情页元数据仍可靠），拿不到则留空由上层兜底。
 * @param {string} seriesId - 剧集编号
 * @param {number} [deadline=0] - 总截止时间戳（毫秒，0 表示不限）
 * @returns {Promise<Object>} 与官网路径同构的分集数据（source='directory'）
 * @throws {Error} 目录接口无有效响应时抛出
 */
/**
 * 目录 vid + 元数据组装（fetchEpisodeListFresh 的 App 主通道产物，任务 102）。
 * @param {string} seriesId - 剧集编号
 * @param {string[]} vids - 目录接口取回的纯数字 vid 列表（保序）
 * @param {object|null} meta - parseSeriesMetaRouter 产物（可为 null，元数据缺失时标题留兜底）
 * @returns {Object} 与官网路径同构的分集数据（source='directory'）
 */
function buildDirectoryDetail(seriesId, vids, meta) {
  const episodes = vids.map((vid, i) => ({
    vid,
    vid_index: i + 1,
    title: '',
    series_id: String(seriesId),
    series_title: meta?.series_title || '未命名短剧',
    cover: meta?.cover || '',
  }));
  return {
    series_id: String(seriesId),
    series_title: meta?.series_title || '未命名短剧',
    cover: meta?.cover || '',
    total: episodes.length,
    web_accessible_episodes: null,
    episodes,
    intro: meta?.intro || '',
    tags: meta?.tags || [],
    episode_label: '',
    social_info: meta?.social_info || null,
    celebrities: meta?.celebrities || [],
    source: 'directory', // 标记来源，便于排查
  };
}

/**
 * 详情元数据并行通道（任务 102：与目录 vid 同时发起，总耗时≈元数据通道耗时）。
 * 官网 detail 页 SSR 元数据直连（通常 <1.5s，被 TLS 拦截时快速失败）→
 * 嗅探窗口（真实 Chromium TLS）直读 router 数据兜底。
 * @param {string} seriesId - 剧集编号
 * @param {number} [deadline=0] - 总截止时间戳（毫秒，0 表示不限）
 * @returns {Promise<object>} parseSeriesMetaRouter 产物
 * @throws {Error} 直连与嗅探均失败时抛出（调用方留空元数据继续组装）
 */
async function fetchSeriesMetaFast(seriesId, deadline = 0) {
  try {
    const budget = deadline ? Math.min(6000, Math.max(1, deadline - Date.now())) : 6000;
    const html = await fetchSiteHtml(`${SITE_ORIGIN}/detail?series_id=${encodeURIComponent(String(seriesId))}`, budget);
    return parseSeriesMetaHtml(html, String(seriesId));
  } catch (directError) {
    if (hgSniff.sniffAvailable()) {
      const router = await hgSniff.sniffDetailRouter(seriesId);
      return parseSeriesMetaRouter(router, String(seriesId));
    }
    throw directError;
  }
}

/**
 * App 目录接口分集组装（fetchEpisodeListFresh 的主通道，任务 102 App 优先）。
 * 分集 vid 走 App 目录接口；元数据由调用方并行传入（官网直连 → 嗅探兜底），
 * 拿不到则留空由上层兜底（season.ts 对《未命名短剧》跳过同季聚合）。
 * @param {string} seriesId - 剧集编号
 * @param {number} [deadline=0] - 总截止时间戳（毫秒，0 表示不限）
 * @param {Promise<object>|null} [metaPromise=null] - 并行元数据 promise（可拒绝，内部捕获）
 * @returns {Promise<Object>} 与官网路径同构的分集数据（source='directory'）
 * @throws {Error} 目录接口无有效响应时抛出
 */
async function fetchEpisodeListFromDirectory(seriesId, deadline = 0, metaPromise = null) {
  const vids = await fetchEpisodeVidsFromDirectory(seriesId, deadline);
  // 元数据：身份校验通过才采用（parseSeriesMetaRouter 校验 series_id 一致）
  let meta = null;
  try {
    meta = metaPromise ? await metaPromise : null;
  } catch (error) {
    logger.warn('HongguoNative', `详情元数据获取失败（留空由上层兜底）: seriesId=${seriesId}, 原因: ${error.message}`);
  }
  return buildDirectoryDetail(seriesId, vids, meta);
}

async function fetchEpisodeListFresh(seriesId, { deadline = 0 } = {}) {
  // 任务 102：详情 App 优先——目录接口是 vid 的稳定接口通道（实测 ~300ms），
  // 官网直连被 TLS 指纹拦截（444）时旧串行链路要先空耗 2s+。目录 vid 与元数据
  // 并行发起（元数据：官网直连 SSR → 嗅探窗口兜底），总耗时≈元数据通道耗时
  const sid = String(seriesId);
  const metaPromise = fetchSeriesMetaFast(sid, deadline);
  metaPromise.catch(() => {}); // 防 dangling rejection（目录失败路径不再 await 它）
  let dirError = null;
  try {
    const vids = await fetchEpisodeVidsFromDirectory(sid, deadline);
    let meta = null;
    try {
      meta = await metaPromise;
    } catch (error) {
      logger.warn('HongguoNative', `详情元数据获取失败（留空由上层兜底）: seriesId=${sid}, 原因: ${error.message}`);
    }
    return buildDirectoryDetail(sid, vids, meta);
  } catch (error) {
    dirError = error;
    logger.warn('HongguoNative', `App目录接口未命中，回退官网直连/嗅探: seriesId=${sid}, 原因: ${error.message}`);
  }
  // 目录接口失败（罕见）→ 官网 Web 直连（vid+元数据一次拿全）→ 嗅探窗口兜底
  let webError = null;
  try {
    return await fetchEpisodeListFromWeb(seriesId, deadline);
  } catch (error) {
    webError = error;
    logger.warn('HongguoNative', `官网网页分集获取未命中: seriesId=${sid}, 原因: ${error.message}`);
  }
  if (hgSniff.sniffAvailable()) {
    try {
      const router = await hgSniff.sniffDetailRouter(seriesId);
      const data = parseRouterDetail(router, seriesId, 'web-sniff');
      logger.info('HongguoNative', `嗅探详情页分集获取成功: seriesId=${seriesId}, 共 ${data.episodes.length} 集`);
      return data;
    } catch (error) {
      logger.warn('HongguoNative', `嗅探详情页未命中: seriesId=${seriesId}, 原因: ${error.message}`);
    }
  }
  throw new Error(`获取分集失败：App目录接口（${dirError.message}），官网数据源（${webError?.message || '未知'}）`);
}

/**
 * 单条视频流的清晰度评分
 * 返回 { defNum, pixels, bitrate }，数值越大越清晰
 */
function streamScore(v) {
  const meta = v.video_meta || {};
  const defStr = String(meta.definition || '');
  let defNum = 0;
  const m = defStr.match(/(\d+)\s*p/i);
  if (m) {
    defNum = parseInt(m[1], 10);
  } else {
    const map = { '4k': 2160, '2k': 1440, 'fhd': 1080, 'fullhd': 1080, 'hd': 720, 'sd': 480, 'ld': 360 };
    defNum = map[defStr.toLowerCase()] || 0;
  }
  const w = parseInt(meta.vwidth, 10) || 0;
  const h = parseInt(meta.vheight, 10) || 0;
  if (w > 0 && h > 0) defNum = Math.min(w, h);
  const bitrate = parseInt(meta.bitrate || meta.real_bitrate, 10) || 0;
  return { defNum, pixels: w * h, bitrate };
}

/**
 * 解析单个 video_model JSON
 * 选流优先级：H.264 兼容性 > 短边分辨率（无尺寸时用标签） > 像素 > 码率
 */
function parseModelVideo(vm) {
  if (typeof vm !== 'string') return [null, null, null];
  let vmj;
  try {
    vmj = JSON.parse(vm);
  } catch (e) {
    return [null, null, null];
  }
  const vl = vmj.video_list || [];
  const rank = (codec) => {
    if (['h264', 'avc', 'avc1'].includes(codec)) return 0;
    if (['h265', 'h265_hvc1', 'hevc', 'hvc1', 'hev1', 'bytevc1'].includes(codec)) return 1;
    return 2;
  };
  // 比较两条流：返回 >0 表示 a 更适合播放
  const cmp = (a, b) => {
    if (a.codecRank !== b.codecRank) return b.codecRank - a.codecRank; // rank 越小越好
    if (a.defNum !== b.defNum) return a.defNum - b.defNum;
    if (a.pixels !== b.pixels) return a.pixels - b.pixels;
    return a.bitrate - b.bitrate;
  };
  let best = null;
  let bestScore = null;
  for (const v of Object.values(vl)) {
    let url;
    for (const raw of [v.main_url, v.backup_url]) {
      try {
        const candidate = new URL(normalizeVideoUrl(raw));
        if (['https:', 'http:'].includes(candidate.protocol) && !candidate.username && !candidate.password) {
          url = candidate.href;
          break;
        }
      } catch (_) {}
    }
    if (!url) continue;
    const codec = String(v.video_meta?.codec_type || '').toLowerCase();
    const ei = v.encrypt_info || {};
    const s = { ...streamScore(v), codecRank: rank(codec) };
    if (!bestScore || cmp(s, bestScore) > 0) {
      bestScore = s;
      best = [url, ei.spade_a || null, codec];
    }
  }
  return best || [null, null, null];
}

/**
 * 获取单集播放直链与 spade_a 加密 key
 */
async function fetchPlayUrlSingle(vid, sid, options = {}) {
  try {
    const quality = normalizeDownloadQuality(options.quality);
    const skipWeb = (failedWebMedia.get(String(vid)) || 0) > Date.now();
    const allowLowerQuality = options.allowLowerQuality === true && quality !== 'auto';
    const cacheKey = `play:${sid || ''}:${vid}${quality === 'auto' ? '' : `:${quality}`}${skipWeb ? ':fallback' : ''}${allowLowerQuality ? ':lower-quality' : ''}`;
    const result = await cachedRequest(cacheKey, 30000, () => quality === 'auto'
      ? fetchPlayUrlFresh(vid, sid, skipWeb)
      : require('./app-source').fetchAppPlayUrl(String(vid), { quality, allowLowerQuality }).catch(error => {
        throw unavailableSources([sourceFailure('app', error)], allowLowerQuality ? 'auto' : quality);
      }), options);
    // Last-resort web recovery must not replace App priority during the penalty window.
    if (skipWeb && result.source === 'web' && responseCache.get(cacheKey)?.value === result) responseCache.delete(cacheKey);
    return result;
  } catch (error) {
    return { url: null, spadeA: null, codec: null, error: error.message,
      ...(error.code === 'SOURCE_UNAVAILABLE' ? { code: error.code, sources: error.sources } : {}) };
  }
}

function sourceFailure(source, error) {
  const message = String(error?.message || '');
  const code = String(error?.code || '');
  const status = Number(error?.status || error?.response?.status || message.match(/HTTP\s+(\d{3})/)?.[1]);
  if (status >= 300 && status <= 599) return { source, code: `HTTP_${status}`, message: `请求失败（HTTP ${status}）` };
  if (code === 'SECURITY_BLOCKED' || code.startsWith('ERR_WEB_MEDIA_')) return { source, code: 'SECURITY_BLOCKED', message: '片源地址被安全校验阻止' };
  if (code === 'EMPTY_RESPONSE' || error?.emptyResponse || /接口返回空响应/.test(message)) {
    return { source, code: 'EMPTY_RESPONSE', message: '播放接口空响应，可能是签名或设备鉴权问题' };
  }
  if (['ECONNABORTED', 'ETIMEDOUT', 'TIMEOUT'].includes(code) || /超时|timeout/i.test(message)) return { source, code: 'TIMEOUT', message: '请求超时' };
  if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ERR_NETWORK', 'ERR_CANCELED'].includes(code)) return { source, code: 'NETWORK_ERROR', message: '网络连接失败，请稍后重试' };
  if (code === 'PREVIEW_ONLY') return { source, code, message: '网页仅提供预览，未作为完整片源' };
  if (code === 'DEVICE_REGISTRATION_FAILED') return { source, code, message: '匿名播放设备注册失败，请检查网络或重启应用后重试' };
  if (code === 'BUSINESS_REJECTED') return { source, code, message: '接口暂时拒绝本次请求' };
  if (code === 'MISSING_MODEL' || /未返回目录数据/.test(message)) return { source, code: 'MISSING_MODEL', message: '接口未返回本集片源模型' };
  if (code === 'INVALID_RESPONSE' || /空响应|有效数据|目录数据不完整|JSON/.test(message)) return { source, code: 'INVALID_RESPONSE', message: '片源数据无法解析' };
  return { source, code: 'NO_PLAYABLE_SOURCE', message: '暂未取得有效片源' };
}

function unavailableSources(sources, quality = 'auto') {
  const names = { web: '网页', app: 'App', api: '旧接口' };
  const error = new Error(`本集取源失败${quality === 'auto' ? '' : `（所选清晰度 ${quality}，未降级）`}：${sources.map(item => `${names[item.source]}：${item.message}`).join('；')}。请重试或在官方 App 确认可播情况。`);
  error.code = 'SOURCE_UNAVAILABLE';
  error.sources = sources;
  return error;
}

async function fetchPlayUrlFresh(vid, sid, skipWeb = false) {
  const sources = [];
  const web = !skipWeb && await fetchPlayUrlFromWeb(vid, sid, error => sources.push(sourceFailure('web', error)));
  if (web && web.url) return web;

  try {
    return await require('./app-source').fetchAppPlayUrl(String(vid));
  } catch (error) {
    sources.push(sourceFailure('app', error));
  }

  const body = {
    biz_param: MODEL_BIZ_PARAM,
    dr_scene: "preload",
    mixed_video_id_map: { "1004": [vid] },
  };
  try {
    const j = await apiCall("/novel/player/multi_video_model/preload/v1", body, 1, 6000);
    const item = j?.data?.[vid] || {};
    const [url, spadeA, codec] = parseModelVideo(item.video_model);
    if (url) return { url, spadeA, codec, source: 'api', vid: String(vid), userAgent: UA };
    sources.push(sourceFailure('api'));
  } catch (e) {
    sources.push(sourceFailure('api', e));
  }
  // A transient CDN failure changes priority, not permanent source availability.
  if (skipWeb) {
    const lastWeb = await fetchPlayUrlFromWeb(vid, sid, error => sources.push(sourceFailure('web', error)));
    if (lastWeb?.url) return lastWeb;
  }
  throw unavailableSources(sources);
}

/**
 * FFmpeg 兼容 Base64 解码
 */
function avBase64Decode(s) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const table = {};
  for (let i = 0; i < chars.length; i++) table[chars.charCodeAt(i)] = i;
  const dst = [];
  let i = 0;
  while (i + 4 <= s.length) {
    const vals = [];
    let ok = true;
    for (let j = 0; j < 4; j++) {
      const c = s.charCodeAt(i + j);
      if (c in table) {
        vals.push(table[c]);
      } else {
        ok = false;
        break;
      }
    }
    if (!ok) {
      let v = 0;
      for (let j2 = 0; j2 < vals.length; j2++) {
        v = (v << 6) | vals[j2];
      }
      if (vals.length === 3) {
        dst.push((v >> 10) & 0xff);
        dst.push((v >> 2) & 0xff);
      } else if (vals.length === 2) {
        dst.push((v >> 4) & 0xff);
      }
      break;
    }
    const v = (vals[0] << 18) | (vals[1] << 12) | (vals[2] << 6) | vals[3];
    dst.push((v >> 16) & 0xff);
    dst.push((v >> 8) & 0xff);
    dst.push(v & 0xff);
    i += 4;
  }
  return Buffer.from(dst);
}

/**
 * spade_a -> 16 字节 AES Key
 */
function deriveKey(spadeA) {
  if (!spadeA) return null;
  const buf = avBase64Decode(spadeA);
  const L = buf.length;
  if (L < 3) return null;

  const key0 = buf[0] ^ buf[1] ^ buf[2];
  const x27 = key0 - 0x30;
  const w22 = L - key0 + 0x2f;
  if (x27 < 2 || w22 < 2 || w22 > L - 1) return null;

  const x21 = Buffer.from(buf.subarray(1, 1 + w22));
  let w11 = 0x55, w12 = 0xfa, w10 = 0xeb;
  for (let i = 0; i < x21.length; i++) {
    const w13 = x21[i];
    const pc = i.toString(2).split('1').length - 1;
    const w14 = (i & 1) === 0 ? w12 : w11;
    if ((i & 1) === 1) {
      w11 = w13;
    } else {
      w12 = w13;
    }
    const w13_xor = w14 ^ x21[i];
    const w14_sub = w10 - pc;
    x21[i] = (w14_sub + w13_xor) & 0xff;
  }

  const c0 = x21[0];
  let hval = 0;
  if (0x30 <= c0 && c0 <= 0x39) {
    hval = c0 - 0x30;
  } else if (0x61 <= c0 && c0 <= 0x7a) {
    hval = c0 - 0x57;
  } else {
    return null;
  }

  const w9 = w22 - hval;
  if (w9 < 2) return null;

  const strA = x21.subarray(1, 1 + w9 - 1).toString('ascii');
  if (strA.length !== 32) return null;

  try {
    return Buffer.from(strA, 'hex');
  } catch (e) {
    return null;
  }
}

/** CENC uses an eight-byte sample nonce followed by a zero counter. */
function decryptSample(key, nonce, cipher) {
  const iv = Buffer.alloc(16);
  nonce.copy(iv, 0);
  const decipher = crypto.createDecipheriv('aes-128-ctr', key, iv);
  return Buffer.concat([decipher.update(cipher), decipher.final()]);
}

/**
 * MP4 Box 结构解析
 */
function parseBoxes(data, start, end, depth = 0) {
  if (depth > 32) throw new Error('MP4 box nesting exceeds limit');
  const boxes = [];
  let off = start;
  while (off + 8 <= end) {
    let size = data.readUInt32BE(off);
    const typ = data.subarray(off + 4, off + 8).toString('latin1');
    let hdr = 8;
    if (size === 1) {
      if (off + 16 > end) throw new Error('Truncated MP4 box header');
      size = Number(data.readBigUInt64BE(off + 8));
      hdr = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (!Number.isSafeInteger(size) || size < hdr || off + size > end) throw new Error('Invalid MP4 box size');
    let children = null;
    if (['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'udta'].includes(typ)) {
      children = parseBoxes(data, off + hdr, off + size, depth + 1);
    }
    boxes.push({ typ, off, size, hdr, children });
    off += size;
  }
  if (off !== end) throw new Error('Truncated MP4 box');
  return boxes;
}

/**
 * 重建 moov box
 */
function rebuildMoov(data, moovOff, moovSize, top, order = top, relocate) {
  const moovBox = top.find(b => b.typ === 'moov');
  if (!moovBox) throw new Error('no moov box');

  function clone(box) {
    return {
      typ: box.typ,
      off: box.off,
      size: box.size,
      hdr: box.hdr,
      children: box.children ? box.children.map(clone) : null
    };
  }

  function prune(box) {
    if (!box.children) return box;
    const keep = [];
    for (const c of box.children) {
      if (['senc', 'saio', 'saiz', 'sgpd', 'sbgp'].includes(c.typ)) continue;
      keep.push(prune(c));
    }
    box.children = keep;
    return box;
  }

  const tree = prune(clone(moovBox));

  function* walkChildren(box) {
    for (const c of (box.children || [])) {
      yield c;
      for (const x of walkChildren(c)) yield x;
    }
  }

  const patches = {};
  for (const b of walkChildren(tree)) {
    if (b.typ === 'stsd') {
      const content = b.off + 8;
      const count = data.readUInt32BE(content + 4);
      let p = content + 8;
      const entries = [];
      for (let i = 0; i < count; i++) {
        let esize = data.readUInt32BE(p);
        const etyp = data.subarray(p + 4, p + 8).toString('latin1');
        if (etyp === 'encv' || etyp === 'enca') {
          const hdrSize = etyp === 'encv' ? 78 : 28;
          const children = parseBoxes(data, p + 8 + hdrSize, p + esize);
          let newType;
          if (etyp === 'enca') {
            if (data.readUInt16BE(p + 16) !== 0) throw new Error('Unsupported audio sample entry version');
            const sinf = children.find(child => child.typ === 'sinf');
            const frma = sinf && parseBoxes(data, sinf.off + sinf.hdr, sinf.off + sinf.size).find(child => child.typ === 'frma');
            newType = frma && frma.size === frma.hdr + 4 ? data.toString('latin1', frma.off + frma.hdr, frma.off + frma.hdr + 4) : null;
            if (!['mp4a', 'ac-3', 'ec-3', 'Opus', 'fLaC'].includes(newType)) throw new Error('Unsupported protected audio codec');
          }
          if (etyp === 'encv') {
            const sinf = children.find(child => child.typ === 'sinf');
            const frma = sinf && parseBoxes(data, sinf.off + sinf.hdr, sinf.off + sinf.size).find(child => child.typ === 'frma');
            const original = frma && frma.size === frma.hdr + 4
              ? data.toString('latin1', frma.off + frma.hdr, frma.off + frma.hdr + 4) : null;
            const avc = children.some(child => child.typ === 'avcC');
            const hevc = children.some(child => child.typ === 'hvcC');
            newType = original || (avc && !hevc ? 'avc1' : hevc && !avc ? 'hvc1' : null);
            if (!['avc1', 'avc3', 'hvc1', 'hev1'].includes(newType)
              || (newType.startsWith('avc') ? !avc || hevc : !hevc || avc)) {
              throw new Error('无法确定加密视频的原始编码（codec），请更换片源重试。');
            }
          }
          const entry = Buffer.alloc(8 + hdrSize);
          entry.writeUInt32BE(0, 0);
          entry.write(newType, 4, 4, 'latin1');
          data.copy(entry, 8, p + 8, p + 8 + hdrSize);

          const entryExtra = Buffer.concat(children.filter(child => child.typ !== 'sinf')
            .map(child => data.subarray(child.off, child.off + child.size)));
          const fullEntry = Buffer.concat([entry, entryExtra]);
          fullEntry.writeUInt32BE(fullEntry.length, 0);
          entries.push(fullEntry);
        } else {
          entries.push(data.subarray(p, p + esize));
        }
        p += esize;
      }
      const stsdHdr = Buffer.alloc(16);
      data.copy(stsdHdr, 0, b.off, content + 8);
      stsdHdr.writeUInt32BE(entries.length, 12);
      const fullStsd = Buffer.concat([stsdHdr, ...entries]);
      fullStsd.writeUInt32BE(fullStsd.length, 0);
      patches[b.off] = fullStsd;
    }
  }

  function serialize(box) {
    if (!box.children) {
      return patches[box.off] || data.subarray(box.off, box.off + box.size);
    }
    const body = Buffer.concat(box.children.map(serialize));
    const hdrb = Buffer.alloc(box.hdr);
    data.copy(hdrb, 0, box.off, box.off + box.hdr);
    if (box.hdr === 8) {
      hdrb.writeUInt32BE(8 + body.length, 0);
    } else {
      hdrb.writeUInt32BE(1, 0);
      hdrb.writeBigUInt64BE(BigInt(16 + body.length), 8);
    }
    return Buffer.concat([hdrb, body]);
  }

  const first = serialize(tree);
  const destinations = new Map();
  let destination = 0;
  for (const box of order) {
    destinations.set(box.off, destination);
    destination += box.typ === 'moov' ? first.length : box.size;
  }
  for (const b of walkChildren(tree)) {
    if (b.typ === 'stco' || b.typ === 'co64') {
      const count = data.readUInt32BE(b.off + b.hdr + 4);
      const stride = b.typ === 'co64' ? 8 : 4;
      if (b.hdr + 8 + count * stride > b.size) throw new Error('Invalid MP4 chunk table');
      for (let i = 0; i < count; i++) {
        const position = b.off + b.hdr + 8 + i * stride;
        const old = stride === 8 ? Number(data.readBigUInt64BE(position)) : data.readUInt32BE(position);
        if (relocate) {
          const updated = relocate(old, first.length);
          if (stride === 8) data.writeBigUInt64BE(BigInt(updated), position);
          else data.writeUInt32BE(updated, position);
          continue;
        }
        const source = top.find(box => old >= box.off && old < box.off + box.size);
        if (!Number.isSafeInteger(old) || !source) throw new Error('Invalid MP4 chunk offset');
        const updated = old + destinations.get(source.off) - source.off;
        if (stride === 8) data.writeBigUInt64BE(BigInt(updated), position);
        else data.writeUInt32BE(updated, position);
      }
    }
  }

  return serialize(tree);
}

function mp4TrackInfo(data, top, total) {
  const getBox = (boxes, type) => (boxes || []).find(box => box.typ === type);
  function* walkBoxes(boxes) {
    for (const box of boxes) { if (box.children) yield* walkBoxes(box.children); yield box; }
  }
  if (top.some(box => box.typ === 'moof')) throw new Error('Fragmented MP4 is not supported');
  const stbls = Array.from(walkBoxes(top)).filter(b => b.typ === 'stbl');
  const trackInfo = [];
  let sampleBudget = 0;
  for (const stbl of stbls) {
    const stsz = getBox(stbl.children, 'stsz');
    const stco = getBox(stbl.children, 'stco') || getBox(stbl.children, 'co64');
    const stsc = getBox(stbl.children, 'stsc');
    const senc = getBox(stbl.children, 'senc');
    const stsd = getBox(stbl.children, 'stsd');
    let encrypted = false;
    if (stsd) {
      let cursor = stsd.off + 16;
      const count = data.readUInt32BE(stsd.off + 12);
      for (let i = 0; i < count; i++) {
        if (cursor + 8 > stsd.off + stsd.size) throw new Error('Truncated MP4 sample description');
        const size = data.readUInt32BE(cursor);
        if (size < 8 || cursor + size > stsd.off + stsd.size) throw new Error('Invalid MP4 sample description');
        const type = data.toString('latin1', cursor + 4, cursor + 8);
        encrypted ||= type === 'encv' || type === 'enca';
        cursor += size;
      }
    }
    if (encrypted && (!stsz || !stco || !stsc || !senc)) throw new Error('Unsupported encrypted MP4 track layout');
    if (!stsz || !stco || !stsc) continue;

    const ss = data.readUInt32BE(stsz.off + 12);
    const n = data.readUInt32BE(stsz.off + 16);
    sampleBudget += n;
    if (sampleBudget > 100000) throw new Error('MP4 sample count exceeds budget');
    if (n > 100000 || (ss === 0 && 20 + n * 4 > stsz.size)) throw new Error('Invalid MP4 sample sizes');
    let sizes = [];
    if (ss === 0) {
      for (let i = 0; i < n; i++) {
        sizes.push(data.readUInt32BE(stsz.off + 20 + i * 4));
      }
    } else {
      sizes = new Array(n).fill(ss);
    }

    const nc = data.readUInt32BE(stco.off + 12);
    const chunkStride = stco.typ === 'co64' ? 8 : 4;
    if (16 + nc * chunkStride > stco.size) throw new Error('Invalid MP4 chunk offsets');
    const chunkOffs = [];
    for (let i = 0; i < nc; i++) {
      const position = stco.off + 16 + i * chunkStride;
      const offset = chunkStride === 8 ? Number(data.readBigUInt64BE(position)) : data.readUInt32BE(position);
      if (!Number.isSafeInteger(offset)) throw new Error('Unsafe MP4 chunk offset');
      chunkOffs.push(offset);
    }

    const ns = data.readUInt32BE(stsc.off + 12);
    if (16 + ns * 12 > stsc.size) throw new Error('Invalid MP4 sample-to-chunk table');
    const stscTab = [];
    for (let i = 0; i < ns; i++) {
      stscTab.push([
        data.readUInt32BE(stsc.off + 16 + i * 12),
        data.readUInt32BE(stsc.off + 20 + i * 12),
        data.readUInt32BE(stsc.off + 24 + i * 12),
      ]);
    }

    const ivs = [];
    if (senc) {
      const sc = data.readUInt32BE(senc.off + 12);
      if (data.readUInt32BE(senc.off + 8) !== 0 || sc !== n || senc.size !== 16 + sc * 8) {
        throw new Error('Unsupported CENC encryption layout (requires full samples and 8-byte IVs)');
      }
      for (let i = 0; i < sc; i++) {
        ivs.push(data.subarray(senc.off + 16 + i * 8, senc.off + 24 + i * 8));
      }
    }

    if (!senc && stbl.children.some(box => ['saio', 'saiz'].includes(box.typ))) throw new Error('Unsupported external CENC auxiliary data');
    if (n > 0 && (!stscTab.length || stscTab[0][0] !== 1)) throw new Error('Invalid first MP4 chunk');
    for (let i = 0; i < stscTab.length; i++) {
      const [first, samples] = stscTab[i];
      if (first < 1 || first > nc || samples < 1 || samples > n || (i && first <= stscTab[i - 1][0])) throw new Error('Invalid MP4 chunk mapping');
    }
    const chunkSpc = {};
    for (let i = 0; i < stscTab.length; i++) {
      const fc = stscTab[i][0];
      const spc = stscTab[i][1];
      const nxt = (i + 1 < stscTab.length) ? stscTab[i + 1][0] : (nc + 1);
      for (let ci = fc - 1; ci < nxt - 1; ci++) {
        chunkSpc[ci] = spc;
      }
    }

    const sampleOffs = [];
    let si = 0;
    for (let ci = 0; ci < nc; ci++) {
      let off = chunkOffs[ci];
      const spc = chunkSpc[ci] || 1;
      for (let s = 0; s < spc; s++) {
        if (si >= n) break;
        sampleOffs.push(off);
        off += sizes[si];
        si++;
      }
    }

    if (si !== n) throw new Error('MP4 sample-to-chunk count mismatch');
    trackInfo.push({ sizes, offs: sampleOffs, ivs, stco, encrypted });
  }

  return trackInfo;
}

function hasSampleEncryption(boxes) {
  return boxes.some(box => box.typ === 'senc' || (box.children && hasSampleEncryption(box.children)));
}

/**
 * 解密 CENC-AES-CTR 加密的 MP4（内存版）
 * 输入一个完整的加密 MP4 Buffer，返回解密并重建过 moov 的 Buffer。
 * 输入保持不变；整集兼容路径使用独立工作缓冲。
 */
function decryptMp4Buffer(input, key) {
  const data = Buffer.from(input);
  const total = data.length;
  const top = parseBoxes(data, 0, total);
  const moov = top.find(b => b.typ === 'moov');
  if (!moov) throw new Error('no moov box found in MP4');

  function getBox(boxes, typ) {
    return (boxes || []).find(b => b.typ === typ);
  }

  function* walkBoxes(boxes) {
    for (const b of boxes) {
      if (b.children) {
        for (const x of walkBoxes(b.children)) yield x;
      }
      yield b;
    }
  }

  const trackInfo = mp4TrackInfo(data, top, total);
  if ((hasSampleEncryption(top) || trackInfo.some(track => track.encrypted || track.ivs.length)) && (!Buffer.isBuffer(key) || key.length !== 16)) {
    throw new Error('Invalid CENC key');
  }

  for (const ti of trackInfo) {
    for (let i = 0; i < ti.offs.length; i++) {
      const off = ti.offs[i];
      const sz = ti.sizes[i];
      if (off + sz > total) throw new Error('MP4 sample exceeds file bounds');
      if (i < ti.ivs.length) {
        const nonce = ti.ivs[i].subarray(0, 8);
        const cipher = data.subarray(off, off + sz);
        const plain = decryptSample(key, nonce, cipher);
        plain.copy(data, off);
      }
    }
  }

  const order = [...top];
  const firstMedia = order.findIndex(box => box.typ === 'mdat');
  if (firstMedia >= 0 && order.indexOf(moov) > firstMedia) {
    order.splice(order.indexOf(moov), 1);
    order.splice(firstMedia, 0, moov);
  }
  const newMoov = rebuildMoov(data, moov.off, moov.size, top, order);
  const out = order.map(box => box.typ === 'moov'
    ? newMoov : data.subarray(box.off, box.off + box.size));
  const finalBuf = Buffer.concat(out);
  logger.info('HongguoDecrypt', `全量 MP4 CENC 解密与容器重写完成: 输入=${total} 字节, 输出=${finalBuf.length} 字节`);

  return finalBuf;
}

function createMp4StreamingPlan(metadata, boxes, total) {
  if (boxes.some(box => box.typ === 'moof')) throw new Error('Fragmented MP4 is not supported');
  const localBoxes = parseBoxes(metadata, 0, metadata.length);
  const moov = boxes.find(box => box.typ === 'moov');
  const order = boxes.filter(box => box !== moov);
  const firstMedia = order.findIndex(box => box.typ === 'mdat');
  if (!moov || firstMedia < 0) throw new Error('MP4 requires moov and mdat');
  order.splice(firstMedia, 0, moov);
  const tracks = mp4TrackInfo(metadata, localBoxes, total);
  const relocate = (offset, moovSize) => {
    if (!Number.isSafeInteger(offset)) throw new Error('Unsafe MP4 offset');
    let destination = 0;
    for (const box of order) {
      if (box.typ !== 'moov' && offset >= box.off && offset < box.off + box.size) return destination + offset - box.off;
      destination += box.typ === 'moov' ? moovSize : box.size;
    }
    throw new Error('MP4 offset outside media');
  };
  const rebuilt = rebuildMoov(metadata, 0, metadata.length, localBoxes, localBoxes, relocate);
  let size = 0;
  const segments = order.map(box => {
    const segment = { start: size, size: box.typ === 'moov' ? rebuilt.length : box.size,
      ...(box.typ === 'moov' ? { buffer: rebuilt } : { remote: box.off }) };
    size += segment.size;
    return segment;
  });
  const samples = tracks.flatMap(track => track.ivs.map((iv, index) => ({ offset: track.offs[index], size: track.sizes[index], iv })))
    .sort((a, b) => a.offset - b.offset);
  if (samples.length > 100000) throw new Error('MP4 sample count exceeds streaming budget');
  for (const sample of samples) if (!Number.isSafeInteger(sample.offset) || sample.offset + sample.size > total) throw new Error('Invalid encrypted MP4 sample');
  return { size, segments, samples, encrypted: hasSampleEncryption(localBoxes) || tracks.some(track => track.encrypted || track.ivs.length) };
}

function assertUnencryptedMp4(data) {
  const boxes = parseBoxes(data, 0, data.length);
  if (!boxes.some(box => box.typ === 'moov') || !boxes.some(box => box.typ === 'mdat')) throw new Error('MP4 requires moov and mdat');
  if (hasSampleEncryption(boxes) || mp4TrackInfo(data, boxes, data.length).some(track => track.encrypted || track.ivs.length)) {
    throw new Error('Invalid CENC key');
  }
}

/**
 * 解密 MP4 文件并保存
 */
function decryptMp4File(srcPath, dstPath, key) {
  const data = fs.readFileSync(srcPath);
  const finalBuf = decryptMp4Buffer(data, key);
  fs.writeFileSync(dstPath, finalBuf);
}

module.exports = {
  resolveSeriesId,
  fetchEpisodeList,
  fetchEpisodeListFromWeb,
  fetchEpisodeListFromDirectory,
  fetchPlayUrlSingle,
  fetchPlayUrlFromWeb,
  deriveKey,
  decryptMp4File,
  decryptMp4Buffer,
  createMp4StreamingPlan,
  assertUnencryptedMp4,
  VIDEO_REFERER,
  UA,
  WEB_UA,
  WEB_REFERER,
  markWebMediaFailure,
};
