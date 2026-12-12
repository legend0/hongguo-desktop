// SPDX-License-Identifier: GPL-3.0-only
const hg = require('../native/hongguo');
const hgSearch = require('../native/hongguo-search');
const hgAppSearch = require('../native/hongguo-app-search');
const hgCatalog = require('../native/hongguo-app-catalog');
const hgActor = require('../native/hongguo-actor');
const hgSniff = require('../native/hongguo-web-sniff');
const hgWebList = require('../native/hongguo-web-list');
const hongguoWebDetail = require('../native/hongguo-web-detail');
const hongguoWebSuggest = require('../native/hongguo-web-suggest');
const appSource = require('../native/app-source');
const logger = require('./logger');

/**
 * 竞速辅助（任务 97 体验优化）：返回首个 fulfilled 的 promise 值；
 * 全部 rejected 时以最后一个错误 reject。每个 promise 均挂载双臂处理器，
 * 败者后续的 settle 不会产生 unhandled rejection。
 * @param {Array<Promise<{tag: string, value: any}>>} promises - 带通道标签的竞速 promise
 * @returns {Promise<{tag: string, value: any}>}
 */
function firstFulfilled(promises) {
  return new Promise((resolve, reject) => {
    let pending = promises.length;
    let lastErr = null;
    let settled = false;
    for (const p of promises) {
      Promise.resolve(p).then(
        (v) => { if (!settled) { settled = true; resolve(v); } },
        (e) => {
          // App 通道错误带分类信息（APP_CURSOR 等），优先保留供降级分类
          if (e?.fromApp || !lastErr) lastErr = e;
          if (!settled && --pending === 0) { settled = true; reject(lastErr); }
        },
      );
    }
  });
}

/** 竞速 App 侧延迟启动：官网召回质量优先（用户决策），嗅探典型 3.4-5s 完成、
 * App 1.5s 完成——3s 火箭实测导致 App 恒胜（官网语义召回全被丢弃），6s 让嗅探稳赢；
 * 嗅探失效时 App 于 6s+1.5s≈7.5s 接管（原串行最坏 16.5s） */
const HEDGE_STAGGER_MS = 6000;

class DramaService {
  constructor() {
    this.searchSessions = new Map();
    // 任务 63 风暴治理：短剧详情/分类列表的短 TTL 结果缓存 + 并发在途共享
    // （StrictMode 双挂载/双击会让同一请求连发两轮，直接放大上游请求量）
    /** @type {Map<string, {data: object, expires: number}>} 详情结果缓存（30s TTL） */
    this.detailCache = new Map();
    /** @type {Map<string, Promise<object>>} 详情在途请求（并发去重） */
    this.detailInflight = new Map();
    /** @type {Map<string, {data: object, expires: number}>} 分类列表结果缓存（15s TTL） */
    this.catalogCache = new Map();
    /** @type {Map<string, Promise<object>>} 分类列表在途请求（并发去重） */
    this.catalogInflight = new Map();
    /** 官网直连被 TLS 指纹拦截（444）的冷却期截止时间（任务 97：冷却内跳过直连直接嗅探） */
    this.webDirectDeadUntil = 0;
  }

  /**
   * 写入分类列表缓存并做 LRU 上限（任务 87）：
   * 键为 page|category|genre 组合，空间无界（15s TTL 只影响命中不影响清理），
   * 超出上限淘汰最旧的条目。
   * @param {string} key - 缓存键（page|category|genre）
   * @param {object} data - 目录结果
   * @returns {void}
   */
  setCatalogCache(key, data) {
    this.catalogCache.set(key, { data, expires: Date.now() + 15000 });
    while (this.catalogCache.size > 60) this.catalogCache.delete(this.catalogCache.keys().next().value);
  }

