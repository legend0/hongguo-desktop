import { createStore } from 'zustand/vanilla';
import { useStore } from 'zustand';
import type { DramaCard, CloudProgressRow } from './types';
import { api } from './api';

/**
 * 本地状态单例 + 持久化接线（原 @hongguo/core store 就地内联，包方式改造）：
 * store 变更 → IPC → 主进程 JSON 文件持久化。
 */

// ===== 类型 =====

export interface HistoryEntry {
  dramaId: string;
  title: string;
  coverUrl: string;
  episodeIndex: number;
  episodeId: string;
  positionSec: number;
  /** 当前分集总时长（秒），用于计算完播比例 */
  durationSec?: number;
  /** 已完播（播放进度 ≥90%）的分集 id 列表，用于详情页选集"已完播"指示 */
  finishedEpIds?: string[];
  /** 剧集总集数（进度条用） */
  totalEpisodes?: number;
  updatedAt: number;
}

/** 主题模式：dark 暗色 / light 亮色 / system 跟随系统 */
export type ThemeMode = 'dark' | 'light' | 'system';

export interface Settings {
  autoNext: boolean;
  defaultSpeed: number;
  rememberProgress: boolean;
  theme: ThemeMode;
  /** 自动更新开关（任务 66；缺省视为开启，旧配置兼容） */
  autoUpdate: boolean;
}

// ===== stores（与原 @hongguo/core 行为一致） =====

export const favoritesStore = createStore<{
  items: Record<string, DramaCard>;
  toggle: (drama: DramaCard) => void;
  has: (id: string) => boolean;
  clear: () => void;
}>((set, get) => ({
  items: {},
  toggle: (drama) =>
    set((s) => {
      const next = { ...s.items };
      if (next[drama.id]) delete next[drama.id];
      else next[drama.id] = drama;
      return { items: next };
    }),
  has: (id) => !!get().items[id],
  clear: () => set({ items: {} }),
}));

const HISTORY_MAX = 200;

export const historyStore = createStore<{
  entries: HistoryEntry[];
  upsert: (e: HistoryEntry) => void;
  remove: (dramaId: string) => void;
  clear: () => void;
  find: (dramaId: string) => HistoryEntry | undefined;
}>((set, get) => ({
  entries: [],
  upsert: (e) =>
    set((s) => {
      const old = s.entries.find((x) => x.dramaId === e.dramaId);
      // 同剧同集且进度没变 → 不产生新状态（避免订阅方无意义重渲染/持久化）
      if (old && old.episodeId === e.episodeId && old.positionSec === e.positionSec) return s;
      const rest = s.entries.filter((x) => x.dramaId !== e.dramaId);
      return { entries: [e, ...rest].slice(0, HISTORY_MAX) };
    }),
  remove: (dramaId) => set((s) => ({ entries: s.entries.filter((x) => x.dramaId !== dramaId) })),
  clear: () => set({ entries: [] }),
  find: (dramaId) => get().entries.find((x) => x.dramaId === dramaId),
}));

export const settingsStore = createStore<
  Settings & { update: (patch: Partial<Settings>) => void }
>((set) => ({
  autoNext: true,
  defaultSpeed: 1.0,
  rememberProgress: true,
  theme: 'dark',
  autoUpdate: true,
  update: (patch) => set(patch),
}));

const SEARCH_HISTORY_MAX = 15;

/** 搜索历史（本地持久化，最新在前去重） */
export const searchHistoryStore = createStore<{
  items: string[];
  add: (kw: string) => void;
  remove: (kw: string) => void;
  clear: () => void;
}>((set) => ({
  items: [],
  add: (kw) =>
    set((s) => {
      const key = kw.trim();
      if (!key) return s;
      return { items: [key, ...s.items.filter((x) => x !== key)].slice(0, SEARCH_HISTORY_MAX) };
    }),
  remove: (kw) => set((s) => ({ items: s.items.filter((x) => x !== kw) })),
  clear: () => set({ items: [] }),
}));

// ===== 持久化 =====

