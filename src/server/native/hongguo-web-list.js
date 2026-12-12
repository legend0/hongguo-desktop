// SPDX-License-Identifier: GPL-3.0-only
/**
 * 官网分类/榜单页渲染后卡片 → 目录统一结果结构（任务 97 Web 列表通道）。
 * 卡片由 hongguo-web-sniff.sniffListDom 从渲染后 DOM 抽取
 * （{series_id, title, cover, episode_text, tags}），本模块只做结构转换。
 */
const SITE = 'https://hongguoduanju.com';

function cleanText(value) {
  return String(value || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/\s+/g, ' ').trim();
}

/** "全84集" / "更新至12集" → 集数 */
function episodeCountOf(episodeText) {
  const match = String(episodeText || '').match(/(\d+)\s*集/);
  return match ? Number(match[1]) : 0;
}

/**
 * 卡片数组 → browseList 兼容结果（对齐 hongguo-app-catalog 的 results 结构）。
 * @param {Array<{series_id: string, title: string, cover: string, episode_text: string, tags: string[]}>} cards - 页面卡片
 * @param {{page?: number}} [context]
 * @returns {{success: boolean, results: Array<object>, page: number, total: number, totalPages: number, hasMore: boolean, genres: Array, sourceUrl: string}}
 */
function parseListCards(cards, { page = 1 } = {}) {
  const results = [];
  const seen = new Set();
  for (const card of Array.isArray(cards) ? cards : []) {
    const id = String(card?.series_id || '');
    const title = cleanText(card?.title);
    if (!/^\d{1,30}$/.test(id) || !title || seen.has(id)) continue;
    seen.add(id);
    const episodeText = cleanText(card?.episode_text);
    results.push({
      series_id: id,
      series_title: title,
      cover: cleanText(card?.cover),
      episode_count: episodeCountOf(episodeText),
      description: '',
      tags: (Array.isArray(card?.tags) ? card.tags.map(cleanText) : []).filter(Boolean).slice(0, 4),
      rec_text: '',
      score: '',
      completion_status: /完结|全集/.test(episodeText) ? 'completed' : 'unknown',
      source: 'hongguo-web',
      url: `${SITE}/detail?series_id=${id}`,
    });
  }
  return {
    success: true,
    results,
    page: Number(page) || 1,
    total: 0,
    totalPages: 0,
    hasMore: results.length >= 12, // 官网满页约 24 卡：接近满页视为有下一页（保守判定）
    genres: [],
    sourceUrl: 'web-dom',
  };
}

module.exports = { parseListCards, episodeCountOf };
