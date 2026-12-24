const { signedMetadataRequest, parseSearchInteger, requestJson } = require('./app-source');
const { cleanTitle, appCover } = require('./hongguo-app-search');

const SITE = 'https://hongguoduanju.com';
const CATEGORY_API = '/reading/distribution/category/landpage/v/';
const RANK_API = '/reading/bookapi/bookmall/cell/change/v';
const CATEGORIES = { 'real-drama': ['default', 'short_play'], 'comic-drama': ['comic_series', 'comic_series'], 'ai-drama': ['ai_series', 'ai_series'] };
const RANKS = { 'hot-drama': ['all', 'ranklist_hot_play_sc'], 'hot-real-drama': ['human', 'human_hot_play'],
  'hot-comic-drama': ['comic_series_rank', 'comic_series_hot_play'], 'hot-ai-drama': ['ai_playlet', 'ai_playlet_hot_play'] };
const TIMEOUT_MS = 10000, CACHE_MS = 120000, MAX_SESSIONS = 32, MAX_PAGES = 8;
/** 会话静默重建上限：pg 超过该值+1 时不再自动补拉（重建约 pg×600ms，深页代价过高） */
const REBUILD_MAX = 10;
const sessions = new Map();
const appError = (message, code = 'APP_SCHEMA') => Object.assign(new Error(message), { code });
const fail = (error, sourceUrl) => ({ success: false, error: `${error.message}，可重试或切换官网`, code: error.code || 'APP_NETWORK', sourceUrl });

/** 分类筛选维度白名单（= 请求体 select_items 的键，排除主分类 genre 与题材 theme 单列）。
 *  值取自服务端 selector_rows 下发的 selector_item_id，格式随维度可能不同（cate_N / 数字等），
 *  因此仅做字符集白名单校验，不做格式强约束。 */
const FILTER_KEYS = new Set(['sort', 'category_dim_role', 'category_dim_epoch', 'gender', 'online_time', 'creation_status']);
const FILTER_VALUE_RE = /^[A-Za-z0-9_-]{1,40}$/;

/** 清洗外部传入的筛选组合：仅白名单键、非空、字符集合法；返回稳定序对象（用于缓存键）。 */
function sanitizeFilters(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const key of [...FILTER_KEYS].sort()) {
    const value = raw[key];
    if (value === undefined || value === null || value === '') continue;
    const v = String(value);
    if (!FILTER_VALUE_RE.test(v)) continue;
    out[key] = v;
  }
  return out;
}

/** 筛选组合的缓存键片段（键已稳定序） */
function filtersKey(filters) {
  return Object.entries(filters).map(([k, v]) => `${k}=${v}`).join('&') || '-';
}

/** 响应 selector_rows 中纳入 UI 的维度（未知 type 丢弃，防协议变化撑爆响应） */
const PANEL_TYPES = new Set(['sort', 'category_dim_theme', 'category_dim_role', 'category_dim_epoch', 'gender', 'online_time', 'creation_status']);

function discard(key, state) {
  for (const request of state.pending.values()) request.controller.abort();
  sessions.delete(key);
}

function catalogCover(value) {
  const compatible = appCover(value);
  try {
    const url = new URL(value);
    if (!/\.heic$/i.test(url.pathname)) return compatible;
    if (!['http:', 'https:'].includes(url.protocol) || !/(^|\.)(fqnovelpic\.com|byteimg\.com)$/i.test(url.hostname) ||
        !url.pathname.startsWith('/novel-pic/') || !url.pathname.includes('~')) return '';
    // Verified public JPEG object variant (aston314/hongguo-tv); do not reuse HEIC signatures.
    return `https://p3-novel.byteimg.com${url.pathname.split('~', 1)[0]}~tplv-shrink:640:0.image`;
  } catch (_) { return compatible; }
}

/**
 * 原始 video_data 行 → 目录/榜单卡片列表（按 raw 行序去重、过滤无效项）。
 * @param {Array} rows - App 协议返回的原始 video_data 行
 * @param {number[]} contentTypes - 允许通过的内容类型（content_type 白名单）
 * @param {number|null} [rankBase=null] - 榜单页排名基数（(page-1)*每页条数）；null 表示非榜单场景不计算排名
 * @returns {Array<{series_id: string, series_title: string, cover: string, episode_count: number,
 *   description: string, tags: string[], rec_text: string, score: string, rank?: number,
 *   completion_status: string, source: string, url: string}>}
 */
