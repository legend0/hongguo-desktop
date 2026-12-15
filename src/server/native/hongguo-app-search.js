// Registered, signed App search; the caller chooses website/new-release fallback.
const { signedSearchRequest, parseSearchInteger, requestJson } = require('./app-source');
const { getPlaybackDevice } = require('./playback-device');

// 任务 105 移植 zfdang #133：搜索 tab 29（短剧专用，7.3.9.32 载体）为主，
// tab 11（旧载体）兜底——上游响应可能只含其一
const SEARCH_TAB = 29;
const FALLBACK_SEARCH_TAB = 11;
const DEFAULT_TIMEOUT_MS = 8000;

function appError(message, code) {
  return Object.assign(new Error(message), { code });
}

function cleanTitle(value) {
  return String(value || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();
}

function appCover(value) {
  const url = String(value || '').trim();
  if (!/^https?:\/\//i.test(url)) return '';
  if (!/\.heic(?:\?|$)/i.test(url)) return url;
  // HEIC 封面 → 公开 JPEG 改写（对照 zfdang cover.js / N3urda 0.16.35 起上游封面全面 HEIC 化）：
  // 同域名换模板会破坏 x-signature（403 实测），p3-novel.byteimg.com 免签名 + tplv-shrink 模板可用
  try {
    const u = new URL(url);
    if (/(^|\.)(fqnovelpic\.com|byteimg\.com)$/i.test(u.hostname) &&
        u.pathname.startsWith('/novel-pic/') && u.pathname.includes('~')) {
      return `https://p3-novel.byteimg.com${u.pathname.split('~', 1)[0]}~tplv-shrink:640:0.image`;
    }
  } catch (_) { /* 非 URL 结构保持置空 */ }
  return '';
}

async function defaultRequest(signed, deadline) {
  const remaining = Math.max(1, deadline - Date.now());
  try {
    return await requestJson(signed.url, { method: 'GET', headers: signed.headers }, deadline, AbortSignal.timeout(remaining));
  } catch (error) {
    const code = error.code === 'ETIMEDOUT' || error.name === 'AbortError' || error.name === 'TimeoutError' ? 'APP_TIMEOUT'
      : /未返回有效数据|空响应/i.test(error.message) ? 'APP_EMPTY'
      : error.code || 'APP_NETWORK';
    throw appError(code === 'APP_TIMEOUT' ? 'App 搜索超时' : 'App 搜索暂不可用', code);
  }
}

// video_detail 子对象（2026-12 上游迁移）：series_intro/episode_right_text 等
// 剧集级字段已从 video 顶层移入 video.video_detail；category_schema 为 JSON 字符串
function detailOf(video) {
  const d = video?.video_detail;
  return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
}

/** category_schema（JSON 字符串 [{category_id,name,schema}]）→ 标签名数组 */
function schemaTags(value) {
  try {
    const list = typeof value === 'string' ? JSON.parse(value) : Array.isArray(value) ? value : [];
    return (Array.isArray(list) ? list : [])
      .map((item) => cleanTitle(typeof item === 'string' ? item : item?.name || ''))
      .filter(Boolean);
  } catch (_) { return []; }
}

/** "共1000集" 形态的集数文案 → 数字 */
function rightTextCount(value) {
  const match = String(value || '').match(/(\d+)\s*集/);
  return match ? Number(match[1]) : 0;
}

/** 不可播合集（移植 zfdang #133）：content_type=1003 合集聚合页或 album_info 无 vid——
 *  其 series_id 非 drama 详情 id，点击必 404 */
function isUnplayableAlbum(video) {
  return Number(video?.content_type) === 1003 || (Boolean(video?.album_info) && !String(video?.vid || '').trim());
}

function findPlayableVideo(cell) {
  return (Array.isArray(cell?.video_data) ? cell.video_data : [])
    .find(item => /^\d{1,30}$/.test(String(item?.series_id || '')));
}

/** cell 候选提取（移植 zfdang #133）：顶层 video_data 正剧 cell + 嵌套系列剧子 cell
 *  （lynx_data.cell_data JSON 字符串，同系列第二季/第三季在嵌套结构里） */
function extractCellCandidates(cell) {
  const candidates = [];
  const topVideo = findPlayableVideo(cell);
  if (topVideo) candidates.push({ cell, video: topVideo });
  let nestedData = cell?.lynx_data;
  if (typeof nestedData === 'string') {
    try {
      nestedData = JSON.parse(nestedData);
    } catch (_) {
      nestedData = null;
    }
  }
  const subCells = Array.isArray(nestedData?.cell_data)
    ? nestedData.cell_data
    : (Array.isArray(cell?.cell_data) ? cell.cell_data : []);
  for (const subCell of subCells) {
    const subVideo = findPlayableVideo(subCell);
    if (subVideo) candidates.push({ cell: subCell, video: subVideo });
  }
  return candidates;
}

function parseSearchPayload(payload, { page = 1, keyword = '' } = {}) {
  page = parseSearchInteger(page);
  if (page === null || page < 1 || page > 50) throw appError('App 搜索页码需为 1 至 50 的整数', 'APP_INPUT');
  if (!payload || typeof payload !== 'object') throw appError('App 搜索返回空响应', 'APP_EMPTY');
  if (Number(payload.code ?? 0) !== 0) throw appError('App 搜索返回业务错误', 'APP_BUSINESS');
  const tabs = Array.isArray(payload.search_tabs) ? payload.search_tabs : payload.data?.search_tabs;
  if (!Array.isArray(tabs)) throw appError('App 搜索数据结构异常', 'APP_SCHEMA');
  const tab = tabs.find(item => Number(item?.tab_type) === SEARCH_TAB)
    || tabs.find(item => Number(item?.tab_type) === FALLBACK_SEARCH_TAB);
  if (!tab) throw appError('App 搜索暂未返回短剧结果', 'APP_TAB_MISSING');
  const seen = new Set(), results = [];
  for (const cell of Array.isArray(tab.data) ? tab.data : []) {
    // 嵌套候选（顶层正剧 + lynx_data 系列剧子 cell）；不可播合集整体跳过（任务 105）
    for (const { cell: srcCell, video } of extractCellCandidates(cell)) {
      if (isUnplayableAlbum(video)) continue;
      const detail = detailOf(video);
      const seriesId = String(video.series_id);
      // alias_name 标题提升（移植 zfdang #133）：高亮别名以基础名开头时用别名——
      // 《持械入宋》→《持械入宋：第一季》，同季聚合按标题解析直接受益
      const baseTitle = cleanTitle(srcCell?.search_high_light?.title?.text || video.title || srcCell?.cell_name || '');
      const aliasTitle = cleanTitle(srcCell?.search_high_light?.alias_name?.text || video?.alias_name || '');
      const title = baseTitle && aliasTitle && aliasTitle.startsWith(baseTitle) ? aliasTitle : baseTitle;
      if (!title || seen.has(seriesId)) continue;
      seen.add(seriesId);
      const intro = cleanTitle(video?.series_intro || detail?.series_intro || video?.video_desc || srcCell?.series_intro || '');
      const tags = (Array.isArray(video?.tags) ? video.tags : Array.isArray(video?.category_list) ? video.category_list : schemaTags(video?.category_schema));
      results.push({
        series_id: seriesId,
        series_title: title,
        cover: appCover(video?.cover),
        episode_count: Number(video?.episode_cnt ?? video?.episode_count ?? 0)
          || Number(detail?.episode_cnt ?? 0) || rightTextCount(detail?.episode_right_text) || 0,
        description: intro,
        // 分类标签（category_list / tags 优先，category_schema JSON 兜底；取 name 类字段，最多 4 个）——搜索页行式 tag 展示用
        tags: tags
          .flatMap(item => [cleanTitle(typeof item === 'string' ? item : item?.name || item?.tag_name || item?.title || '')])
          .filter(Boolean)
          .filter((t, i, arr) => arr.indexOf(t) === i)
          .slice(0, 4),
        source: 'hongguo',
        url: `https://hongguoduanju.com/detail?series_id=${seriesId}`,
      });
    }
    // subscribe_items 结构（2026-12 上游新增）：系列剧/其他版本/预约未上线季等剧集条目
    // （item_id_str 即 series_id，无正片数据）。预约未上线剧（如「预计1月上线」）的
    // 官网详情页与 App 目录均 404，点击必然报错——排除之，仅收录已上线条目
    for (const sub of Array.isArray(cell?.subscribe_items) ? cell.subscribe_items : []) {
      const seriesId = String(sub?.item_id_str || sub?.item_id || '');
      if (!/^\d{1,30}$/.test(seriesId)) continue;
      const subInfo = cleanTitle(sub?.sub_info || '');
      if (Number(sub?.item_type) === 14 || /预计|未上线|预约/.test(subInfo)) continue;
      const title = cleanTitle(sub?.search_highlight?.name?.text || sub?.name || '');
      if (!title || seen.has(seriesId)) continue;
      seen.add(seriesId);
      const subTitles = (Array.isArray(sub?.sub_title_list) ? sub.sub_title_list : [])
        .map(x => cleanTitle(typeof x === 'string' ? x : x?.content || ''))
        .filter(Boolean);
      results.push({
        series_id: seriesId,
        series_title: title,
        cover: appCover(sub?.cover),
        episode_count: 0,
        description: cleanTitle(sub?.sub_info || subTitles.find(t => /预约|预计|上线/.test(t)) || ''),
        tags: subTitles.filter(t => !/预约|预计|上线/.test(t)).slice(0, 4),
        source: 'hongguo',
        url: `https://hongguoduanju.com/detail?series_id=${seriesId}`,
      });
    }
  }
  const hasMore = results.length > 0 && tab.has_more === true && page < 50;
  return {
    success: true,
    results,
    page,
    total: 0,
    totalPages: 0,
    hasMore,
    nextPage: hasMore ? page + 1 : null,
    channel: 'app',
    cursor: {
      search_id: String(tab.search_id || ''),
      passback: String(tab.passback || ''),
      next_offset: parseSearchInteger(tab.next_offset),
    },
  };
}

async function searchApp(keyword, { page = 1, cursor = null, deadline = 0, request = defaultRequest } = {}) {
  const kw = cleanTitle(keyword);
  if (!kw || kw.length > 80) throw appError('App 搜索词无效', 'APP_INPUT');
  const pg = parseSearchInteger(page);
  if (pg === null || pg < 1 || pg > 50) throw appError('App 搜索页码需为 1 至 50 的整数', 'APP_INPUT');
  if (pg > 1 && !cursor?.search_id && !cursor?.passback && parseSearchInteger(cursor?.next_offset) === null) {
    throw appError('App 搜索游标已失效，请重新搜索', 'APP_CURSOR');
  }
  const budget = Number(deadline) > 0 ? deadline : Date.now() + DEFAULT_TIMEOUT_MS;
  if (budget <= Date.now()) throw appError('App 搜索超时', 'APP_TIMEOUT');
  const identity = await getPlaybackDevice(requestJson);
  if (budget <= Date.now()) throw appError('App 搜索超时', 'APP_TIMEOUT');
  const signed = signedSearchRequest({ keyword: kw, page: pg, cursor, identity });
  const payload = await request(signed, budget);
  return parseSearchPayload(payload, { page: pg, keyword: kw });
}

module.exports = { searchApp, parseSearchPayload, cleanTitle, appCover, DEFAULT_TIMEOUT_MS };