const KEY = {
  favorites: 'favorites',
  history: 'history',
  settings: 'settings',
  searchHistory: 'searchHistory',
} as const;

/** 启动/focus 水合期间置 true：水合 setState 不是本地观看行为，抑制进度/收藏误上报
 *  （与 cloudPulling 同模式；微任务结束后解除）。修复：启动时最近一条播放记录的时间
 *  被上报改成"启动时刻"，导致其永远置顶、盖过其他端更晚的真实记录。 */
let hydrating = false;

/** 启动时从磁盘水合；window focus 也会重水合（播放器窗口写入的主窗口同步） */
export async function hydrateStores(): Promise<void> {
  try {
    hydrating = true;
    // 各 store 与内存当前值一致时跳过 setState（任务 87）：
    // 主窗口自身 focus 时磁盘值即自己刚写的，全量覆盖会触发订阅方的冗余回写
    // （storage.set 回写 + 云端进度/收藏上报防抖重排），且可能覆盖内存中尚未落盘的新变更
    const favs = await api.storage.get<Record<string, DramaCard>>(KEY.favorites);
    if (favs && JSON.stringify(favs) !== JSON.stringify(favoritesStore.getState().items)) {
      favoritesStore.setState({ items: favs });
    }

    const history = await api.storage.get<HistoryEntry[]>(KEY.history);
    if (history && JSON.stringify(history) !== JSON.stringify(historyStore.getState().entries)) {
      // 显示排序（不改数据/合并规则）：按最后观看时间降序，修复旧版本云端同步反转过的遗留错序
      historyStore.setState({
        entries: [...history].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)),
      });
    }

    const settings = await api.storage.get<Partial<Settings>>(KEY.settings);
    if (settings && JSON.stringify(settings) !== JSON.stringify(pickSettings(settingsStore.getState()))) {
      settingsStore.setState(settings);
    }

    const searchHistory = await api.storage.get<string[]>(KEY.searchHistory);
    if (searchHistory && JSON.stringify(searchHistory) !== JSON.stringify(searchHistoryStore.getState().items)) {
      searchHistoryStore.setState({ items: searchHistory });
    }
  } catch (err) {
    console.error('[hongguo] 恢复本地数据失败', err);
  } finally {
    // 同步 setState 期间保持抑制，微任务结束后解除（与 cloudPulling 解除模式一致）
    Promise.resolve().then(() => { hydrating = false; });
  }
}

/** 提取 settings 的持久化字段（与 wirePersistence 写盘字段一致，供水合对比） */
function pickSettings(s: Settings): Pick<Settings, 'autoNext' | 'defaultSpeed' | 'rememberProgress' | 'theme' | 'autoUpdate'> {
  const { autoNext, defaultSpeed, rememberProgress, theme, autoUpdate } = s;
  return { autoNext, defaultSpeed, rememberProgress, theme, autoUpdate };
}

/** 订阅变更并持久化 */
function wirePersistence(): void {
  favoritesStore.subscribe((s) => {
    void api.storage.set(KEY.favorites, s.items);
  });
  historyStore.subscribe((s) => {
    void api.storage.set(KEY.history, s.entries);
  });
  settingsStore.subscribe((s) => {
    const { autoNext, defaultSpeed, rememberProgress, theme, autoUpdate } = s;
    void api.storage.set(KEY.settings, { autoNext, defaultSpeed, rememberProgress, theme, autoUpdate });
    // 开关同步到主进程：true 开启定时检查 / false 关闭（自动更新任务 66）
    void api.updater.setEnabled(autoUpdate).catch(() => {});
  });
  searchHistoryStore.subscribe((s) => {
    void api.storage.set(KEY.searchHistory, s.items);
  });
}

// 模块加载即接线（renderer 单例）
void hydrateStores();
wirePersistence();
wireProgressReport();
wireFavoritesReport();
// 账号状态水合（登录态在主进程持久化，这里只刷新展示资料）；已登录则自动拉一次云端
// （任务 113 迭代：手机 App 看过的进度回桌面自动出现，无需手动「立即同步」）
void refreshAccountStatus().then(() => autoPullCloudIfLoggedIn());

