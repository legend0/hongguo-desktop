import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
} from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api } from '../api';
import { useCacheLocation } from '../components/KeepAlive';
import { DramaCardView } from '../components/DramaCard';
import { ListShell } from '../components/ListShell';
import { usePagedList } from '../hooks/usePagedList';
import { CATEGORY_MAINS } from '../types';
import type { CategoryOption, CategoryFilterGroup, CategorySub } from '../types';
import type { DramaCard } from '../types';

/**
 * 分类页：主分类由侧边栏直达（/category/:main）。
 * 多维筛选（选项全部来自 App 协议 selector_rows 动态下发，不硬编码）：
 * - 右上工具区：状态/上新/频道 三组平铺下拉 + 排序分段控件（最热/最新）
 * - 类型/背景/设定：位于滚动区内随列表滚走（topSlot），滚出视口且存在选中词时，
 *   顶部悬浮一行选中词指示条（关闭仅隐藏指示条本身，不影响列表与筛选）；
 *   选中仅高亮不改变位置；选中项在「更多」层内时更多按钮高亮并显示选中项名称
 * - 「重置筛选」位于右上工具区（上新下拉左侧），任一筛选激活时显示
 * 筛选状态全部同步 URL query（?sub=&sort=&status=...），刷新/回退不丢，外链可直达。
 */

/** UI 维度 → App 协议 select_items 键（题材 theme 由 sub 参数独立承载） */
const API_KEY = {
  status: 'creation_status',
  time: 'online_time',
  gender: 'gender',
  epoch: 'category_dim_epoch',
  role: 'category_dim_role',
} as const;

function withAll(options: CategoryOption[]): CategoryOption[] {
  return options.some((o) => o.id === '') ? options : [{ id: '', label: '全部' }, ...options];
}

/** 悬浮层/下拉的点击外部关闭 + Esc 关闭 */
function useDismiss(open: boolean, onClose: () => void, ref: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('click', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('click', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose, ref]);
}