function cards(rows, contentTypes, rankBase = null) {
  const seen = new Set();
  return rows.flatMap((video, idx) => {
    const rawId = video?.series_id;
    if (typeof rawId === 'number' && !Number.isSafeInteger(rawId)) return [];
    const id = String(rawId || ''), title = cleanTitle(video?.title || video?.series_title || video?.series_name);
    if (!/^\d{1,30}$/.test(id) || !title || seen.has(id) || !contentTypes.includes(Number(video.content_type))) return [];
    seen.add(id);
    const tags = Array.isArray(video.sub_title_list) ? video.sub_title_list.map(item => cleanTitle(item?.content)).filter(Boolean).slice(0, 4) : [];
    return [{ series_id: id, series_title: title, cover: catalogCover(video.cover), episode_count: parseSearchInteger(video.episode_cnt) || 0,
      description: cleanTitle(video.video_desc || video.series_intro), tags,
      rec_text: cleanTitle(video.rec_text || ''), score: String(video.score || ''),
      ...(rankBase !== null ? { rank: rankBase + idx + 1 } : {}),
      completion_status: 'unknown',
      source: 'hongguo', url: `${SITE}/detail?series_id=${id}` }];
  });
}

function parsePage(payload, category, genre, page, cursor, state, sourceUrl) {
  if (!payload || typeof payload !== 'object' || !Object.hasOwn(payload, 'code')) throw appError('App 目录返回异常数据');
  if (Number(payload.code) !== 0) throw appError('App 目录服务暂不可用', 'APP_BUSINESS');
  const data = payload.data;
  if (!data || typeof data !== 'object') throw appError('App 目录缺少列表数据');
  const ranking = RANKS[category], view = data.cell_view;
  let rows, genres = state.genres, filterGroups = state.filterGroups;
  if (ranking) {
    if (!Array.isArray(view?.cell_data)) throw appError('App 榜单结构异常');
    const selected = view.cell_selector?.outer_row?.items?.find(item => item.is_selected === true);
    const child = selected?.sub_cell_selector?.outer_row?.items?.find(item => item.is_selected === true);
    if (selected && (selected.selector_item_id !== ranking[0] || child?.selector_item_id !== ranking[1])) throw appError('App 返回了其他榜单');
    rows = view.cell_data.flatMap(cell => Array.isArray(cell?.video_data) ? cell.video_data : cell?.video_data ? [cell.video_data] : []);
    if (!rows.length && view.cell_data.some(cell => cell?.ugc_user_data?.length)) throw appError('App 返回了演员榜，未作为短剧展示');
  } else {
    if (!Array.isArray(data.video_data)) throw appError('App 分类结构异常');
    rows = data.video_data;
    if (Array.isArray(data.selector_rows) && (page === 1 || data.selector_rows.length)) {
      // 全维度选择面板：每行 type + items[{selector_item_id, show_name, is_selected}]，
      // 选项动态下发，UI 不硬编码（此前只读 theme 行，其余维度全部丢弃）
      const panel = {};
      for (const row of data.selector_rows) {
        const type = String(row?.type || '');
        if (!PANEL_TYPES.has(type) || !Array.isArray(row?.items)) continue;
        const options = [];
        let selected = null;
        for (const item of row.items) {
          const id = String(item?.selector_item_id || '');
          const label = cleanTitle(item?.show_name);
          if (!id || !label) continue;
          if (item?.is_selected === true) selected = id;
          options.push({ id, label });
        }
        if (options.length) panel[type] = { type, options, selected };
      }
      filterGroups = Object.values(panel);
      const themes = panel.category_dim_theme;
      const seen = new Set();
      genres = (themes ? themes.options : [])
        .filter(o => /^cate_\d{1,8}$/.test(o.id) && !seen.has(o.id) && (seen.add(o.id), true))
        .map(o => ({ slug: o.id, label: o.label }));
      if (genre && !genres.some(item => item.slug === genre)) throw appError('App 题材已变化，请重新加载分类', 'APP_INPUT');
    }
  }
  const liveAction = category === 'real-drama' || category === 'hot-real-drama';
  // 榜单接口每页固定 limit=20，排名按 raw 行序累加；分类列表不计算排名
  const results = ranking
    ? cards(rows, liveAction ? [1] : [1004], (page - 1) * 20)
    : cards(rows, category === 'hot-drama' ? [1, 1004] : liveAction ? [1] : [1004]);
  if (rows.length && !results.length) throw appError('App 目录未返回有效短剧');
  const more = (data.has_more ?? view?.has_more) === true;
  const offset = parseSearchInteger(data.next_offset ?? view?.next_offset);
  const sessionId = data.session_id ?? view?.session_id;
  if (more && (offset === null || offset <= cursor.offset || typeof sessionId !== 'string' || !sessionId || sessionId.length > 4096)) {
    throw appError('App 分页游标无效，请重新加载第 1 页', 'APP_CURSOR');
  }
  return { response: { success: true, results, page, total: 0, totalPages: 0, hasMore: more && page < 50, genres, filterGroups, sourceUrl },
    next: more && page < 50 ? { offset, sessionId } : null };
}