// 播放器独立窗口写的历史/收藏：主窗口重新聚焦时从磁盘水合，保持两边一致；
// 同时节流拉取云端（多端进度回流，与磁盘水合对称）
window.addEventListener('focus', () => {
  void hydrateStores();
  autoPullCloudIfLoggedIn();
});

// ===== 账号（官网扫码登录 + 云同步） =====

export interface AccountUserState {
  userId: string;
  name: string;
  avatar?: string;
}

/**
 * 账号状态：主窗口 UI 单例（头像按钮 / 设置页登录卡片 / 扫码弹窗共用）。
 * 登录态本身在主进程 login-state + account_session 持久化，此处只缓存展示用资料。
 */
export const accountStore = createStore<{
  status: 'loading' | 'loggedOut' | 'loggedIn';
  user: AccountUserState | null;
  /** 扫码登录弹窗开关（顶栏头像 / 设置页卡片都能打开，弹窗挂在 Topbar） */
  loginModalOpen: boolean;
  /** 最近一次云端进度拉取时间戳（0 = 未同步过） */
  lastSyncAt: number;
  setLoginModalOpen: (v: boolean) => void;
}>((set) => ({
  status: 'loading',
  user: null,
  loginModalOpen: false,
  lastSyncAt: 0,
  setLoginModalOpen: (v) => set({ loginModalOpen: v }),
}));

/** 刷新账号状态（启动水合 / 登录成功 / 退出登录后调用） */
export async function refreshAccountStatus(): Promise<void> {
  try {
    const s = await api.account.status();
    accountStore.setState({
      status: s.loggedIn ? 'loggedIn' : 'loggedOut',
      user: s.user,
      lastSyncAt: s.savedAt ?? accountStore.getState().lastSyncAt,
    });
  } catch {
    accountStore.setState({ status: 'loggedOut', user: null });
  }
}

/**
 * 云端进度行 → 本地历史条目映射。
 * 云端 vidIndex 1 起 / 时间毫秒；本地 episodeIndex 0 起 / 秒。
 */
function cloudRowToEntry(row: CloudProgressRow): HistoryEntry {
  return {
    dramaId: row.seriesId,
    title: row.seriesTitle,
    coverUrl: row.coverUrl || '',
    episodeIndex: Math.max(0, (row.vidIndex || 1) - 1),
    episodeId: row.vid,
    positionSec: Math.floor((row.positionMs || 0) / 1000),
    durationSec: row.durationMs ? Math.floor(row.durationMs / 1000) : undefined,
    totalEpisodes: row.episodeCnt || undefined,
    updatedAt: row.lastWatchTime || Date.now(),
  };
}

/** 云端拉取期间置 true：抑制「拉取 → upsert → 上报」回声 */
let cloudPulling = false;

/**
 * 拉取云端播放进度并合并进本地历史（新者胜：云端 lastWatchTime 更新才覆盖本地）。
 * 登录成功后与设置页「立即同步」调用；返回合并进来的条数。
 * 墓碑抑制：云端已删记录的 read_progress 残留行（官方删除只清 read_history）不复活本地；
 * 删除后若云端时间戳反而更新（用户在其它端重新观看）→ 解除墓碑正常合并。
 */
