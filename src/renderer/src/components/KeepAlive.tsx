import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';
import { useLocation, type Location } from 'react-router-dom';

/**
 * 自研 KeepAlive（任务 79）：列表/内容页「真实返回」——跳详情再返回时
 * 复用 DOM 与状态（滚动位置、已加载数据、筛选条件），不重新加载请求。
 *
 * 原理（display 切换，非常用第三方库的 portal 方案）：
 * - 每个缓存路由首次访问时记录 location 快照，之后常驻渲染（各自的 <Routes location={快照}>）；
 * - 非当前路由的缓存层 display:none 隐藏（DOM 保留，组件不卸载，effect 不重跑）；
 * - app-main 共享滚动位置与 ListShell 内部滚动位置在失活前记录、激活后下一帧写回。
 *
 * 注意：缓存页组件内不要使用 useLocation/useSearchParams——react-router v6 会对
 * 传入 location prop 的 <Routes> 再包一层 LocationContext.Provider（scoped 伪 location，
 * value 固定 { pathname:'/', search:'', hash:'' } 且永不更新），useLocation/useSearchParams
 * 读到的是这个伪值而非真实地址。缓存页读取地址一律用 useCacheLocation()（跟随快照，
 * 激活层由 App 同步为真实地址）；写入用 useNavigate()。
 */

/** 缓存层激活状态上下文：缓存页组件据此暂停轮播/恢复滚动等（true=当前可见） */
const CacheActiveContext = createContext(true);

/** 缓存层地址上下文：App 传入该层快照 location（激活层同步为真实地址） */
const CacheLocationContext = createContext<Location | null>(null);

/** 读当前缓存层激活（可见）状态 */
export function useCacheActive(): boolean {
  return useContext(CacheActiveContext);
}

/**
 * 读缓存页当前地址：激活层返回 App 同步的真实地址（筛选 query 变化可感知），
 * 休眠层返回该层快照；非缓存渲染环境回退真实 useLocation。
 */
export function useCacheLocation(): Location {
  const loc = useContext(CacheLocationContext);
  const real = useLocation();
  return loc ?? real;
}

/**
 * 解析地址对应的缓存键；非缓存路由返回 null。
 * 键格式含动态参数（category:real-drama / rank:hot-drama / actor:123 / search:?keyword=xx），
 * 不同参数 = 不同缓存实例，各自独立保留进度。
 * @param {string} pathname - 路由路径
 * @param {string} search - 查询串（含 ?）
 * @returns {string|null} 缓存键；非缓存路由返回 null
 */
export function cacheKeyOf(pathname: string, search: string): string | null {
  if (pathname === '/') return 'home';
  const category = pathname.match(/^\/category\/([^/]+)$/);
  if (category) return `category:${decodeURIComponent(category[1])}`;
  const rank = pathname.match(/^\/rank(?:\/([^/]+))?$/);
  if (rank) return `rank:${rank[1] ? decodeURIComponent(rank[1]) : ''}`;
  if (pathname === '/actors') return 'actors';
  const actor = pathname.match(/^\/actor\/([^/]+)$/);
  if (actor) return `actor:${decodeURIComponent(actor[1])}`;
  if (pathname === '/search') return `search:${search}`;
  return null;
}

/** 缓存层容器：失活时记录 app-main 滚动位置，激活后下一帧写回；非激活时隐藏整层 */
export function CacheLayer({ active, location, children }: { active: boolean; location: Location; children: ReactNode }) {
  /** 失活时的 app-main 滚动位置（首页等页面级滚动共用 app-main，须逐层记忆） */
  const mainScrollRef = useRef(0);
  // 失活保存只在 active true→false 的转换帧执行（render 阶段 DOM 尚未变更，能读到真实位置；
  // 拖到 useEffect 读时 display:none 已生效，scrollTop 已被浏览器重置为 0）。
  // 与 ListShell 同类的转换守卫：休眠期重渲染读到的 app-main.scrollTop 是「当前激活页」的
  // 位置而非本层的，若覆盖保存会导致该层激活时滚动错乱
  const prevActiveRef = useRef(true);
  if (prevActiveRef.current && !active) {
    mainScrollRef.current = document.getElementById('app-main')?.scrollTop ?? 0;
  }
  prevActiveRef.current = active;
  useEffect(() => {
    if (!active) return;
    const main = document.getElementById('app-main');
    if (!main) return;
    const top = mainScrollRef.current;
    // display 恢复后需等一帧布局完成，scrollTop 才能正确写回
    requestAnimationFrame(() => {
      main.scrollTop = top;
    });
  }, [active]);
  return (
    <CacheActiveContext.Provider value={active}>
      <CacheLocationContext.Provider value={location}>
        {/* height:100% 使缓存层高度确定，.list-page 的 height:100% 才能解析成功，
            .list-body 才能成为真实滚动容器（此前缓存层 div 高度 auto，
            列表页整体撑开、由 app-main 外层滚动，ListShell「不足一屏自动续载」
            因 scrollHeight===clientHeight 永不停止，进入分类页会顺序爬完全部分页）；
            超长内容页（首页）内容可溢出此层，app-main 页面级滚动不受影响 */}
        <div style={active ? { height: '100%' } : { display: 'none' }}>{children}</div>
      </CacheLocationContext.Provider>
    </CacheActiveContext.Provider>
  );
}
