import type { DramaCard } from '../types';
import { api } from '../api';

/** 季信息解析结果 */
export interface SeasonInfo {
  /** 去掉季标后的基础剧名（如《和离后我带女儿横扫魔域》） */
  baseTitle: string;
  /** 季数（中文/阿拉伯数字均归一化，无显式季标为 1） */
  seasonNum: number;
  /** 展示文案（如"第2季"） */
  seasonLabel: string;
  /** 标题是否显式带季标（无季标的"第 1 季"= 系列首部，isExplicit=false） */
  isExplicit: boolean;
  /** 副标题拆分（任务 90）：head=主名（去季标）、tail=副标题（去季标，无分隔时为 ''）。
   *  系列比对键 = norm(head)+'|'+norm(tail)，双段全等；「反向拿捏2：…」与「反向拿捏：…」
   *  这类季标内嵌主名的形态靠 head 去季标对齐。 */
  head: string;
  tail: string;
}

/** 标题尾部季标匹配（第2季 / 第二部 / Season 3 / (2) 等，参考 hongguo-open-player 方案） */
const SEASON_PATTERNS = [
  /[（(【\s]*第\s*([0-9零一二两三四五六七八九十]+)\s*(?:季|部|期|辑)[）)】\s]*$/i,
  /[（(【\s]*([0-9零一二两三四五六七八九十]+)\s*(?:季|部|期|辑)[）)】\s]*$/i,
  /[（(【\s]*(?:Season|S)\s*([0-9]+)[）)】\s]*$/i,
  /[（(【]\s*([0-9]+)\s*[）)】]$/i,
  /** 站点多季短剧常用的"裸数字尾标"（《…我终于发达了10》）。
   *  [0-9]+ 贪婪匹配整个数字串：4 位年份（>100）会被 parseSeasonInfo 的 num≤100 校验整体拒绝，
   *  不会出现"截取末两位"的误伤。放在最后，带季标的形式优先。 */
  /[（(【\s]*([0-9]+)[）)】\s]*$/,
];

/** 状态类后缀（任务 90）：完结篇/大结局等非系列身份信息，比对前剥离。
 *  例：《…第三季完结篇》→ 剥「完结篇」后露出尾部季标；《X（全文完结）》→ 剥括注。 */
const STATUS_SUFFIX_PATTERNS = [
  /[（(【]\s*(?:全文|正式|终极|已)?完结\s*[）)】]$/,
  /(?:完结篇|完结版|大结局|终章|终篇|完结合集|完整版|合集)$/,
];

/** 前缀季标模式（移植 zfdang #146）：括号包裹（【第2季】）与裸前缀（第二季/第2季）两层。
 *  裸前缀带负向断言防误判（第一部队/第二季度财报 不是季标）。 */
const PREFIX_SEASON_PATTERNS = [
  /^[（(【\[［〔]\s*第\s*([0-9零一二两三四五六七八九十]+)\s*(?:季|部|期|辑)\s*[）)】\]］〕][\s:：·_—\-~～、之]*/,
  /^\s*第\s*([0-9零一二两三四五六七八九十]+)\s*(?:季(?!度)|部(?![队长门落分署属下位件])|期(?![间末中初限望待刊货])|辑)[\s:：·_—\-~～、之]*/,
];

/** 中缀季标模式（移植 zfdang #146 Tier3）：括号包裹（（第2季））与裸中缀两层，
 *  无锚点匹配标题中部季标；裸中缀同样带负向断言。 */
const MID_SEASON_PATTERNS = [
  /[（(【\[［〔]\s*第?\s*([0-9零一二两三四五六七八九十]+)\s*(?:季|部|期|辑)\s*[）)】\]］〕]/,
  /第\s*([0-9零一二两三四五六七八九十]+)\s*(?:季(?!度)|部(?![队长门落分署属下位件])|期(?![间末中初限望待刊货])|辑)/,
];

/** 中文数字字符表 */
const CHINESE_NUMS: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

/**
 * 中文数字字符串转数值（支持 一~九、十X、X十、X十Y，上限 100）。
 * @param raw 模糊匹配捕获的数字串（中文或阿拉伯）
 * @returns 合法季数（1~100），无法解析返回 null
 */