export async function pullCloudHistory(): Promise<number> {
  // 删除差集扫描先行：本轮发现的云端删除立即写墓碑，随后的 read_progress 合并
  // （可能残留已删行）直接被墓碑抑制，避免「删了又拉回来」的同轮回声
  await sweepCloudDeletions();
  const rows = await api.account.history();
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const cloudDeleted = (await api.storage.get<Record<string, number>>(CLOUD_DELETED_KEY)) ?? {};
  let tombChanged = false;
  cloudPulling = true;
  let merged = 0;
  try {
    for (const row of rows) {
      const entry = cloudRowToEntry(row);
      const tomb = cloudDeleted[entry.dramaId];
      if (tomb !== undefined) {
        if ((entry.updatedAt || 0) <= tomb) continue; // 软删残留：不复活
        delete cloudDeleted[entry.dramaId]; // 删除后又有新观看 → 解除墓碑
        tombChanged = true;
      }
      const local = historyStore.getState().find(entry.dramaId);
      // 云端时间戳不比本地新（同剧已本地记录且更新）→ 跳过
      if (local && local.updatedAt >= entry.updatedAt) continue;
      historyStore.getState().upsert(entry);
      merged++;
    }
    // 排序修复（不改合并规则）：云端按最新在前返回，逐条头插会把顺序反转成最旧在前，
    // 导致首页/播放记录页显示错序。合并后统一按最后观看时间降序（最新优先）。
    historyStore.setState({
      entries: [...historyStore.getState().entries].sort(
        (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0),
      ),
    });
  } finally {
    // 微任务结束后解除抑制（upsert 同步触发订阅，此时上报已被抑制）
    Promise.resolve().then(() => { cloudPulling = false; });
  }
  if (tombChanged) void api.storage.set(CLOUD_DELETED_KEY, cloudDeleted);
  if (merged > 0) accountStore.setState({ lastSyncAt: Date.now() });
  return merged;
}

// ===== 播放记录删除（本地 + 云端软删同步） =====

/** 云端删除墓碑持久化键：dramaId → 删除时刻（抑制 read_progress 残留复活，见 pullCloudHistory） */
const CLOUD_DELETED_KEY = 'cloudHistoryDeleted';

/** 云端可见集快照持久化键：dramaId → 上次完整全量拉取时的云端 updatedAt。
 *  删除差集判定源：快照里有、本次全量视图没有 = 云端已被删除（手机端/其它设备），
 *  即使本地仍有记录也要删除（「新者胜」只增不删的合并不会传导云端删除，用户反馈 bug） */
const CLOUD_SEEN_KEY = 'cloudHistorySeen';

/** 云端收藏可见集快照持久化键：seriesId → favoritedAt（收藏删除差集判定源） */
const CLOUD_FAV_SEEN_KEY = 'cloudFavoritesSeen';

/** 本地收藏基线持久化键：seriesId → 本地加收藏时刻/云端 favoritedAt（本地新收藏保护） */
const FAV_ADDED_AT_KEY = 'cloudFavAddedAt';

/** 快照/墓碑容量上限：超出淘汰最旧（防无界增长） */
const CLOUD_DELETED_MAX = 400;

/** 云端删除单批上限（read_history/update 单请求条数，jackotom 同款） */
const CLOUD_DELETE_BATCH = 50;

/** 全量分页读取页数上限（5 页 × 50 = 250 ≥ 本地历史上限 200；超限视为视图不完整） */
const CLOUD_SWEEP_PAGES = 5;

/** 载剪地图到容量上限（按键值时间升序淘汰最旧） */
function pruneTimedMap(map: Record<string, number>, max: number): void {
  const keys = Object.keys(map);
  if (keys.length <= max) return;
  keys.sort((a, b) => (map[a] ?? 0) - (map[b] ?? 0));
  for (const k of keys.slice(0, keys.length - max)) delete map[k];
}

/**
 * 云端删除差集扫描：全量读 read_history（官方历史页同源，软删行已消失），
 * 与上次可见集快照对比——快照里有、本次没有 = 云端已删除 → 删除本地对应记录并写墓碑
 * （抑制 read_progress 残留在本次/后续合并中复活）。
 * 保守纪律（防误删本地独有记录）：
 * - 视图不完整（分页超限仍 has_more）→ 跳过本轮扫描且不更新快照（部分视图判删除会误删）
 * - 本地记录 updatedAt > 快照时间（本地有未上传的新观看）→ 本地优先保留（上传后云端自然恢复）
 * - 仅删除「上次同步时确实存在于云端」的条目；本地独有（登录前观看/上传失败）永不受影响
 */
