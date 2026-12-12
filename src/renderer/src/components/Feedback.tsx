import { useEffect, useState, type ReactNode } from 'react';
import { IconFilm } from './Icons';

interface EmptyStateProps {
  icon?: ReactNode;
  text: string;
  sub?: string;
  children?: ReactNode;
}

/** 空状态占位 */
export function EmptyState({ icon, text, sub, children }: EmptyStateProps) {
  return (
    <div className="center-tip">
      <div className="big">{icon ?? <IconFilm size={40} />}</div>
      <div>{text}</div>
      {sub ? <div className="sub">{sub}</div> : null}
      {children ? <div style={{ marginTop: 16 }}>{children}</div> : null}
    </div>
  );
}

/**
 * 加载占位（慢加载提示）。
 * 服务端为三层链路（官网直连/页面嗅探/App 竞速），降级时存在叠加等待；
 * 超过 2.5s 显示提示文案，降低用户对多通道切换的等待焦虑。
 * @param {{hint?: string}} props - 自定义提示文案（缺省为多通道并行提示）
 */
export function Loading({ hint }: { hint?: string }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 2500);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
      <div className="spinner" aria-label="加载中" />
      {slow ? (
        <div style={{ fontSize: 12, color: 'var(--text-tertiary, #888)' }}>
          {hint ?? '加载较慢，正在多通道并行获取…'}
        </div>
      ) : null}
    </div>
  );
}

/** 错误占位（含重试） */
export function ErrorTip({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="center-tip">
      {/* public/ 通用错误插画；相对路径规避打包后 file:// 绝对路径 404 */}
      <img className="err-illus" src="error.svg" alt="" draggable={false} />
      <div className="error-tip">页面解析失败：{message}</div>
      {onRetry ? (
        <button className="btn ghost" style={{ marginTop: 16 }} onClick={onRetry}>
          重试
        </button>
      ) : null}
    </div>
  );
}