function parseChineseNumber(raw: string): number | null {
  if (/^[0-9]+$/.test(raw)) return Number.parseInt(raw, 10);
  if (raw.length === 1 && CHINESE_NUMS[raw] !== undefined) return CHINESE_NUMS[raw];
  if (raw === '十') return 10;
  if (raw.length === 2 && raw[1] === '十' && CHINESE_NUMS[raw[0]] !== undefined) {
    return CHINESE_NUMS[raw[0]] * 10;
  }
  if (raw.length === 2 && raw[0] === '十' && CHINESE_NUMS[raw[1]] !== undefined) {
    return 10 + CHINESE_NUMS[raw[1]];
  }
  if (raw.length === 3 && CHINESE_NUMS[raw[0]] !== undefined && raw[1] === '十' && CHINESE_NUMS[raw[2]] !== undefined) {
    return CHINESE_NUMS[raw[0]] * 10 + CHINESE_NUMS[raw[2]];
  }
  return null;
}

/**
 * 从剧名解析季信息（站点无官方"同系列"接口，靠标题约定聚合，参考 hongguo-open-player）。
 * 例：《和离后我带女儿横扫魔域第二季》→ baseTitle="和离后我带女儿横扫魔域"、seasonNum=2。
 * 无显式季标时视为第 1 季（baseTitle 为去尾空白的原标题）。
 * v2（任务 90）：比对键按「主名|副标题」双段计算——
 * ① 先剥离状态类后缀（《…第三季完结篇》《X（全文完结）》），露出真实尾部；
 * ② 尾部季标剥离（原有 5 个模式）；
 * ③ 再按首个 ：:之 拆 head/tail（之 需两侧≥2 字，防误伤「王者之路」词内之），
 *    head 内嵌季标（《反向拿捏2》《左顾右你第二季》）单独剥离（数字季数 ≤20，
 *    且剥离后 head≥2 字，防《逆转人生的30天》被误剥成 30 季）；tail 同样剥尾部季标。
 * @param rawTitle 原始剧名
 * @returns 季信息（空输入返回默认第 1 季）
 */