async function sweepCloudDeletions(): Promise<void> {
  const full = await api.account.historyFull();
  if (!full.ok || !full.complete) return;
  const seen = (await api.storage.get<Record<string, number>>(CLOUD_SEEN_KEY)) ?? {};
  const visible = new Map(full.rows.map((row) => [row.seriesId, row.lastWatchTime || 0]));
  const gone = Object.keys(seen).filter((id) => !visible.has(id));
  if (gone.length > 0) {
    const cloudDeleted = (await api.storage.get<Record<string, number>>(CLOUD_DELETED_KEY)) ?? {};
    const at = Date.now();
    for (const id of gone) {
      const local = historyStore.getState().find(id);
      // 本地有未上传的新观看（updatedAt 晚于快照时的云端值）→ 本地优先，不删
      if (local && local.updatedAt > (seen[id] ?? 0)) continue;
      cloudDeleted[id] = at;
      if (local) historyStore.getState().remove(id);
    }
    pruneTimedMap(cloudDeleted, CLOUD_DELETED_MAX);
    void api.storage.set(CLOUD_DELETED_KEY, cloudDeleted);
  }
  // 更新可见集快照（仅完整视图才更新；容量与墓碑同上限）
  const nextSeen: Record<string, number> = {};
  for (const [id, ts] of visible) nextSeen[id] = ts;
  pruneTimedMap(nextSeen, CLOUD_DELETED_MAX);
  void api.storage.set(CLOUD_SEEN_KEY, nextSeen);
}

/** 删除结果：cloud=undefined 表示未登录（仅本地删除生效） */
export interface HistoryDeleteOutcome {
  removed: number;
  cloud?: { confirmed: number; unconfirmed: number; failed: number };
}

/**
 * 删除播放记录（本地 + 云端）：播放历史页单条删除与清空共用。
 * 本地即时移除；已登录时按 50 条/批提交云端软删（read_history/update +
 * is_delete:true/use_soft_delete:true，回读核对 confirmed），confirmed 的
 * 条目写入墓碑（抑制后续云端拉取把 read_progress 残留行合并复活）。
 * @param dramaIds - 剧集编号列表
 */
export async function deleteHistoryEverywhere(dramaIds: string[]): Promise<HistoryDeleteOutcome> {
  const ids = [...new Set(dramaIds.filter(Boolean))];
  if (!ids.length) return { removed: 0 };
  // 删除前快照：云端删除载荷需要 vid/vid_index/进度/时间（缺省项服务层补 0 也能提交）
  const snap = new Map(historyStore.getState().entries.map((e) => [e.dramaId, e]));
  historyStore.setState((s) => ({ entries: s.entries.filter((x) => !ids.includes(x.dramaId)) }));
  const cloudDeleted = (await api.storage.get<Record<string, number>>(CLOUD_DELETED_KEY)) ?? {};
  const outcome = { confirmed: 0, unconfirmed: 0, failed: 0 };
  let needLogin = false;
  let tombTouched = false;
  for (let i = 0; i < ids.length; i += CLOUD_DELETE_BATCH) {
    const chunk = ids.slice(i, i + CLOUD_DELETE_BATCH);
    const entries = chunk.map((id) => {
      const e = snap.get(id);
      return {
        series_id: id,
        vid: e?.episodeId || '',
        vid_index: (e?.episodeIndex ?? 0) + 1,
        position_ms: Math.round((e?.positionSec ?? 0) * 1000),
        watched_at: e?.updatedAt ?? 0,
      };
    });
    try {
      const r = await api.account.deleteCloudHistory(entries);
      if (r.need_login) { needLogin = true; break; }
      if (!r.ok) { outcome.failed += chunk.length; continue; }
      if (r.confirmed) {
        outcome.confirmed += r.deleted || chunk.length;
        const at = Date.now();
        for (const id of chunk) cloudDeleted[id] = at;
        tombTouched = true;
      } else {
        outcome.unconfirmed += chunk.length;
      }
    } catch {
      outcome.failed += chunk.length;
    }
  }
  if (tombTouched) {
    pruneTimedMap(cloudDeleted, CLOUD_DELETED_MAX);
    void api.storage.set(CLOUD_DELETED_KEY, cloudDeleted);
  }
  return ids.length
    ? { removed: ids.length, cloud: needLogin ? undefined : outcome }
    : { removed: 0 };
}

