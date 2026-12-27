import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type Ref, type RefObject } from 'react';
import { ControlButton } from './controls';
import { Icon, type IconName } from './icons';
import { createMotionScope, readMotionOffset, readMotionTiming, skipsMotion, useMotionPolicy } from './motion';

export type MenuItem = { id: string; label: string; icon?: IconName; disabled?: boolean; separatorBefore?: boolean; tone?: 'danger'; onSelect: () => void };

/** 根据触发器的实际位置和完整菜单高度选边；上下各留 16px 视口边距与 8px 间距。 */
export function menuPlacement(anchor: Pick<DOMRect, 'top' | 'bottom'>, container: Pick<DOMRect, 'top' | 'bottom'>, viewport: number, height: number, top = 0) {
  const above = Math.max(0, anchor.top - top - 24);
  const below = Math.max(0, viewport - anchor.bottom - 24);
  const upward = below < Math.min(height, 420) && above > below;
  return {
    top: upward ? 'auto' : anchor.bottom - container.top + 8,
    bottom: upward ? container.bottom - anchor.top + 8 : 'auto',
    maxHeight: Math.min(420, upward ? above : below)
  };
}

export function menuKeyIndex(key: string, index: number, count: number) {
  if (count === 0) return undefined;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key === 'ArrowDown') return (index + 1) % count;
  if (key === 'ArrowUp') return index <= 0 ? count - 1 : index - 1;
  return undefined;
}