  /**
   * App 端搜索（会话游标管理；竞速/兜底共用，成功日志由调用方按胜者输出）
   * @param {string} cleanKw - 关键词
   * @param {number} page - 页码
   * @param {number} t0 - 请求起始时间（耗时统计）
   * @returns {Promise<object>} App 搜索结果
   */
  async runAppSearch(cleanKw, page, t0) {
    try {
      let session = this.searchSessions.get(cleanKw);
      if (page === 1 || !session || session.expires <= Date.now()) {
        session = { expires: Date.now() + 120000, cursors: new Map() };
        this.searchSessions.delete(cleanKw);
        this.searchSessions.set(cleanKw, session);
        if (this.searchSessions.size > 30) this.searchSessions.delete(this.searchSessions.keys().next().value);
      }
      const appRes = await hgAppSearch.searchApp(cleanKw, { page, cursor: session.cursors.get(page) });
      if (appRes?.hasMore && appRes.cursor) session.cursors.set(page + 1, appRes.cursor);
      return appRes || { results: [], total: 0, page: 1, hasMore: false };
    } catch (e) {
      logger.error('DramaService', `App端搜索失败 keyword="${cleanKw}": ${e.message}`);
      return { results: [], total: 0, page: 1, hasMore: false, error: e.message };
    }
  }