/** 删除结果 → 用户可读文案（未登录仅本地生效；confirmed=已回读核对云端已删） */
export function deleteHistoryToastText(outcome: HistoryDeleteOutcome, clearAll: boolean): string {
  if (!outcome.cloud) return clearAll ? '已清空播放历史' : '已删除该记录';
  const { confirmed, unconfirmed, failed } = outcome.cloud;
  if (failed > 0) return clearAll ? '已清空本地历史，云端删除失败，请稍后重试' : '本地已删除，云端删除失败，请稍后重试';
  if (confirmed > 0) return clearAll ? '已清空播放历史（已同步云端）' : '已删除该记录（已同步云端）';
  if (unconfirmed > 0) return clearAll ? '已清空本地历史，云端删除结果待确认' : '本地已删除，云端删除结果待确认';
  return clearAll ? '已清空播放历史' : '已删除该记录';
}

/** 进度上报防抖（本地 5s 节流写历史，云端无需同频） */
const REPORT_DEBOUNCE_MS = 8000;
let reportTimer: ReturnType<typeof setTimeout> | null = null;

/** 上报基线 = 已（将要）上报的最新条 updatedAt。仅当最新条时间真正前进（=本地发生了
 *  真实观看行为，saveProgress 的 updatedAt 恒为 now）才布防抖上报；水合/排序/云端合并
 *  等 setState 不推进最大时间戳 → 不再触发"空上报"把最近一条的时间盖成上报时刻。
 *  供 resetProgressReport（登出/重登）复位。 */
let reportBaselineAt: number | null = null;

/** 进度上报入参构造（缺 vid/序号的脏数据直接跳过） */
function entryToReport(e: HistoryEntry): Parameters<typeof api.account.reportProgress>[0] | null {
  if (!e.dramaId || !e.episodeId) return null;
  return {
    seriesId: e.dramaId,
    vid: e.episodeId,
    episodeIndex: e.episodeIndex + 1,
    positionSec: e.positionSec,
    durationSec: e.durationSec,
    episodeCount: e.totalEpisodes,
    title: e.title,
  };
}

/** 进度上报重置（防抖取消 + 云端拉取抑制解除；退出登录 / 登录成功后调用） */
export function resetProgressReport(): void {
  if (reportTimer) { clearTimeout(reportTimer); reportTimer = null; }
  if (favReportTimer) { clearTimeout(favReportTimer); favReportTimer = null; }
  cloudPulling = false;
  reportBaselineAt = null; // 重登后由下一次回调重新建立基线
}

/**
 * 退出登录时重置云同步元数据（issue #6 修复，对齐 N3urda/hongguoTV 登出语义）：
 * 清历史墓碑（CLOUD_DELETED_KEY）与自动拉取节流——重登后云端全量水合不再被
 * 上一账号周期的墓碑抑制；保留删除差集扫描的可见集快照（CLOUD_SEEN_KEY /
 * CLOUD_FAV_SEEN_KEY）与收藏时刻登记（FAV_ADDED_AT_KEY），让重登首次扫描
 * 立即把「云端已删、本地还在」的记录传导删除并抑制 read_progress 残留行复活。
 * @returns {void}
 */
export function resetCloudSyncState(): void {
  lastAutoPullAt = 0;
  resetProgressReport();
  void api.storage.set(CLOUD_DELETED_KEY, {});
}

/**
 * 云端进度上报接线：本地历史每次变更 → 防抖 8s 后把最新一条上报云端。
 * 未登录时服务端自动 no-op（返回 false），渲染层无需关心登录态。
 */
function wireProgressReport(): void {
  historyStore.subscribe((s) => {
    const latest = s.entries[0];
    if (!latest) return;
    // 基线推进判断先行（抑制期间也要推进基线：云端合并/水合载入的"别人的新记录"
    // 不是本地观看行为，只登记不上报；否则解除抑制后的首次真实播放会被当基线吞掉）
    const advanced = reportBaselineAt === null || latest.updatedAt > reportBaselineAt;
    if (advanced) reportBaselineAt = latest.updatedAt;
    // 水合/云端拉取期间的变更不是本地观看行为：不触发上报
    if (cloudPulling || hydrating) return;
    if (!advanced) return;
    if (reportTimer) clearTimeout(reportTimer);
    reportTimer = setTimeout(() => {
      reportTimer = null;
      const input = entryToReport(s.entries[0] ?? latest);
      if (input) void api.account.reportProgress(input).catch(() => {});
    }, REPORT_DEBOUNCE_MS);
  });
}

