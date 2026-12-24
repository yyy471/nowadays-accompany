import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { InstanceState } from '../types';
import { Icon, type IconName } from './icons';
import { ControlButton, type ControlButtonProps } from './controls';
import { useUiAppearance } from './appearance';
const STATE_LABELS: Record<InstanceState, string> = {
  provisioning: '准备中',
  starting: '启动中',
  awaiting_login: '等待登录',
  online: '在线',
  degraded: '降级',
  awaiting_profile: '待配置档案',
  stopping: '停止中',
  stopped: '已停止',
  failed: '失败'
};

const STATE_TONES: Record<InstanceState, string> = {
  provisioning: 'tone-busy',
  starting: 'tone-busy',
  awaiting_login: 'tone-warn',
  online: 'tone-ok',
  degraded: 'tone-warn',
  awaiting_profile: 'tone-warn',
  stopping: 'tone-busy',
  stopped: 'tone-idle',
  failed: 'tone-bad'
};

export function stateLabel(state: InstanceState): string {
  return STATE_LABELS[state] ?? state;
}

export function StatePill({ state, dot = true }: { state: InstanceState; dot?: boolean }) {
  return (
    <span className={`pill ${STATE_TONES[state] ?? 'tone-idle'}`}>
      {dot ? <span className="pill-dot" /> : null}
      {stateLabel(state)}
    </span>
  );
}

export function Tag({ children, tone = 'idle' }: { children: ReactNode; tone?: string }) {
  return <span className={`tag tag-${tone}`}>{children}</span>;
}

export type ButtonProps = ControlButtonProps & {
  variant?: 'default' | 'primary' | 'danger' | 'ghost' | 'entry';
  /** 精装装帧外观，正交于 variant；同一视口仅用于唯一关键主入口。 */
  finish?: 'default' | 'framed';
  size?: 'sm' | 'md';
  icon?: IconName;
  feedback?: 'error' | 'success';
  /** 真实结果代际；相同键不会重复播放勾画与落款。 */
  feedbackKey?: string | number;
  /** 成功落款的装饰副标；传 false 可关闭，标准动作文字始终保留。 */
  resultLabel?: string | false;
};

function SuccessCheck() {
  return <svg className="ui-button-check" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
    <path d="m4.5 12.5 5 5 10-11" pathLength={1} />
  </svg>;
}

/** 仅延迟忙碌装饰；ControlButton 在 busy 提交时立即拦截输入。 */
export function scheduleBusySpinner(show: () => void) {
  const timer = setTimeout(show, 300);
  return () => clearTimeout(timer);
}

export function Button({
  variant = 'default',
  finish = 'default',
  size = 'md',
  busy = false,
  icon,
  children,
  className,
  disabled,
  feedback,
  feedbackKey,
  resultLabel = '已收好',
  onClick,
  style,
  ...rest
}: ButtonProps) {
  const appearance = useUiAppearance();
  const element = useRef<HTMLButtonElement>(null);
  const restingWidth = useRef(0);
  useLayoutEffect(() => {
    if (!busy && element.current) restingWidth.current = element.current.getBoundingClientRect().width;
  }, [appearance.theme, busy, children, size, variant]);
  const [spinner, setSpinner] = useState(false);
  useLayoutEffect(() => {
    if (busy) return scheduleBusySpinner(() => setSpinner(true));
    setSpinner(false);
  }, [busy]);
  const leading = busy && spinner ? <span className="spinner" aria-hidden="true" />
    : feedback === 'error' ? <Icon name="warning" size={16} />
    : feedback === 'success' ? <SuccessCheck key={`check-${feedbackKey ?? 'default'}`} />
    : icon ? <Icon name={icon} size={appearance.theme === 'xiacheng' ? 16 : 15} />
    : null;
  return (
    <ControlButton
      {...rest}
      ref={element}
      style={busy && restingWidth.current ? { ...style, minWidth: restingWidth.current } : style}
      busy={busy}
      disabled={disabled}
      aria-disabled={disabled || rest['aria-disabled']}
      aria-invalid={rest['aria-invalid'] ?? (feedback === 'error' || undefined)}
      data-feedback={feedback}
      data-finish={finish === 'framed' ? 'framed' : undefined}
      onClick={onClick}
      className={`btn btn-${variant} btn-${size}${className ? ` ${className}` : ''}`}
    >
      {appearance.theme === 'xiacheng' && leading ? <span className="ui-button-leading" aria-hidden="true">{leading}</span> : leading}
      {variant === 'entry' ? <><span className="ui-button-label">{children}</span><span className="ui-button-end" aria-hidden="true"><Icon name="chevron" size={20} /></span></> : children}
      {feedback === 'success' && resultLabel !== false
        ? <span key={`stamp-${feedbackKey ?? 'default'}`} className="ui-button-stamp" aria-hidden="true">{resultLabel}</span>
        : null}
    </ControlButton>
  );
}

export function Card({
  title,
  subtitle,
  actions,
  children,
  className
}: {
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`card${className ? ` ${className}` : ''}`}>
      {title || actions ? (
        <header className="card-head">
          <div>
            {title ? <h3>{title}</h3> : null}
            {subtitle ? <p className="card-sub">{subtitle}</p> : null}
          </div>
          {actions ? <div className="card-actions">{actions}</div> : null}
        </header>
      ) : null}
      {children}
    </section>
  );
}

export function Empty({
  icon = 'package',
  title,
  description,
  action
}: {
  icon?: IconName;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty">
      <span className="empty-icon">
        <Icon name={icon} size={26} />
      </span>
      <h4>{title}</h4>
      {description ? <p>{description}</p> : null}
      {action ? <div className="empty-action">{action}</div> : null}
    </div>
  );
}

export function ErrorNote({ message, onRetry, busy }: { message: string; onRetry?: () => void; busy?: boolean }) {
  return (
    <div className="error-note" role="alert">
      <Icon name="warning" size={16} />
      <span>{message}</span>
      {onRetry ? (
        <ControlButton className="link-btn" busy={busy} onClick={onRetry}>
          <span>重试</span>
          {busy ? <span className="spinner" aria-hidden="true" /> : null}
        </ControlButton>
      ) : null}
    </div>
  );
}

export function formatTime(value: number): string {
  return new Date(value).toLocaleTimeString('zh-CN', { hour12: false });
}

export function formatDateTime(value: number): string {
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

export function relativeTime(value: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - value) / 1000));
  if (seconds < 10) return '刚刚';
  if (seconds < 60) return `${seconds} 秒前`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