/** Action menu; account selection and page navigation have separate semantics. */
export function DropdownMenu({ label, items, currentLabel, selectedPage, triggerAriaLabel, boundaryRef, triggerIcon, triggerRef, triggerClassName, triggerLayout = 'inline', triggerDecoration, horizontal, onActivate, onOpenChange, active }: {
  label: string; items: MenuItem[]; currentLabel?: string;
  selectedPage?: string; triggerAriaLabel?: string; boundaryRef?: RefObject<HTMLElement | null>;
  /** 公共触发器扩展：Dock等场景可提供图标、布局与装饰，不复制菜单。 */
  triggerIcon?: IconName; triggerRef?: Ref<HTMLButtonElement>; triggerClassName?: string;
  triggerLayout?: 'inline' | 'stacked' | 'icon'; triggerDecoration?: ReactNode;
  horizontal?: boolean; active?: boolean; onActivate?: () => void; onOpenChange?: (value: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [present, setPresent] = useState(false);
  const [closing, setClosing] = useState(false);
  const [position, setPosition] = useState<CSSProperties>({});
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const initialFocus = useRef<'first' | 'last' | 'selected'>('selected');
  const search = useRef({ text: '', time: 0 });
  const [scope] = useState(createMotionScope);
  const policy = useMotionPolicy();
  const reduced = useRef(policy.reduced);
  reduced.current = policy.reduced;
  const openRef = useRef(open);
  openRef.current = open;
  const presentRef = useRef(present);
  presentRef.current = present;
  const opensUp = useRef(false);
  const resume = useRef<{ opacity: number; transform: string } | null>(null);
  const generation = useRef(0);
  const id = useId();
  const controls = () => Array.from(panel.current?.querySelectorAll<HTMLButtonElement>(':is([role="menuitem"],[role="menuitemradio"]):not(:disabled)') ?? []);

  useLayoutEffect(() => {
    if (!open || !onOpenChange) return;
    onOpenChange(true);
    return () => onOpenChange(false);
  }, [open, onOpenChange]);

  const finishClose = useCallback(() => {
    generation.current += 1;
    scope.cancelAll();
    setPresent(false);
    setClosing(false);
  }, [scope]);
  const requestClose = useCallback((restore = false) => {
    if (!openRef.current) return;
    setOpen(false);
    if (restore) trigger.current?.focus({ preventScroll: true });
    if (!presentRef.current) return;
    if ((!horizontal && selectedPage) || skipsMotion(reduced.current) || !panel.current) { finishClose(); return; }
    setClosing(true);
  }, [finishClose, selectedPage]);
  const requestOpen = useCallback((focus: 'first' | 'last' | 'selected') => {
    if (openRef.current) return;
    initialFocus.current = focus;
    // 退出途中重开时，取消前先拷贝当前绘制值；取消后计算样式已回到基础值。
    const element = presentRef.current ? panel.current : null;
    if (element) {
      const drawn = getComputedStyle(element);
      const opacity = Number.parseFloat(drawn.opacity);
      resume.current = {
        opacity: Number.isFinite(opacity) ? opacity : 1,
        transform: drawn.transform === 'none' ? 'translateY(0)' : drawn.transform
      };
    } else {
      resume.current = null;
    }
    generation.current += 1;
    scope.cancelAll();
    setPresent(true);
    setClosing(false);
    setOpen(true);
  }, [scope]);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      if (!trigger.current || !panel.current || !root.current) return;
      const anchor = trigger.current.getBoundingClientRect(), container = root.current.getBoundingClientRect();
      const bounds = boundaryRef?.current?.getBoundingClientRect();
      const start = horizontal ? (anchor.left + anchor.right - panel.current.offsetWidth) / 2 : anchor.right - panel.current.offsetWidth;
      const left = Math.max((bounds?.left ?? 0) + 16, Math.min(start, (bounds?.right ?? innerWidth) - panel.current.offsetWidth - 16)) - container.left;
      const height = panel.current.scrollHeight + panel.current.offsetHeight - panel.current.clientHeight;
      const placement = menuPlacement(anchor, container, bounds?.bottom ?? innerHeight, height, bounds?.top);
      opensUp.current = placement.top === 'auto';
      setPosition({ left, right: 'auto', ...placement });
    };
    place(); window.addEventListener('resize', place);
    const scrolled = (event: Event) => { if (!(event.target instanceof Node) || !panel.current?.contains(event.target)) requestClose(); };
    document.addEventListener('scroll', scrolled, true);
    return () => { window.removeEventListener('resize', place); document.removeEventListener('scroll', scrolled, true); };
  }, [open, requestClose, boundaryRef, horizontal]);

  useLayoutEffect(() => {
    if (!present || !open) return;
    const element = panel.current;
    if (!element) return;
    const snapshot = resume.current;
    resume.current = null;
    scope.cancelAll();
    if (skipsMotion(reduced.current)) return;
    const offset = readMotionOffset(element, 'menu');
    const start = snapshot ?? { opacity: 0, transform: `translateY(${opensUp.current ? offset : -offset}px)` };
    scope.transition(element, [start, { opacity: 1, transform: 'translateY(0)' }], {
      ...readMotionTiming(element, 'component', 'enter'), slot: 'menu', fill: 'backwards'
    });
  }, [present, open, scope, selectedPage]);

  useLayoutEffect(() => {
    if (!closing) return;
    const element = panel.current;
    const current = ++generation.current;
    if (!element) { finishClose(); return; }
    if (skipsMotion(reduced.current)) { finishClose(); return; }
    const drawn = getComputedStyle(element);
    const from = { opacity: Number.parseFloat(drawn.opacity), transform: drawn.transform === 'none' ? 'translateY(0)' : drawn.transform };
    const offset = readMotionOffset(element, 'menu');
    const animation = scope.transition(element, [from, { opacity: 0, transform: `translateY(${opensUp.current ? offset : -offset}px)` }], {
      ...readMotionTiming(element, 'component', 'exit'), slot: 'menu', fill: 'both'
    });
    if (!animation) { finishClose(); return; }
    void animation.finished.then(() => { if (generation.current === current) finishClose(); }).catch(() => undefined);
  }, [closing, finishClose, scope]);

  useEffect(() => {
    if (closing && policy.reduced) finishClose();
  }, [closing, policy.reduced, finishClose]);

  useEffect(() => {
    // 进入途中切到减少动效：取消WAAPI后基础样式即终态，不回退到动画起点的透明/位移。
    if (present && open && policy.reduced) scope.cancelAll();
  }, [present, open, policy.reduced, scope]);
  useEffect(() => {
    if (!present) return;
    const visibility = () => {
      if (!document.hidden) return;
      if (closing) finishClose();
      else scope.cancelAll();
    };
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, [present, closing, finishClose, scope]);

  useEffect(() => {
    if (!open) return;
    const entries = controls();
    // 底部菜单初次渲染时位置尚待布局更新；焦点不能让视口滚动并触发菜单自行关闭。
    const target = initialFocus.current === 'last' ? entries.at(-1)
      : initialFocus.current === 'selected' ? entries.find(entry => entry.getAttribute('aria-checked') === 'true') ?? entries[0] : entries[0];
    (target ?? panel.current)?.focus({ preventScroll: true });
    if (target && panel.current) {
      const overflow = target.getBoundingClientRect().bottom - panel.current.getBoundingClientRect().bottom;
      if (overflow > 0) panel.current.scrollTop += overflow;
    }
    const outside = (event: PointerEvent) => { if (event.target instanceof Node && !root.current?.contains(event.target)) requestClose(); };
    const escape = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); requestClose(true); } };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [open, requestClose]);

  useEffect(() => () => scope.cancelAll(), [scope]);

  const keyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    const entries = controls();
    const index = entries.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'Tab') { requestClose(); return; }
    const key = horizontal && event.key === 'ArrowLeft' ? 'ArrowUp'
      : horizontal && event.key === 'ArrowRight' ? 'ArrowDown' : event.key;
    const target = menuKeyIndex(key, index, entries.length);
    if (target !== undefined) { event.preventDefault(); entries[target]?.focus(); }
    else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && event.key !== ' ') {
      const now = Date.now();
      search.current = { text: (now - search.current.time < 650 ? search.current.text : '') + event.key.toLocaleLowerCase(), time: now };
      const ordered = [...entries.slice(index + 1), ...entries.slice(0, index + 1)];
      ordered.find(entry => entry.textContent?.trim().toLocaleLowerCase().startsWith(search.current.text))?.focus();
    }
  };
  const setTrigger = (node: HTMLButtonElement | null): void => {
    trigger.current = node;
    if (typeof triggerRef === 'function') triggerRef(node);
    else if (triggerRef) (triggerRef as { current: HTMLButtonElement | null }).current = node;
  };
  const iconOnly = triggerLayout === 'icon';
  const icon = triggerIcon ?? (iconOnly ? 'more' : undefined);
  return <div className="ui-menu" data-icon-only={iconOnly || undefined} ref={root}>
    <ControlButton aria-current={active ? 'page' : undefined} className={`${horizontal ? '' : 'ui-menu-trigger'}${triggerClassName ? ` ${triggerClassName}` : ''}`} ref={setTrigger} title={iconOnly ? triggerAriaLabel ?? label : undefined} data-current={currentLabel ? true : undefined} aria-label={triggerAriaLabel ?? (currentLabel ? `${label}，当前页面：${currentLabel}` : iconOnly ? label : undefined)} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => { if (open) requestClose(); else if (onActivate) onActivate(); else requestOpen('selected'); }}
      onKeyDown={event => { if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); requestOpen(event.key === 'ArrowUp' ? 'last' : 'first'); } }}>
      {icon ? <span className="ui-menu-trigger-icon" aria-hidden="true"><Icon name={icon} size={iconOnly ? 32 : 20} /></span> : null}
      {!iconOnly && <span className="ui-menu-trigger-label">{triggerLayout !== 'stacked' && selectedPage && currentLabel ? currentLabel : label}</span>}
      {icon || triggerLayout === 'stacked' ? null : <Icon name="chevron" size={16} />}
      {triggerDecoration}
    </ControlButton>
    {present ? <div className="ui-menu-panel" role="menu" aria-orientation={horizontal ? 'horizontal' : undefined} tabIndex={-1} aria-label={label} id={id} ref={panel} style={position} onKeyDown={keyboard}
      data-closing={closing || undefined} inert={closing || undefined} aria-hidden={closing || undefined}
      onBlur={event => { if (event.relatedTarget instanceof Node && !root.current?.contains(event.relatedTarget)) requestClose(); }}>
      {items.map(item => <div key={item.id} className="ui-menu-entry">
        {item.separatorBefore && <div className="ui-menu-separator" role="separator" />}
        <ControlButton data-menu-value={item.id} role={selectedPage ? 'menuitemradio' : 'menuitem'} aria-checked={selectedPage ? selectedPage === item.id : undefined} tabIndex={-1} disabled={item.disabled} data-tone={item.tone} className="ui-menu-item"
          onClick={() => { requestClose(true); item.onSelect(); }}>{item.icon ? <Icon name={item.icon} size={20} /> : null}{item.label}</ControlButton>
      </div>)}
    </div> : null}
  </div>;
}