/**
 * 拉取云端收藏并合并进本地收藏（并集策略：本地没有的从云端补上，不做删除；
 * 本地的增删由订阅自动上报云端）。返回补进来的条数。
 * 先行执行删除差集扫描：云端（手机端等）取消的收藏同步删除本地——
 * 「并集只增不删」不会传导云端取消（用户反馈 bug）。
 * 合并源改用全量分页视图（ favorites() 首页仅 20 条，长书架后半部分此前永远合不进来）。
 */
export async function pullCloudFavorites(): Promise<number> {
  await sweepCloudFavoriteDeletions();
  const full = await api.account.favoritesFull();
  if (!full.ok || full.rows.length === 0) return 0;
  cloudPulling = true;
  let merged = 0;
  let addedTouched = false;
  const favAddedAt = (await api.storage.get<Record<string, number>>(FAV_ADDED_AT_KEY)) ?? {};
  try {
    for (const row of full.rows) {
      if (!row.seriesId) continue;
      const cur = favoritesStore.getState().items;
      if (cur[row.seriesId]) continue;
      favoritesStore.setState((s) => ({
        items: {
          ...s.items,
          [row.seriesId]: {
            id: row.seriesId,
            title: row.title,
            coverUrl: row.coverUrl || '',
            totalEpisodes: row.episodeCnt || null,
            tags: [],
          },
        },
      }));
      // 登记收藏基线（云端 favoritedAt）：删除差集扫描据此识别「本地更新的收藏」不误删
      favAddedAt[row.seriesId] = row.favoritedAt || Date.now();
      addedTouched = true;
      merged++;
    }
  } finally {
    Promise.resolve().then(() => { cloudPulling = false; });
  }
  if (addedTouched) {
    pruneTimedMap(favAddedAt, CLOUD_DELETED_MAX);
    void api.storage.set(FAV_ADDED_AT_KEY, favAddedAt);
  }
  if (merged > 0) accountStore.setState({ lastSyncAt: Date.now() });
  return merged;
}

/**
 * 云端收藏删除差集扫描：全量读书架（info/list 端点，软删行已消失），
 * 与上次可见集快照对比——快照里有、本次没有 = 云端已取消收藏 → 删除本地收藏。
 * 保守纪律与播放记录差集一致：视图不完整跳过且不更新快照；
 * 本地收藏时刻（favAddedAt）晚于快照值（本地刚加、上报在途）→ 本地优先保留。
 * 书架读取是唯一事实源（无 read_progress 式残留），无需墓碑；
 * 扫描期间置 cloudPulling 抑制本地移除触发云端取消上报的回声。
 */
async function sweepCloudFavoriteDeletions(): Promise<void> {
  const full = await api.account.favoritesFull();
  if (!full.ok || !full.complete) return;
  const seen = (await api.storage.get<Record<string, number>>(CLOUD_FAV_SEEN_KEY)) ?? {};
  const visible = new Map(full.rows.map((row) => [row.seriesId, row.favoritedAt || 0]));
  const gone = Object.keys(seen).filter((id) => !visible.has(id));
  if (gone.length > 0) {
    const favAddedAt = (await api.storage.get<Record<string, number>>(FAV_ADDED_AT_KEY)) ?? {};
    cloudPulling = true;
    try {
      for (const id of gone) {
        // 本地刚加的收藏（晚于快照时的云端收藏时刻）→ 本地优先，不删
        if ((favAddedAt[id] ?? 0) > (seen[id] ?? 0)) continue;
        favoritesStore.setState((s) => {
          if (!s.items[id]) return s;
          const next = { ...s.items };
          delete next[id];
          return { items: next };
        });
      }
    } finally {
      Promise.resolve().then(() => { cloudPulling = false; });
    }
  }
  const nextSeen: Record<string, number> = {};
  for (const [id, ts] of visible) nextSeen[id] = ts;
  pruneTimedMap(nextSeen, CLOUD_DELETED_MAX);
  void api.storage.set(CLOUD_FAV_SEEN_KEY, nextSeen);
}