async function browseList(options = {}) {
  const { category = 'real-drama', genre = '', page = 1, forceRefresh = false, catalogScope = 'default', filters: rawFilters } = options || {};
  const filters = sanitizeFilters(rawFilters);
  const pg = parseSearchInteger(page), ranking = RANKS[category];
  const sourceUrl = `${SITE}/${ranking ? 'rank' : 'category'}/${encodeURIComponent(category)}${pg > 1 ? `?page=${pg}` : ''}`;
  if ((!Object.hasOwn(CATEGORIES, category) && !Object.hasOwn(RANKS, category) && category !== 'comic') ||
      !['default', 'browse'].includes(catalogScope) || typeof genre !== 'string' || (genre && (!/^cate_\d{1,8}$/.test(genre) || ranking)) || pg === null || pg < 1 || pg > 50) {
    return fail(appError('App 分类、题材或页码无效', 'APP_INPUT'), sourceUrl);
  }
  if (category === 'comic') return { success: true, results: [], page: 1, total: 0, totalPages: 0, hasMore: false, genres: [], filterGroups: [], sourceUrl,
    unsupported: true, emptyMessage: '漫画属于图文阅读，暂不支持视频播放或下载；请切换「漫剧」或打开官网阅读。' };
  // Recommendation refreshes must not invalidate the discovery page's cursor chain.
  // 筛选组合纳入会话键：不同维度组合各自维护独立游标链，切换筛选不串页
  const key = `${catalogScope}\0${category}\0${genre}\0${filtersKey(filters)}`;
  let state = sessions.get(key);
  if (state && (state.expires <= Date.now() || (forceRefresh && pg === 1 && !state.pending.get(1)?.forceRefresh))) {
    discard(key, state); state = null;
  }
  if (!state) {
    // 会话缺失不再直接判失效：先建新会话，pg>1 时下方静默重建游标链（应用重启 /
    // 闲置过期 / LRU 挤出后，KeepAlive 缓存页继续滚动即可无感续载）
    state = { expires: Date.now() + CACHE_MS, genres: [], filterGroups: [], pages: new Map(), cursors: new Map([[1, { offset: 0, sessionId: '' }]]), pending: new Map() };
    sessions.set(key, state);
    if (sessions.size > MAX_SESSIONS) { const oldest = sessions.keys().next().value; discard(oldest, sessions.get(oldest)); }
  }
  // 静默重建：新会话（仅第 1 页游标）请求深页时，顺序补拉 1..pg-1 重建游标链。
  // 逐页经正常请求通道（缓存/去重/并发合并全复用），中途失败即透传原因（下次
  // 重试从已建游标处续建）；超过上限仍按会话失效处理，由前端整页刷新兜底
  if (pg !== 1 && state.cursors.size <= 1) {
    if (pg > REBUILD_MAX + 1) return fail(appError('App 分页记录已失效，请重新加载第 1 页', 'APP_CURSOR'), sourceUrl);
    for (let p = 1; p < pg; p++) {
      const rebuilt = await browseList({ ...options, page: p, forceRefresh: false });
      if (rebuilt && rebuilt.success === false) return rebuilt;
    }
  }
  if (state.pending.has(pg)) return state.pending.get(pg).promise;
  if (!forceRefresh && state.pages.has(pg)) {
    // 缓存命中同样滑动续期：持续浏览即会话不衰减（部分页在上游 TTL 内仍然有效）
    state.expires = Date.now() + CACHE_MS;
    return state.pages.get(pg);
  }
  const cursor = state.cursors.get(pg);
  if (!cursor) return fail(appError('App 尚无这一页的游标，请逐页浏览或重新加载第 1 页', 'APP_CURSOR'), sourceUrl);
  if (forceRefresh) {
    for (const cachedPage of state.pages.keys()) if (cachedPage >= pg) state.pages.delete(cachedPage);
    for (const cursorPage of state.cursors.keys()) if (cursorPage > pg) state.cursors.delete(cursorPage);
    for (const [pendingPage, request] of state.pending) if (pendingPage > pg) {
      state.pending.delete(pendingPage); request.controller.abort();
    }
  }
  const controller = new AbortController(), deadline = Date.now() + TIMEOUT_MS;
  let timer, abort;
  const timeout = new Promise((_, reject) => {
    abort = () => reject(appError('App 目录请求已取消', 'APP_CANCELLED'));
    controller.signal.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => { reject(appError('App 目录加载超时', 'APP_TIMEOUT')); controller.abort(); }, TIMEOUT_MS);
  });
  const task = Promise.resolve().then(async () => {
    if (controller.signal.aborted) throw appError('App 目录请求已取消', 'APP_CANCELLED');
    let values = {}, body = null;
    if (ranking) {
      values = { tab_type: pg === 1 ? '26' : '18', client_req_type: '2', client_template: '2', background_selected_items: '',
        category_id: '0', limit: '20', cell_sub_id: '0', gender: '2', cell_id: '7470092475068071998', selected_items: ranking[0],
        sub_selected_items: ranking[1], panel_selected_items: '', offset: String(cursor.offset), session_id: cursor.sessionId, filter_ids: '', unlimited_selector_change_type: '0' };
    } else {
      body = { filter_ids: '', req_scene: CATEGORIES[category][0], offset: cursor.offset, need_selector_panel: pg === 1, limit: 30,
        select_items: { genre: [CATEGORIES[category][1]], sort: [filters.sort || 'hot_score'], category_dim_theme: genre ? [genre] : [],
          category_dim_role: filters.category_dim_role ? [filters.category_dim_role] : [], category_dim_epoch: filters.category_dim_epoch ? [filters.category_dim_epoch] : [],
          gender: filters.gender ? [filters.gender] : [], online_time: filters.online_time ? [filters.online_time] : [], creation_status: filters.creation_status ? [filters.creation_status] : [] },
        session_id: cursor.sessionId, req_type: pg === 1 ? 'default' : 'only_content', client_req_type: 3 };
    }
    const signed = signedMetadataRequest(ranking ? RANK_API : CATEGORY_API, values, body);
    const payload = await requestJson(signed.url, { method: ranking ? 'GET' : 'POST', headers: signed.headers, data: signed.body }, deadline, controller.signal);
    const parsed = parsePage(payload, category, genre, pg, cursor, state, sourceUrl);
    if (sessions.get(key) === state && !controller.signal.aborted) {
      // 滑动续期（方案 A）：每次成功取页刷新过期时间，持续浏览的会话不再闲置过期
      state.expires = Date.now() + CACHE_MS;
      state.genres = parsed.response.genres;
      state.filterGroups = parsed.response.filterGroups;
      state.pages.set(pg, parsed.response);
      if (state.pages.size > MAX_PAGES) state.pages.delete([...state.pages.keys()].find(cachedPage => cachedPage !== 1));
      if (parsed.next) state.cursors.set(pg + 1, parsed.next);
      else state.cursors.delete(pg + 1);
    }
    return parsed.response;
  });
  const promise = Promise.race([task, timeout]).catch(error => fail(error.code?.startsWith('APP_') ? error
    : appError(/TIMEOUT|ETIMEDOUT|ECONNABORTED/.test(error.code || '') ? 'App 目录加载超时' : 'App 目录网络请求失败',
      /TIMEOUT|ETIMEDOUT|ECONNABORTED/.test(error.code || '') ? 'APP_TIMEOUT' : 'APP_NETWORK'), sourceUrl))
    .finally(() => {
      clearTimeout(timer); controller.signal.removeEventListener('abort', abort);
      if (state.pending.get(pg)?.promise === promise) state.pending.delete(pg);
    });
  state.pending.set(pg, { promise, controller, forceRefresh });
  return promise;
}

module.exports = { browseList, catalogCover };