export function parseSeasonInfo(rawTitle: string | undefined | null): SeasonInfo {
  if (!rawTitle || typeof rawTitle !== 'string') {
    return { baseTitle: '', seasonNum: 1, seasonLabel: '第1季', isExplicit: false, head: '', tail: '' };
  }
  const title = rawTitle.trim();
  // ① 状态类后缀（循环最多 3 次：《X完结篇合集》式叠加）
  let stripped = title;
  for (let i = 0; i < 3; i++) {
    const next = stripped.replace(/[\s:：·_—\-]+$/, '');
    let changed = false;
    for (const pattern of STATUS_SUFFIX_PATTERNS) {
      const m = next.match(pattern);
      if (m && m.index !== undefined && next.slice(0, m.index).trim()) {
        stripped = next.slice(0, m.index).replace(/[\s:：·_—\-]+$/, '').trim() || next;
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  // ② 尾部季标剥离（原有逻辑）
  for (const pattern of SEASON_PATTERNS) {
    const match = stripped.match(pattern);
    if (match) {
      const num = parseChineseNumber(match[1]);
      if (num && num > 0 && num <= 100) {
        const rawBase = stripped.slice(0, match.index).trim();
        const baseTitle = rawBase.replace(/[\s:：·_—\-]+$/, '').trim() || rawBase;
        if (baseTitle) {
          return withSegments(baseTitle, num, true);
        }
      }
    }
  }
  // ②b 前缀季标剥离（移植 zfdang #146）：《第二季燃春续昼》《第2季：燃春续昼》
  // 《【第2季】燃春续昼》《第二季《燃春续昼》》——季标在标题开头（可带括号/冒号），
  // 尾部季标层不覆盖。负向断言防误判：季(?!度)、部(?![队长门落分署属下位件])、
  // 期(?![间末中初限望待刊货])（第一部队/第二季度财报 不是季标）；剥离后余部
  // （剥整段书名号/括号包裹与首尾标点）≥2 字才成立。
  for (const pattern of PREFIX_SEASON_PATTERNS) {
    const match = stripped.match(pattern);
    if (match) {
      const num = parseChineseNumber(match[1]);
      if (num && num > 0 && num <= 100) {
        let rest = stripped.slice(match[0].length).trim();
        const wrapped = rest.match(/^[《「『【\[［〔](.+)[》」』】\]］〕]$/);
        if (wrapped && wrapped[1].trim()) rest = wrapped[1].trim();
        rest = rest.replace(/^[\s:：·_—\-~～、,，.。]+/, '').trim();
        if (rest.length >= 2) {
          return withSegments(rest, num, true);
        }
      }
    }
  }
  // ②c 中缀季标兜底（移植 zfdang #146 Tier3）：季标夹在标题中部——《【独播】第二季燃春续昼》
  // （前置标签括号包裹）等。优先级低于尾/前缀层；基准名取括号包裹段之外的另一侧
  // （如【独播】整段被包裹则取余部），两侧都可用时优先前段。同上负向断言防误判。
  for (const pattern of MID_SEASON_PATTERNS) {
    const match = stripped.match(pattern);
    if (match && match.index !== undefined) {
      const num = parseChineseNumber(match[1]);
      if (num && num > 0 && num <= 100) {
        const before = stripped.slice(0, match.index).replace(/[之]+$/, '').trim();
        const after = stripped.slice(match.index + match[0].length)
          .replace(/^[\s:：·_—\-~～、之]+/, '').trim();
        const cleanSide = (t: string): string => {
          const w = t.match(/^[《「『【\[［〔](.+)[》」』】\]］〕]$/);
          return (w ? w[1] : t).replace(/^[\s:：·_—\-~～、,，.。]+|[\s:：·_—\-~～、,，.。]+$/g, '').trim();
        };
        const beforeC = cleanSide(before);
        const afterC = cleanSide(after);
        const wholeBracket = /^[（(【\[［〔][^）)】\]］〕]+[）)】\]］〕]$/.test(before);
        const base = wholeBracket && afterC ? afterC : (beforeC || afterC);
        if (base.length >= 2) {
          return withSegments(base, num, true);
        }
      }
    }
  }
  const cleaned = stripped.replace(/[\s:：·_—\-]+$/, '').trim() || stripped;
  return withSegments(cleaned, 1, false);
}

/** 解析结果补充 head/tail 副标题拆分（head 内嵌季标剥离），统一出口。
 *  季数优先级：尾部季标（外层）> head 内嵌 > tail 尾部 > 无季标默认 1 */
function withSegments(baseTitle: string, seasonNum: number, isExplicit: boolean): SeasonInfo {
  const { head, tail } = splitSubtitle(baseTitle);
  const parsedHead = stripEmbeddedHeadSeason(head);
  const parsedTail = stripTailSeasonInSegment(tail);
  const season = isExplicit ? seasonNum : (parsedHead.season ?? parsedTail.season ?? seasonNum);
  return {
    baseTitle,
    seasonNum: season,
    seasonLabel: `第${season}季`,
    isExplicit: isExplicit || season !== seasonNum || parsedHead.season != null || parsedTail.season != null,
    head: parsedHead.text,
    tail: parsedTail.text,
  };
}

/** 副标题拆分：首个 ：/: 无条件拆；之 需两侧≥2 字（防「王者之路」词内之）。无分隔返回 tail='' */
function splitSubtitle(base: string): { head: string; tail: string } {
  const colon = base.match(/^(.+?)\s*[：:]\s*(.+)$/);
  if (colon && colon[1].trim() && colon[2].trim()) {
    return { head: colon[1].trim(), tail: colon[2].trim() };
  }
  const zhi = base.match(/^(.{2,}?)之(.{2,})$/);
  if (zhi) return { head: zhi[1].trim(), tail: zhi[2].trim() };
  return { head: base, tail: '' };
}

/** head 内嵌季标剥离：《反向拿捏2》《左顾右你第二季》《我的婆婆我罩着2》。
 *  数字季数 ≤20 且剥离后 head≥2 字（4 位年份被位数上限挡住，《30 天》式单位名靠 ≤20 挡住）。 */
function stripEmbeddedHeadSeason(head: string): { text: string; season: number | null } {
  const cn = head.match(/^(.+?)[（(【\s]*第\s*([0-9零一二两三四五六七八九十]+)\s*(?:季|部|期|辑)[）)】\s]*$/);
  if (cn) {
    const num = parseChineseNumber(cn[2]);
    if (num && num > 0 && num <= 100 && cn[1].trim().length >= 2) {
      return { text: cn[1].trim(), season: num };
    }
    return { text: head, season: null };
  }
  const digit = head.match(/^(.+?)\s*([0-9]{1,2})$/);
  if (digit) {
    const num = Number.parseInt(digit[2], 10);
    if (num > 0 && num <= 20 && digit[1].trim().length >= 2) {
      return { text: digit[1].trim(), season: num };
    }
  }
  return { text: head, season: null };
}

/** tail 段尾部季标/状态后缀剥离（《…考试一季》《…我自为神9》《…第三季完结篇》） */
function stripTailSeasonInSegment(tail: string): { text: string; season: number | null } {
  let t = tail;
  for (let i = 0; i < 3; i++) {
    const next = t.replace(/[\s:：·_—\-]+$/, '');
    let changed = false;
    for (const pattern of STATUS_SUFFIX_PATTERNS) {
      const m = next.match(pattern);
      if (m && m.index !== undefined && next.slice(0, m.index).trim()) {
        t = next.slice(0, m.index).replace(/[\s:：·_—\-]+$/, '').trim() || next;
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  for (const pattern of SEASON_PATTERNS) {
    const m = t.match(pattern);
    if (m) {
      const num = parseChineseNumber(m[1]);
      if (num && num > 0 && num <= 100) {
        const rest = t.slice(0, m.index).replace(/[\s:：·_—\-]+$/, '').trim() || t;
        return { text: rest, season: num };
      }
    }
  }
  return { text: t, season: null };
}

/**
 * 基础剧名归一化（跨平台书名号/全半角/空白差异容错，用于同系列比对）。
 * @param title 剧名
 * @returns 归一化后的比对键
 */
export function normalizeBaseTitle(title: string | undefined | null): string {
  return (title ?? '')
    .trim()
    .toLowerCase()
    .replace(/[：:]/g, ':')
    .replace(/[，,]/g, ',')
    .replace(/[！!]/g, '!')
    .replace(/[？?]/g, '')
    .replace(/[""'']/g, '')
    .replace(/\s+/g, '');
}

/**
 * 系列比对键（任务 90）：head/tail 双段归一化后以 '|' 连接（双段全等）。
 * 与旧「整体 base 严格相等」的区别：季标可内嵌主名/副标题（《反向拿捏2：…》），
 * head/tail 各自去季标后全等即同系列；分隔符差异（：vs 之）不影响键值。
 * @param info parseSeasonInfo 的解析结果
 * @returns 系列比对键
 */
export function seriesKeyOf(info: Pick<SeasonInfo, 'head' | 'tail'>): string {
  return `${normalizeBaseTitle(info.head)}|${normalizeBaseTitle(info.tail)}`;
}

/**
 * 同系列查询结果缓存：键 = 归一化基础剧名。
 * 只缓存"匹配到 ≥2 部"的成功结果并带 30 分钟过期——搜索接口存在波动（限流/部分结果），
 * 若把只含当前季的单项结果也缓存，详情页将因 length≤1 永久不渲染同季模块（进程内无解）。
 */
const CACHE_TTL_MS = 30 * 60 * 1000;
const seasonsCache = new Map<string, { list: DramaCard[]; at: number }>();
/** 成员索引：剧 id → 所属系列缓存键。同系列靠标题搜索聚合，个别结果剥离季标后
 * 基础名仍与系列键不同（归一化差异/解析兜底），缓存未命中会重新搜索 → 波动时
 * 只搜到自己 → 分季模块消失；经分季卡片跳转的剧直接按 id 反查所属系列缓存。 */
const memberIndex = new Map<string, string>();

/**
 * 拉取同系列各季卡片（含当前季，按季数升序；探索来源 = 基础剧名搜索前两页）。
 * 过滤规则（任务 88 收紧 + 任务 90 完善）：结果剧名解析 head/tail 双段（各自去季标/状态后缀），
 * 系列键 `norm(head)|norm(tail)` 与当前剧**严格相等**才收录——
 * 双段全等排除「剧名之XXX」式连写蹭名；head/tail 分别去季标找回《反向拿捏2：…》
 * 这类季标内嵌主名的真同系列（任务 88 的整体全等会因主名内嵌季标漏掉它们）。
 * 残留：与当前剧完全同名的另一部影片无法靠标题区分，维持收录。
 * 降级不缓存（任务 92）：官网搜索间歇 503 → App 端降级通道（channel='app'）召回差，
 * 该通道的聚合结果残缺——不补第 2 页、不写缓存，让下次进入详情页时重新搜索自愈。
 * 漫画条目排除。排序：季数升序 → 同季显式季标在前 → 集数多在前。
 * @param current 当前剧卡片（结果集锚点，保证当前季一定在列）
 * @returns 同系列各季（含当前季）；搜索失败时仅返回 [当前季]
 */
export async function fetchRelatedSeasons(current: DramaCard): Promise<DramaCard[]> {
  const currentInfo = parseSeasonInfo(current.title);
  if (!currentInfo.baseTitle) return [current];
  // 任务 102：官网直连被拦且嗅探未命中时，目录回退路径元数据缺失，标题兜底为
  // 「未命名短剧」——用它作聚合锚点必然搜回无关剧（实测召回 5 部垃圾），直接跳过
  if (current.title === '未命名短剧') return [current];

  // 成员索引优先：从分季卡片跳转过来的剧按 id 反查所属系列缓存，直接复用列表
  const memberKey = memberIndex.get(current.id);
  if (memberKey) {
    const indexed = seasonsCache.get(memberKey);
    if (indexed && Date.now() - indexed.at < CACHE_TTL_MS && indexed.list.some((c) => c.id === current.id)) {
      return indexed.list;
    }
  }

  const normBase = seriesKeyOf(currentInfo);
  const cached = seasonsCache.get(normBase);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.list;
  if (cached) seasonsCache.delete(normBase); // 过期条目顺手清掉，防 Map 无限增长

  // 前两页搜索聚合：第 1 页必查；结果充足且还有更多时补第 2 页（同系列常有十几部）。
  // 搜索词仍用去季全名（baseTitle，如「反向拿捏：和闺蜜穿七零带着婆婆一起离」），
  // 保证高度相关的变体出现在前两页；误命中由下方键全等过滤排除。
  const baseTitle = currentInfo.baseTitle;
  const page1 = await api.searchPage(baseTitle, 1);
  // 降级通道判定（任务 92）：官网搜索间歇 503 时 dramaService 回退 App 端搜索，
  // App 同词召回差（实测同词仅 2 条/页）→ 聚合结果残缺；残缺列表不补第 2 页、
  // 也不写缓存，下次进详情页重新搜索自愈。
  const degraded = page1.channel === 'app';
  let list = [...(page1.items ?? [])];
  if (!degraded && page1.hasMore && list.length >= 5) {
    try {
      const page2 = await api.searchPage(baseTitle, 2);
      list = list.concat(page2.items ?? []);
    } catch {
      // 第 2 页失败不影响第 1 页结果
    }
  }

  const seenIds = new Set<string>([current.id]);
  const result: DramaCard[] = [current];

  for (const item of list) {
    if (!item?.id || seenIds.has(item.id) || item.kind === 'comic') continue;
    const parsed = parseSeasonInfo(item.title);
    // 双段全等（任务 90）：head/tail 各自去季标后归一化比对
    if (seriesKeyOf(parsed) === normBase) {
      seenIds.add(item.id);
      result.push({
        id: item.id,
        title: item.title,
        coverUrl: item.coverUrl,
        totalEpisodes: item.totalEpisodes ?? null,
        tags: item.tags ?? [],
      });
    }
  }

  // 预计算季信息后排序：季数升序 → 同季显式季标在前 → 集数多在前
  const parsed = result.map((card) => ({ card, info: parseSeasonInfo(card.title) }));
  parsed.sort((a, b) => {
    if (a.info.seasonNum !== b.info.seasonNum) return a.info.seasonNum - b.info.seasonNum;
    if (a.info.isExplicit && !b.info.isExplicit) return -1;
    if (!a.info.isExplicit && b.info.isExplicit) return 1;
    return (b.card.totalEpisodes ?? 0) - (a.card.totalEpisodes ?? 0);
  });
  const ordered = parsed.map((p) => p.card);

  // 只缓存多季结果：单项结果无缓存价值，缓存它只会让"本次搜索波动"变成"永久不显示"；
  // 降级通道（任务 92）同样不缓存——残缺列表固化 30 分钟会导致同季模块长期缺季；
  // 正常通道缓存后登记成员索引，系列内任一剧跳转都能命中同系列缓存
  if (ordered.length > 1 && !degraded) {
    seasonsCache.set(normBase, { list: ordered, at: Date.now() });
    for (const card of ordered) memberIndex.set(card.id, normBase);
  }
  return ordered;
}