/**
 * 云端全量拉取：播放进度 + 收藏一次同步（登录成功 / 手动「立即同步」入口）。
 */
export async function pullCloudAll(): Promise<{ history: number; favorites: number }> {
  // 两个接口独立请求， singly 失败互不阻塞（Promise.allSettled 语义）
  const [h, f] = await Promise.allSettled([pullCloudHistory(), pullCloudFavorites()]);
  return {
    history: h.status === 'fulfilled' ? h.value : 0,
    favorites: f.status === 'fulfilled' ? f.value : 0,
  };
}

// ── 启动/聚焦自动云同步（任务 113 迭代） ──
/** 自动拉取最小间隔：10 分钟内重复聚焦不重复请求云端 */
const AUTO_PULL_MIN_INTERVAL_MS = 10 * 60 * 1000;
let lastAutoPullAt = 0;

/**
 * 已登录时自动拉取云端进度/收藏（节流 + 静默失败）：启动水合与窗口聚焦时调用，
 * 让手机 App 等其它端写入的进度自动回流本地；未登录/冷却中直接跳过。
 * @returns {void}
 */
function autoPullCloudIfLoggedIn(): void {
  if (accountStore.getState().status !== 'loggedIn') return;
  const now = Date.now();
  if (now - lastAutoPullAt < AUTO_PULL_MIN_INTERVAL_MS) return;
  lastAutoPullAt = now;
  void pullCloudAll().catch(() => {});
}

/** 收藏上报防抖（与进度上报同模式，批量合并 3s 内的增删） */
const FAV_REPORT_DEBOUNCE_MS = 3000;
let favReportTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * 云端收藏上报接线：本地收藏每次增删 → 防抖 3s 后批量写入云端书架。
 * 未登录时服务端 no-op；云端拉取期间抑制（防「拉取 → setState → 上报」回声）。
 */
function wireFavoritesReport(): void {
  favoritesStore.subscribe((s, prev) => {
    // hydrating：focus 重水合会把播放器窗口写的收藏当"新增"重报一遍（prev 是水合前快照）
    if (cloudPulling || hydrating) return;
    const added = Object.keys(s.items).filter((id) => !prev.items[id]);
    const removed = Object.keys(prev.items).filter((id) => !s.items[id]);
    if (added.length === 0 && removed.length === 0) return;
    // 本地加收藏基线登记（立即持久化，不等上报）：删除差集扫描据此识别
    // 「本地刚加、上报在途/手机端已取消后本地重新收藏」的场景，本地优先不误删
    if (added.length > 0) {
      void (async () => {
        const favAddedAt = (await api.storage.get<Record<string, number>>(FAV_ADDED_AT_KEY)) ?? {};
        const at = Date.now();
        for (const id of added) favAddedAt[id] = at;
        pruneTimedMap(favAddedAt, CLOUD_DELETED_MAX);
        void api.storage.set(FAV_ADDED_AT_KEY, favAddedAt);
      })();
    }
    if (favReportTimer) clearTimeout(favReportTimer);
    favReportTimer = setTimeout(() => {
      favReportTimer = null;
      for (const id of added) void api.account.setFavorite(id, true).catch(() => {});
      for (const id of removed) void api.account.setFavorite(id, false).catch(() => {});
    }, FAV_REPORT_DEBOUNCE_MS);
  });
}

// ===== React hooks =====
export const useFavorites = () => useStore(favoritesStore);
export const useHistory = () => useStore(historyStore);
export const useSettings = () => useStore(settingsStore);
export const useSearchHistory = () => useStore(searchHistoryStore);
export const useAccount = () => useStore(accountStore);
