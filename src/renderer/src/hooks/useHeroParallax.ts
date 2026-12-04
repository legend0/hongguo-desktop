import { useCallback, useEffect, useState } from 'react';

/**
 * 大图鼠标跟随微视差（首页 banner 主视觉 / 详情页大图共用，img-auto-parallax 形态）。
 * hero 大图是固定底图（.hero-layer 与滚动容器 .app-main 为兄弟层，内容从其上滚过），
 * 因此视差采用光标驱动：window 级 mousemove（上层元素不会阻挡冒泡到 window 的监听），
 * 将光标在视口内的归一化偏移映射为底图反向轻移（深度错觉），CSS `translate` 独立属性
 * 与元素既有 transform（缩放/kenBurns/blur）叠加不冲突；rAF 阻尼缓动，纯合成器路径
 * 零 repaint。位移 range 须小于图体过扫描余量，防边缘露白。
 * 实现要点：两页 hero 均经 portal 延迟挂载（heroLayer state 就绪后才渲染），
 * 必须用 callback ref 感知节点出现并（重）激活监听——普通 ref + 一次性 effect
 * 会在挂载前以 null 早退且不再重试（任务 94 初版踩坑）。
 * prefers-reduced-motion 用户禁用；光标移出窗口时回位；卸载时清理监听并复位。
 * @param {number} rangeX - 水平最大位移像素（光标从视口中心到边缘的行程）
 * @param {number} [rangeY] - 垂直最大位移像素（默认 rangeX * 0.6）
 * @returns {(node: T | null) => void} 视差目标元素 callback ref（wrapper 或 img）
 */
export function useHeroParallax<T extends HTMLElement>(rangeX: number, rangeY = rangeX * 0.6) {
  const [el, setEl] = useState<T | null>(null);
  const ref = useCallback((node: T | null) => setEl(node), []);
  useEffect(() => {
    if (!el) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let raf = 0;
    let curX = 0;
    let curY = 0;
    let tX = 0;
    let tY = 0;
    const tick = () => {
      raf = 0;
      // 指数缓动（每帧靠近目标 8%）：光标快速划过时底图柔和跟随，无跳变
      curX += (tX - curX) * 0.08;
      curY += (tY - curY) * 0.08;
      el.style.translate = `${curX.toFixed(2)}px ${curY.toFixed(2)}px`;
      if (Math.abs(tX - curX) > 0.1 || Math.abs(tY - curY) > 0.1) {
        raf = requestAnimationFrame(tick);
      }
    };
    const onMove = (e: MouseEvent) => {
      const nx = (e.clientX / window.innerWidth) * 2 - 1;
      const ny = (e.clientY / window.innerHeight) * 2 - 1;
      tX = -nx * rangeX;
      tY = -ny * rangeY;
      if (!raf) raf = requestAnimationFrame(tick);
    };
    // 光标移出窗口：目标回零，底图缓动复位
    const onLeave = () => {
      tX = 0;
      tY = 0;
      if (!raf) raf = requestAnimationFrame(tick);
    };
    window.addEventListener('mousemove', onMove, { passive: true });
    document.documentElement.addEventListener('mouseleave', onLeave);
    return () => {
      window.removeEventListener('mousemove', onMove);
      document.documentElement.removeEventListener('mouseleave', onLeave);
      if (raf) cancelAnimationFrame(raf);
      el.style.translate = '';
    };
  }, [el, rangeX, rangeY]);
  return ref;
}