  /**
   * 搜索短剧（三层链路 + 竞速降级：官网直连 → [页面嗅探 ∥ App 延迟 3s 并行]，先成功者胜出）
   */
  async search(keyword, page = 1) {
    if (keyword === undefined || keyword === '') {
      return { results: [], total: 0, page: 1, hasMore: false };
    }
    if (typeof keyword !== 'string' || keyword.trim().length > 80) {
      throw Object.assign(new Error('搜索词需为 1 至 80 字的文本'), { status: 400 });
    }
    page = Number(page);
    if (!Number.isInteger(page) || page < 1 || page > 50) {
      throw Object.assign(new Error('页码需为 1 至 50 的整数'), { status: 400 });
    }
    const cleanKw = keyword.trim();
    if (!cleanKw) return { results: [], total: 0, page, hasMore: false };
    const t0 = Date.now();
    logger.info('DramaService', `开始搜索短剧 keyword="${cleanKw}", page=${page}`);
    // 官网搜索先重试再降级（任务 92/95）：官网接口间歇 503，而 App 端搜索仅标题强相关
    // （"完结"实测仅 6~13 条 vs 官网 97 条全集），会导致详情页同季聚合残缺，优先保官网通道。
    // 单轮 searchHongguo 内部已含 3 次尝试，此处再串 3 轮（共 9 次），503 大概率可恢复。
    // 直连被 444 拦截进入冷却期后跳过直连直接嗅探（同季等高频调用免受固定无效直连损耗）
    let webErr = null;
    if (Date.now() < this.webDirectDeadUntil) {
      webErr = new Error('官网直连 444 冷却中');
      logger.info('DramaService', `官网直连被拦冷却中（至 ${new Date(this.webDirectDeadUntil).toLocaleTimeString()}），直接嗅探 keyword="${cleanKw}"`);
    } else {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 600));
        try {
          const res = await hgSearch.searchHongguo(cleanKw, { page });
          if (res && Array.isArray(res.results) && res.success !== false) {
            logger.info('DramaService', `Web端搜索成功 keyword="${cleanKw}": 返回 ${res.results.length} 部短剧, 耗时 ${Date.now() - t0}ms${attempt > 0 ? `（第 ${attempt + 1} 次尝试）` : ''}`);
            return res;
          }
          webErr = new Error('搜索响应结构异常');
        } catch (e) {
          webErr = e;
          logger.warn('DramaService', `Web端搜索失败（第 ${attempt + 1} 次）keyword="${cleanKw}": ${e.message}`);
          // 4xx/444 属接口级拦截（2026-12 官网搜索 444 反爬），重试无意义：进入冷却并立即降级
          if (e?.fallback) {
            this.webDirectDeadUntil = Date.now() + 10 * 60 * 1000;
            break;
          }
        }
      }
    }
    // 页面嗅探 ∥ App 端竞速（任务 97 体验优化）：嗅探先行，3s 未出结果 App 并行入局，
    // 先成功者胜出——最坏耗时从「嗅探 15s 超时 + App 1.4s」压到约 5s
    if (hgSniff.sniffAvailable()) {
      const runSniff = async () => {
        // 页面内直调优先（任务 99：bdms SDK 劫持 fetch 自动签名，签名环境复用 ~150ms）；
        // 环境未建立/接口变化时降级整页嗅探（页面导航 3-8s），两者同构
        let body;
        const apiPath = `/api/search/result?aid=8662&query=${encodeURIComponent(cleanKw)}&page=${page}`;
        try {
          ({ body } = await hgSniff.sniffApi(apiPath));
        } catch (e) {
          logger.warn('DramaService', `页面内直调失败，降级整页嗅探: ${e.message}`);
          ({ body } = await hgSniff.sniffSearch(cleanKw, page));
        }
        const parsed = hgSearch.parseSearchResponse(JSON.parse(body), { keyword: cleanKw });
        const res = { ...parsed, keyword: cleanKw, channel: 'web-sniff' };
        if (!res.results.length && page === 1) throw new Error('嗅探首页零召回');
        return res;
      };
      const runApp = async () => {
        await new Promise((r) => setTimeout(r, HEDGE_STAGGER_MS));
        return this.runAppSearch(cleanKw, page, t0);
      };
      try {
        const winner = await firstFulfilled([
          runSniff().then((value) => ({ tag: 'sniff', value })),
          runApp().then((value) => ({ tag: 'app', value })),
        ]);
        logger.info('DramaService', `竞速胜出=${winner.tag === 'sniff' ? '嗅探' : 'App'} keyword="${cleanKw}": 返回 ${winner.value.results.length} 部短剧, 耗时 ${Date.now() - t0}ms`);
        return winner.value;
      } catch (e) {
        logger.warn('DramaService', `嗅探+App 竞速均失败 keyword="${cleanKw}": ${e.message}`);
        return { results: [], total: 0, page: 1, hasMore: false, error: e.message };
      }
    }
    logger.warn('DramaService', `Web端搜索重试后仍失败，回退至App端搜索: ${webErr?.message ?? '未知错误'}`);
    return this.runAppSearch(cleanKw, page, t0);
  }

  /**
   * 浏览剧场列表/分类（任务 63：短 TTL 缓存 + 在途共享，吸收重复请求）
   */
  async catalog(options = {}) {
    const page = Number(options.page) || 1;
    const category = options.category || 'hot-drama';
    const genre = options.genre || '';
    const cacheKey = `${page}|${category}|${genre}`;
    const cached = this.catalogCache.get(cacheKey);
    if (cached?.expires > Date.now()) return cached.data;
    if (this.catalogInflight.has(cacheKey)) return this.catalogInflight.get(cacheKey);
    const p = this.fetchCatalog(page, category, genre).finally(() => this.catalogInflight.delete(cacheKey));
    this.catalogInflight.set(cacheKey, p);
    return p;
  }

  /**
   * App 端分类目录拉取（重试退避；竞速/兜底共用，缓存与降级分类由调用方处理）。
   * 上游偶发故障（如 502）自动退避重试 2 次（300/800ms），仅重试瞬态错误
   * （网络异常 / 5xx / 429）；业务码错误（APP_BUSINESS 等）不重试。
   * @param {number} page - 页码
   * @param {string} category - 分类标识
   * @param {string} genre - 题材筛选
   * @param {number} t0 - 请求起始时间（耗时统计）
   * @returns {Promise<object>} browseList 成功结果
   * @throws {Error} 最终失败时抛出（code 标记错误类别）
   */
  async runAppCatalog(page, category, genre, t0) {
    /** 协议层瞬时故障码：可退避重试（网络/超时/上游业务码偶发故障） */
    const TRANSIENT_CODES = ['APP_NETWORK', 'APP_TIMEOUT', 'APP_BUSINESS'];
    /** 瞬态错误判定：协议层 fail 的 code 白名单；无 code 的意外异常（网络层）也视为瞬态 */
    const isTransient = (e) => (e?.code ? TRANSIENT_CODES.includes(e.code) : true);
    /**
     * 协议层 fail 对象（{success:false, error, code, sourceUrl}）→ Error：
     * 透传真实原因，避免笼统的"结构异常"掩盖根因。
     * @param {object} res - browseList 返回的 fail 对象
     * @returns {Error} 带 code 的错误
     */
    const failOf = (res) => {
      const e = new Error(res?.error || 'App目录返回结构异常');
      e.code = res?.code;
      return e;
    };
    /** 重试退避间隔（ms）：首试 + 2 次重试 */
    const RETRY_DELAYS = [300, 800];
    let lastErr = null;

    for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
      try {
        const res = await hgCatalog.browseList({ page, category, genre });
        if (res && res.success !== false && Array.isArray(res.results)) {
          logger.info('DramaService', `成功获取分类短剧: 返回 ${res.results.length} 部短剧, total=${res.total}, 耗时 ${Date.now() - t0}ms`);
          return res;
        }
        // 协议层失败对象（success:false）：真实原因在 res.error/res.code，记录后按码决定是否重试
        lastErr = failOf(res);
        logger.warn('DramaService', `App端目录返回失败(第 ${attempt + 1} 次尝试): code=${lastErr.code || '-'} message=${lastErr.message}`);
      } catch (e) {
        lastErr = e;
        logger.warn('DramaService', `App端目录请求异常(第 ${attempt + 1} 次尝试): ${e.message}`);
      }
      if (attempt < RETRY_DELAYS.length && isTransient(lastErr)) {
        await new Promise((r) => setTimeout(r, RETRY_DELAYS[attempt]));
        continue;
      }
      break;
    }
    throw lastErr ?? new Error('App端目录失败');
  }

  /**
   * 分类列表实际拉取（无去重，供 catalog 包装调用）。
   * Web 页面嗅探 ∥ App 端目录竞速（嗅探先行 3s，先成功者胜出，任务 97 体验优化）。
   * @param {number} page - 页码
   * @param {string} category - 分类标识
   * @param {string} genre - 题材筛选
   * @returns {Promise<object>} 分类列表结果
   * @throws {Error} 非热播分类且 App 目录接口失败时抛出
   */
  async fetchCatalog(page, category, genre) {
    const t0 = Date.now();
    const cacheKey = `${page}|${category}|${genre}`;
    logger.info('DramaService', `获取分类短剧列表 category=${category}, genre="${genre}", page=${page}`);
    let winner = null;
    let lastErr = null;

    // Web 页面嗅探 ∥ App 端目录竞速（任务 97 体验优化）：嗅探先行 3s，先成功者胜出
    if (hgSniff.sniffAvailable()) {
      const listPath = `${String(category).startsWith('hot-') ? '/rank/' : '/category/'}${category}`;
      const runSniff = async () => {
        const { cards } = await hgSniff.sniffListDom(listPath);
        const res = hgWebList.parseListCards(cards, { page });
        if (!res.results.length && page === 1) throw new Error('Web页面零卡片');
        return res;
      };
      const runApp = async () => {
        await new Promise((r) => setTimeout(r, HEDGE_STAGGER_MS));
        try {
          return await this.runAppCatalog(page, category, genre, t0);
        } catch (e) {
          e.fromApp = true;
          throw e;
        }
      };
      try {
        winner = await firstFulfilled([
          runSniff().then((value) => ({ tag: 'sniff', value })),
          runApp().then((value) => ({ tag: 'app', value })),
        ]);
      } catch (e) {
        lastErr = e;
        logger.warn('DramaService', `列表竞速均失败 category=${category}: ${e.message}`);
      }
    } else {
      try {
        winner = { tag: 'app', value: await this.runAppCatalog(page, category, genre, t0) };
      } catch (e) {
        lastErr = e;
      }
    }

    if (winner?.value) {
      const res = winner.value;
      logger.info('DramaService', `列表竞速胜出=${winner.tag === 'sniff' ? 'Web页面' : 'App'} category=${category}: 返回 ${res.results.length} 部短剧, 耗时 ${Date.now() - t0}ms`);
      this.setCatalogCache(cacheKey, res);
      return res;
    }
    logger.warn('DramaService', `列表全通道失败 category=${category}: ${lastErr?.message || 'unknown'}`);

    // 会话游标失效（分页记录过期被丢弃）：重试同页永远无游标，引导用户刷新重建
    if (lastErr?.code === 'APP_CURSOR') {
      throw Object.assign(new Error('列表已过期，请刷新重新加载'), { status: 502, code: 'SESSION_EXPIRED' });
    }
    if (category !== 'hot-drama' || genre) {
      throw Object.assign(new Error(lastErr?.message || '所选分类暂不可用，请稍后重试'), { status: 502 });
    }
    // Only the general hot chart can fall back to a general hot search.
    try {
      const fallback = await this.search('热播', page);
      if (fallback && Array.isArray(fallback.results) && fallback.results.length > 0) {
        logger.info('DramaService', `热播降级搜索成功: 返回 ${fallback.results.length} 条, 耗时 ${Date.now() - t0}ms`);
        const wrapped = {
          results: fallback.results,
          page,
          total: fallback.total || fallback.results.length,
          hasMore: fallback.hasMore || false,
          fallback: true
        };
        this.setCatalogCache(cacheKey, wrapped);
        return wrapped;
      }
    } catch (e) {
      logger.error('DramaService', `热播降级搜索亦失败: ${e.message}`);
    }

    return { results: [], page, total: 0, hasMore: false };
  }

  /**
   * 获取剧集详情及全部分集列表（任务 63：短 TTL 缓存 + 在途共享，吸收重复请求）
   */
  async getSeriesDetail(seriesId) {
    if (!seriesId) throw new Error('缺少 series_id 参数');
    const sid = String(seriesId).trim();
    const cached = this.detailCache.get(sid);
    if (cached?.expires > Date.now()) return cached.data;
    if (this.detailInflight.has(sid)) return this.detailInflight.get(sid);
    const p = this.fetchSeriesDetail(sid).finally(() => this.detailInflight.delete(sid));
    this.detailInflight.set(sid, p);
    return p;
  }

  /**
   * 短剧详情实际拉取（无去重，供 getSeriesDetail 包装调用）
   * @param {string} sid - 剧集编号
   * @returns {Promise<object>} 详情与分集列表
   * @throws {Error} 未获取到分集列表时抛出
   */
  async fetchSeriesDetail(sid) {
    const t0 = Date.now();
    logger.info('DramaService', `正在获取短剧分集详情 seriesId=${sid}`);
    const data = await hg.fetchEpisodeList(sid);
    if (!data || !Array.isArray(data.episodes) || data.episodes.length === 0) {
      logger.error('DramaService', `未能获取到短剧分集列表 seriesId=${sid}`);
      throw new Error('未获取到该短剧的分集列表');
    }
    logger.info('DramaService', `成功获取短剧详情: 《${data.series_title || ''}》(seriesId=${sid}), 共 ${data.episodes.length} 集, 耗时 ${Date.now() - t0}ms`);
    const result = {
      series_id: sid,
      series_title: data.series_title || '',
      cover: data.cover || '',
      total: data.total || data.episodes.length,
      intro: data.intro || '',
      tags: Array.isArray(data.tags) ? data.tags : [],
      episode_label: data.episode_label || '',
      social_info: data.social_info || null,
      celebrities: Array.isArray(data.celebrities) ? data.celebrities : [],
      episodes: data.episodes.map(ep => ({
        vid: String(ep.vid),
        vid_index: Number(ep.vid_index),
        title: ep.title ? String(ep.title) : `第 ${ep.vid_index} 集`,
        series_id: sid,
        series_title: ep.series_title || data.series_title,
        cover: ep.cover || data.cover
      }))
    };
    this.detailCache.set(sid, { data: result, expires: Date.now() + 30000 });
    while (this.detailCache.size > 16) this.detailCache.delete(this.detailCache.keys().next().value);
    return result;
  }

  /**
   * 获取官网详情页附加数据（热评 + 推荐位 + 热门，原 @hongguo/scraper 方案）
   * @param {string|number} seriesId - 剧集编号
   * @returns {Promise<{reviews: Array, reviewTotal: number, recommendations: Array, hotRecommendations: Array}>}
   */
  async getWebDetailExtras(seriesId) {
    return hongguoWebDetail.getWebDetailExtras(seriesId);
  }

  /**
   * 搜索联想词（官网 /api/search/suggestion，原 @hongguo/scraper 方案）。
   * 官网接口整体不稳定（任务 96：result 已 444，suggestion 间歇 502/空列表），
   * 失败或空召回时降级 App 端搜索取前 8 部剧集条目合成联想（直调 searchApp，
   * 绕过 Web 搜索重试环，避免 444 空转）。
   * @param {string} keyword - 搜索关键词
   * @returns {Promise<Array<{kind: string, name: string, keyword: string, coverUrl?: string, totalEpisodes?: number, heatText?: string, categories?: string[]}>>}
   */
  async searchSuggest(keyword) {
    const kw = String(keyword ?? '').trim();
    // 官网直连 → 页面内直调（任务 99：签名环境复用）→ App 搜索合成
    let directErr = null;
    try {
      const items = await hongguoWebSuggest.searchSuggest(kw);
      if (Array.isArray(items) && items.length) return items;
      directErr = new Error('官网联想空召回');
    } catch (e) {
      directErr = e;
    }
    if (hgSniff.sniffAvailable()) {
      try {
        const { body } = await hgSniff.sniffApi(`/api/search/suggestion?query=${encodeURIComponent(kw)}`);
        const items = hongguoWebSuggest.parseSuggestionList(JSON.parse(body), kw);
        if (items.length) {
          logger.info('DramaService', `页面内直调联想成功 keyword="${kw}": ${items.length} 条`);
          return items;
        }
        directErr = new Error('页面内直调联想空召回');
      } catch (e) {
        directErr = e;
        logger.warn('DramaService', `页面内直调联想失败 keyword="${kw}": ${e.message}`);
      }
    }
    logger.warn('DramaService', `官网搜索联想失败，降级 App 搜索: ${directErr?.message ?? '未知错误'}`);
    const appRes = await hgAppSearch.searchApp(kw, { page: 1 });
    return (appRes?.results || []).slice(0, 8).map((r) => ({
      kind: 'drama',
      name: r.series_title,
      keyword: r.series_id,
      coverUrl: r.cover || undefined,
      totalEpisodes: r.episode_count || undefined,
      categories: (r.tags || []).slice(0, 2),
    }));
  }

  /**
   * 解析单集视频播放源和加密信息
   * @param {string} vid - 分集 id
   * @param {string} [quality='1080p'] - 请求清晰度
   * @param {{nextVid?: string}} [options] - 可选参数
   * @param {string} [options.nextVid] - 下一集 id：随本次取址一并批量请求，
   *   结果进入 entryCache（180s TTL），下次切集直接命中缓存，零额外签名请求
   * @returns {Promise<object>} 单集播放元信息（含 url/variants/contentKeyHex 等）
   */
  async getPlayInfo(vid, quality = '1080p', options = {}) {
    if (!vid) throw new Error('缺少 vid 参数');
    const t0 = Date.now();
    logger.info('DramaService', `解析单集播放元信息 vid=${vid}, quality=${quality}${options?.nextVid ? `, 预取下一集=${options.nextVid}` : ''}`);
    const playInfo = await appSource.fetchAppPlayUrl(String(vid), {
      quality, allowLowerQuality: true,
      // 播放探测路径与流端点对齐：本集仅含 ByteVC2 档时不再提前误杀
      // （真正播放走 streamService 流式转码，此处结果仅用于快速失败校验与预取）
      allowBytevc2: true,
      ...(options?.nextVid ? { nextVid: options.nextVid } : {}),
    });
    if (!playInfo || !playInfo.url) {
      logger.error('DramaService', `未能解析到有效的播放地址 vid=${vid}`);
      throw new Error('未能解析到有效的播放地址');
    }
    const hasKey = !!playInfo.contentKey;
    const variantsCount = Array.isArray(playInfo.variants) ? playInfo.variants.length : 1;
    logger.info('DramaService', `播放元信息解析完成 vid=${vid}: 编码=${playInfo.codec || 'hevc'}, 清晰度=${playInfo.quality || quality}, 候选节点数=${variantsCount}, 解密Key=${hasKey ? '就绪' : '无'}, 耗时 ${Date.now() - t0}ms`);
    return {
      vid: String(vid),
      url: playInfo.url,
      codec: playInfo.codec || 'hevc',
      quality: playInfo.quality || quality,
      contentKeyHex: playInfo.contentKey ? (Buffer.isBuffer(playInfo.contentKey) ? playInfo.contentKey.toString('hex') : String(playInfo.contentKey)) : null,
      variants: Array.isArray(playInfo.variants) ? playInfo.variants.map(v => ({
        quality: v.quality,
        codec: v.codec,
        // 分辨率（任务 93 画质徽标）：渲染层据此显示 1080P/720P 档位 tag
        width: Number(v.width) || 0,
        height: Number(v.height) || 0,
        url: v.url
      })) : []
    };
  }

  /**
   * 获取剧星榜（演员排行榜）
   */
  async getActorRankings(options = {}) {
    return hgActor.fetchActorRankings(options);
  }

  /**
   * 获取演员主页详情
   */
  async getActorDetail(actorId) {
    return hgActor.fetchActorDetail(actorId);
  }

  /**
   * 获取演员参演短剧作品
   */
  async getActorWorks(actorId, options = {}) {
    return hgActor.fetchActorWorks(actorId, options);
  }
}

module.exports = new DramaService();