/** 右上角单组筛选下拉（状态/上新/频道；单选即生效） */
function QDropdown({
  label, options, value, onChange,
}: {
  label: string;
  options: CategoryOption[];
  value: string;
  onChange: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  useDismiss(open, () => setOpen(false), wrapRef);
  const active = options.find((o) => o.id === value);
  return (
    <div className="cat-dd" ref={wrapRef}>
      <button
        type="button"
        className={`cat-dd-btn${value && active ? ' set' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title={value && active ? `${label}：${active.label}` : label}
      >
        {value && active ? `${label}：${active.label}` : label}
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        </svg>
      </button>
      {open ? (
        <div className="cat-dd-panel">
          {options.map((o) => (
            <button
              key={o.id || 'all'}
              type="button"
              className={`cat-dd-opt${(value || '') === o.id ? ' on' : ''}`}
              onClick={() => {
                onChange(o.id);
                setOpen(false);
              }}
            >
              {o.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** 单行维度 chips：单行裁切 + 「更多」悬浮层（只收纳未显示项）；选中仅高亮不改变位置 */
function DimRow({
  name, options, value, onChange,
}: {
  name: string;
  options: CategoryOption[];
  value: string;
  onChange: (id: string) => void;
}) {
  const clipRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const widths = useRef(new Map<string, number>());
  /** -1 = 未测量（全量渲染），≥0 = 行内可见条数 */
  const [visible, setVisible] = useState(-1);
  const [flyOpen, setFlyOpen] = useState(false);
  const lockRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const recompute = useCallback(() => {
    const clip = clipRef.current;
    if (!clip) return;
    const GAP = 6;
    // 「更多」按钮实际宽度优先（选中项在更多层时文案变长），未渲染时按默认占位
    const MORE_W = Math.max(56, moreRef.current?.offsetWidth || 0);
    const fit = (reserve: number) => {
      let used = 0;
      for (let i = 0; i < options.length; i++) {
        const w = widths.current.get(options[i].id);
        if (w === undefined) return -1; // 宽度未采集，需先全量渲染
        used += w + GAP;
        if (used > clip.clientWidth - reserve) return i;
      }
      return options.length;
    };
    let idx = fit(0);
    if (idx === -1) {
      setVisible(-1); // 全量渲染后本 effect 会再次执行完成测量
      return;
    }
    if (idx < options.length) idx = fit(MORE_W); // 「更多」按钮占位后二次裁切
    setVisible(idx);
  }, [options]);

  // 每次渲染后重算：首渲染采集全量宽度；有缓存后纯算术（渲染 → 布局测量 → 切片）
  useLayoutEffect(() => {
    recompute();
  });

  // 容器宽度变化（窗口/侧栏切换）重排
  useEffect(() => {
    const clip = clipRef.current;
    if (!clip || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => recompute());
    ro.observe(clip);
    return () => ro.disconnect();
  }, [recompute]);

  const setChipRef = useCallback((el: HTMLButtonElement | null, id: string) => {
    // display:none 的隐藏 chip 读宽为 0，不会污染缓存
    if (el && el.offsetWidth > 0) widths.current.set(id, el.offsetWidth);
  }, []);

  const clearTimer = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };
  useEffect(() => clearTimer, []);

  const hidden = visible < 0 ? [] : options.slice(visible);
  const hasMore = hidden.length > 0;
  // 选中项落在「更多」悬浮层内时：更多按钮高亮并显示选中项名称
  const selectedOpt = value ? options.find((o) => o.id === value) : null;
  const selectedHidden = !!(selectedOpt && hidden.some((o) => o.id === selectedOpt.id));
  const chip = (o: CategoryOption, i: number) => (
    <button
      key={o.id || 'all'}
      ref={(el) => setChipRef(el, o.id)}
      type="button"
      className={`chip${(value || '') === o.id ? ' on' : ''}`}
      style={visible >= 0 && i >= visible ? { display: 'none' } : undefined}
      onClick={() => onChange(o.id === value ? '' : o.id)}
    >
      {o.label}
    </button>
  );

  return (
    <div className="cat-row">
      <span className="cat-gname">{name}</span>
      <div className="cat-clip" ref={clipRef}>
        {options.map(chip)}
      </div>
      <div className="cat-more-wrap">
        {hasMore ? (
          <button
            ref={moreRef}
            type="button"
            className={`cat-more${flyOpen ? ' open' : ''}${selectedHidden ? ' on' : ''}`}
            onMouseEnter={() => {
              clearTimer();
              if (!lockRef.current) setFlyOpen(true);
            }}
            onMouseLeave={() => {
              if (!lockRef.current) {
                timerRef.current = setTimeout(() => setFlyOpen(false), 400);
              }
            }}
            onClick={() => {
              lockRef.current = !lockRef.current;
              if (!lockRef.current) setFlyOpen(false);
            }}
          >
            {selectedHidden && selectedOpt ? `更多:${selectedOpt.label}` : `更多(${hidden.length})`}
          </button>
        ) : null}
        {flyOpen && hasMore ? (
          <div
            className="cat-fly"
            onMouseEnter={clearTimer}
            onMouseLeave={() => {
              if (!lockRef.current) {
                timerRef.current = setTimeout(() => setFlyOpen(false), 400);
              }
            }}
          >
            <div className="cat-fly-opts">
              {hidden.map((o) => (
                <button
                  key={o.id || 'all'}
                  type="button"
                  className={`cat-fly-opt${(value || '') === o.id ? ' on' : ''}`}
                  onClick={() => {
                    onChange(o.id === value ? '' : o.id);
                    if (!lockRef.current) setFlyOpen(false);
                  }}
                >
                  {o.label}
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function CategoryPage() {
  const { main = 'real-drama' } = useParams();
  // 缓存页地址读取必须走 useCacheLocation：快照 <Routes location> 内 useSearchParams
  // 被 react-router 的 scoped 伪 location 遮蔽（search 恒为空且永不更新），筛选全失效
  const cacheLoc = useCacheLocation();
  const navigate = useNavigate();
  const searchParams = useMemo(() => new URLSearchParams(cacheLoc.search), [cacheLoc.search]);
  const get = (k: string) => searchParams.get(k) ?? '';
  const sub = get('sub');
  const sort = get('sort');
  const status = get('status');
  const time = get('time');
  const gender = get('gender');
  const epoch = get('epoch');
  const role = get('role');

  /** 基于当前快照 search 整包写入（保留其他参数），replace 不产生历史记录 */
  const setSearch = useCallback(
    (mutate: (p: URLSearchParams) => void) => {
      const p = new URLSearchParams(searchParams);
      mutate(p);
      const qs = p.toString();
      navigate(qs ? `?${qs}` : '?', { replace: true });
    },
    [searchParams, navigate],
  );

  const setParam = useCallback((key: string, v: string) => {
    setSearch((p) => {
      if (v) p.set(key, v);
      else p.delete(key);
    });
  }, [setSearch]);

  const reset = useCallback(() => setSearch((p) => p.forEach((_, k) => p.delete(k))), [setSearch]);

  /** 渲染层 UI 维度 → App 协议 select_items 组合 */
  const apiFilters = useMemo(() => {
    const f: Record<string, string> = {};
    if (sort) f.sort = sort;
    if (status) f[API_KEY.status] = status;
    if (time) f[API_KEY.time] = time;
    if (gender) f[API_KEY.gender] = gender;
    if (epoch) f[API_KEY.epoch] = epoch;
    if (role) f[API_KEY.role] = role;
    return f;
  }, [sort, status, time, gender, epoch, role]);

  const { items, meta, loading, loadingMore, error, hasMore, loadMore, retryMore, reload } =
    usePagedList<DramaCard, { subs: CategorySub[]; filterGroups: CategoryFilterGroup[] }>(
      (page) =>
        api
          .getCategory(main, sub || undefined, page, Object.keys(apiFilters).length ? apiFilters : undefined)
          .then((r) => ({ items: r.items, hasMore: r.hasMore, meta: { subs: r.subs, filterGroups: r.filterGroups ?? [] } })),
      `${main}|${sub}|${JSON.stringify(apiFilters)}`,
    );

  const groups = meta?.filterGroups ?? [];
  const byType = useMemo(() => new Map(groups.map((g) => [g.type, g])), [groups]);
  const groupOpts = useCallback(
    (type: string, fallback?: CategoryOption[]): CategoryOption[] | null => {
      const g = byType.get(type);
      if (g && g.options.length) return withAll(g.options);
      return fallback && fallback.length ? withAll(fallback) : null;
    },
    [byType],
  );

  // 题材行兜底：面板缺 theme 行时退回 subs（Web 备用通道只有 genres）
  const themeFallback = useMemo(
    () => (meta?.subs ?? []).filter((s) => s.key).map((s) => ({ id: s.key, label: s.label })),
    [meta?.subs],
  );
  const themeOpts = groupOpts('category_dim_theme', themeFallback);
  const epochOpts = groupOpts('category_dim_epoch');
  const roleOpts = groupOpts('category_dim_role');
  const statusOpts = groupOpts('creation_status');
  const timeOpts = groupOpts('online_time');
  const genderOpts = groupOpts('gender');
  const sortGroup = byType.get('sort');
  // 默认项以服务端 selected 为准（选项顺序不保证默认在首位，不能用 index 判断）
  const sortDefault = sortGroup?.selected || sortGroup?.options[0]?.id || '';
  const sortActive = sort || sortDefault;

  const anyActive = Boolean(sub || sort || status || time || gender || epoch || role);
  const label = CATEGORY_MAINS.find((m) => m.key === main)?.label ?? '分类';

  // ===== 筛选行随列表滚动 + 滚出视口后的顶部选中词指示条 =====
  const rowsRef = useRef<HTMLDivElement>(null);
  const [rowsOffscreen, setRowsOffscreen] = useState(false);
  const [barClosed, setBarClosed] = useState(false);
  const rowsPresent = !!(themeOpts || epochOpts || roleOpts);
  useEffect(() => {
    if (!rowsPresent) {
      setRowsOffscreen(false);
      return;
    }
    const el = rowsRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => setRowsOffscreen(!(entries[0]?.isIntersecting ?? true)),
      { root: el.closest('.list-body') ?? null, threshold: 0 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [rowsPresent]);

  /** 当前选中的筛选词（类型/背景/设定三维） */
  const selTerms = useMemo(() => {
    const out: { dim: string; label: string }[] = [];
    const term = (dim: string, opts: CategoryOption[] | null, v: string) => {
      if (!v) return;
      out.push({ dim, label: opts?.find((o) => o.id === v)?.label ?? v });
    };
    term('类型', themeOpts, sub);
    term('背景', epochOpts, epoch);
    term('设定', roleOpts, role);
    return out;
  }, [themeOpts, epochOpts, roleOpts, sub, epoch, role]);
  const termsKey = selTerms.map((t) => t.label).join('|');
  // 筛选词变化时重新显示指示条（关闭只对当前组合生效）
  useEffect(() => setBarClosed(false), [termsKey]);
  // 回到顶部（筛选行重新可见）后再次滚出时重新显示——关闭只生效到本次滚出结束
  useEffect(() => {
    if (!rowsOffscreen) setBarClosed(false);
  }, [rowsOffscreen]);
  const showBar = rowsOffscreen && selTerms.length > 0 && !barClosed;

  return (
    <ListShell
      head={
        <>
          <div className="section-head">
            <h2>{label}</h2>
            <div className="cat-tools">
              {anyActive ? (
                <button type="button" className="cat-reset show" onClick={reset}>
                  重置筛选
                </button>
              ) : null}
              {statusOpts ? <QDropdown label="状态" options={statusOpts} value={status} onChange={(v) => setParam('status', v)} /> : null}
              {timeOpts ? <QDropdown label="上新" options={timeOpts} value={time} onChange={(v) => setParam('time', v)} /> : null}
              {genderOpts ? <QDropdown label="频道" options={genderOpts} value={gender} onChange={(v) => setParam('gender', v)} /> : null}
              {sortGroup && sortGroup.options.length ? (
                <div className="cat-seg" role="group" aria-label="排序">
                  {sortGroup.options.map((o) => (
                    <button
                      key={o.id}
                      type="button"
                      className={sortActive === o.id ? 'on' : ''}
                      onClick={() => setParam('sort', o.id === sortDefault ? '' : o.id)}
                    >
                      {o.label}
                    </button>
                  ))}
                </div>
              ) : null}
              <span className="cat-count">已加载 {items.length} 部</span>
            </div>
          </div>
        </>
      }
      topSlot={
        <>
          {rowsPresent ? (
            <div className="cat-rows" ref={rowsRef}>
              {themeOpts ? <DimRow name="类型" options={themeOpts} value={sub} onChange={(v) => setParam('sub', v)} /> : null}
              {epochOpts ? <DimRow name="背景" options={epochOpts} value={epoch} onChange={(v) => setParam('epoch', v)} /> : null}
              {roleOpts ? <DimRow name="设定" options={roleOpts} value={role} onChange={(v) => setParam('role', v)} /> : null}
            </div>
          ) : null}
          {/* 筛选行滚出视口后的顶部指示条：只展示选中词，关闭仅隐藏本条不影响列表 */}
          {showBar ? (
            <div className="cat-indicator-slot">
              <div className="cat-indicator">
                {selTerms.map((t) => (
                  <span key={t.dim} className="cat-ind-term">
                    <span className="cat-ind-dim">{t.dim}</span>
                    {t.label}
                  </span>
                ))}
                <button
                  type="button"
                  className="cat-ind-close"
                  aria-label="关闭筛选指示"
                  title="关闭筛选指示"
                  onClick={() => setBarClosed(true)}
                >
                  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                    <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                  </svg>
                </button>
              </div>
            </div>
          ) : null}
        </>
      }
      loading={loading}
      loadingMore={loadingMore}
      hasMore={hasMore}
      error={error}
      hasItems={items.length > 0}
      onRetry={reload}
      onRetryMore={retryMore}
      onLoadMore={loadMore}
      contentKey={items.length}
      empty={
        items.length === 0 && !loading ? (
          <div className="center-tip">
            该筛选组合暂无内容
            {anyActive ? (
              <button
                type="button"
                className="cat-reset"
                style={{ display: 'inline', marginLeft: 8 }}
                onClick={reset}
              >
                清空筛选
              </button>
            ) : null}
          </div>
        ) : null
      }
    >
      <div className="grid">
        {items.map((d) => (
          <DramaCardView key={d.id} drama={d} />
        ))}
      </div>
    </ListShell>
  );
}
