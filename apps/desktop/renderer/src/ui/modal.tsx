import { createPortal } from 'react-dom';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { IconButton } from './actions';
import { canReceiveFocus, focusableControls, isInnerEscape } from './focus';
import { useUiAppearance } from './appearance';
import { createMotionScope, readMotionOffset, readMotionTiming, readMotionValue, skipsMotion, useMotionPolicy, type MotionScope } from './motion';
import { createModalLayerManager, useModalLayerManager, type ModalLayer } from './modal-layers';

/**
 * All application dialogs share isolation, focus trapping, Escape and focus restoration.
 * 进退场由当前实例持有；退出结束前继续隔离并拦截重复关闭，完成后才恢复背景与焦点。
 */
export function Modal({ open, title, description, children, onClose, closeDisabled = false, className = '', backdropClassName = '', headerClassName = '', eyebrow, headerExtra, role = 'dialog', source, onExited, animate = true }: {
  open: boolean; title: ReactNode; description?: ReactNode; children: ReactNode; onClose: () => void;
  closeDisabled?: boolean; className?: string; backdropClassName?: string; headerClassName?: string;
  eyebrow?: string; headerExtra?: ReactNode; role?: 'dialog' | 'alertdialog';
  /** 可选的真实触发点；缺省使用打开时的焦点元素，再退化为中心进入。 */
  source?: HTMLElement | null; onExited?: () => void;
  /** 由调用方接管共享元素过渡时同步挂载，继续使用弹窗的交互与焦点管理。 */
  animate?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const [scope] = useState<MotionScope>(createMotionScope);
  const providerManager = useModalLayerManager();
  const [fallbackManager] = useState(createModalLayerManager);
  const manager = providerManager ?? fallbackManager;
  const policy = useMotionPolicy();
  const reduced = useRef(policy.reduced);
  reduced.current = policy.reduced;
  const openRef = useRef(open);
  openRef.current = open;
  const [retained, setPresent] = useState(open);
  const present = animate ? retained : open;
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(closing);
  closingRef.current = closing;
  const origin = useRef({ x: 0, y: 0 });
  const generation = useRef(0);
  const notified = useRef(false);
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const exitedRef = useRef(onExited);
  exitedRef.current = onExited;
  const closeState = useRef({ onClose, closeDisabled, closing });
  closeState.current = { onClose, closeDisabled, closing };
  const id = useId();
  const appearance = useUiAppearance();

  const notifyExited = (): void => {
    if (notified.current) return;
    notified.current = true;
    exitedRef.current?.();
  };

  useLayoutEffect(() => {
    if (!animate) return;
    if (open) {
      notified.current = false;
      setPresent(true);
      setClosing(false);
      return;
    }
    if (!present) return;
    if (skipsMotion(policy.reduced)) {
      generation.current += 1;
      setPresent(false);
      setClosing(false);
      notifyExited();
      return;
    }
    setClosing(true);
  }, [animate, open, present, policy.reduced]);

  useLayoutEffect(() => {
    if (!animate || !present || !open) return;
    const panelElement = panel.current;
    const backdropElement = backdrop.current;
    if (!panelElement || !backdropElement) return;
    const continuing = closingRef.current;
    const drawn = getComputedStyle(panelElement);
    const startTransform = continuing && drawn.transform !== 'none' ? drawn.transform : null;
    const startOpacity = continuing ? Number.parseFloat(drawn.opacity) : 0;
    const backdropStart = continuing ? Number.parseFloat(getComputedStyle(backdropElement).opacity) : 0;
    generation.current += 1;
    scope.cancelAll();
    if (skipsMotion(reduced.current)) return;
    const bounds = panelElement.getBoundingClientRect();
    const anchor = sourceRef.current ?? (typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null);
    let dx = 0;
    let dy = 0;
    if (anchor && anchor !== document.body && anchor.isConnected) {
      const box = anchor.getBoundingClientRect();
      const maxX = readMotionOffset(panelElement, 'modalX');
      const maxY = readMotionOffset(panelElement, 'modalY');
      dx = Math.max(-maxX, Math.min(maxX, (box.left + box.width / 2) - (bounds.left + bounds.width / 2)));
      dy = Math.max(-maxY, Math.min(maxY, (box.top + box.height / 2) - (bounds.top + bounds.height / 2)));
    }
    origin.current = { x: dx, y: dy };
    const scale = readMotionValue(panelElement, '--nd-component-motion-modal-scale', '0.97');
    const timing = readMotionTiming(panelElement, 'component', 'enter');
    scope.transition(panelElement, [
      { opacity: startTransform ? (Number.isFinite(startOpacity) ? startOpacity : 1) : 0, transform: startTransform ?? `translate(${dx}px, ${dy}px) scale(${scale})` },
      { opacity: 1, transform: 'translate(0px, 0px) scale(1)' }
    ], { ...timing, slot: 'visibility', fill: 'backwards' });
    scope.transition(backdropElement, [
      { opacity: continuing && Number.isFinite(backdropStart) ? backdropStart : 0 },
      { opacity: 1 }
    ], { ...timing, slot: 'backdrop', fill: 'backwards' });
  }, [animate, present, open, scope]);

  useLayoutEffect(() => {
    if (present && open && policy.reduced) scope.cancelAll();
  }, [present, open, policy.reduced, scope]);

  useEffect(() => {
    if (!present || !open) return;
    const visibility = () => { if (document.hidden) scope.cancelAll(); };
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, [present, open, scope]);

  useLayoutEffect(() => {
    if (!animate || !present || open || !closing) return;
    const panelElement = panel.current;
    const backdropElement = backdrop.current;
    const current = ++generation.current;
    const finish = (): void => {
      if (generation.current !== current || openRef.current) return;
      // 退出最后一帧保持透明，等 React 移除浮层后再清理动画。
      setPresent(false);
      setClosing(false);
      notifyExited();
    };
    if (!panelElement || !backdropElement) { finish(); return; }
    if (skipsMotion(policy.reduced)) { finish(); return; }
    const drawn = getComputedStyle(panelElement);
    const fromTransform = drawn.transform === 'none' ? 'translate(0px, 0px) scale(1)' : drawn.transform;
    const fromOpacity = Number.parseFloat(drawn.opacity);
    const backdropOpacity = Number.parseFloat(getComputedStyle(backdropElement).opacity);
    const timing = readMotionTiming(panelElement, 'component', 'exit');
    const closeScale = readMotionValue(panelElement, '--nd-component-motion-modal-close-scale', '0.985');
    const { x, y } = origin.current;
    const animation = scope.transition(panelElement, [
      { opacity: Number.isFinite(fromOpacity) ? fromOpacity : 1, transform: fromTransform },
      { opacity: 0, transform: `translate(${x * 0.35}px, ${y * 0.35}px) scale(${closeScale})` }
    ], { ...timing, slot: 'visibility', fill: 'both' });
    if (!animation) { finish(); return; }
    scope.transition(backdropElement, [
      { opacity: Number.isFinite(backdropOpacity) ? backdropOpacity : 1 },
      { opacity: 0 }
    ], { ...timing, slot: 'backdrop', fill: 'both' });
    void animation.finished.then(finish).catch(() => undefined);
    const visibility = () => { if (document.hidden) finish(); };
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, [animate, present, open, closing, policy.reduced, scope]);

  useLayoutEffect(() => {
    if (!present) scope.cancelAll();
  }, [present, scope]);

  useEffect(() => {
    if (!present || !panel.current || !backdrop.current) return;
    const layer: ModalLayer = {
      panel: panel.current,
      backdrop: backdrop.current,
      restoreFocus: typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : undefined
    };
    manager.push(layer);
    const frame = requestAnimationFrame(() => {
      if (!manager.isTop(layer) || !layer.panel.isConnected) return;
      const requested = layer.panel.querySelector<HTMLElement>('[data-autofocus]');
      (requested && canReceiveFocus(requested) ? requested : focusableControls(layer.panel)[0] ?? layer.panel).focus();
    });
    const keydown = (event: KeyboardEvent) => {
      if (!manager.isTop(layer)) return;
      if (event.key === 'Escape') {
        if (isInnerEscape(event)) return;
        event.preventDefault(); event.stopPropagation();
        if (!closeState.current.closeDisabled && !closeState.current.closing) closeState.current.onClose();
      } else if (event.key === 'Tab') {
        const controls = focusableControls(layer.panel);
        const first = controls[0], last = controls.at(-1);
        if (!first || !last) { event.preventDefault(); layer.panel.focus(); }
        else if (event.shiftKey && (document.activeElement === first || !layer.panel.contains(document.activeElement))) {
          event.preventDefault(); last.focus();
        } else if (!event.shiftKey && (document.activeElement === last || !layer.panel.contains(document.activeElement))) {
          event.preventDefault(); first.focus();
        }
      }
    };
    document.addEventListener('keydown', keydown, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('keydown', keydown, true);
      manager.remove(layer);
      const target = layer.restoreFocus;
      if (target?.isConnected && canReceiveFocus(target)) target.focus();
      else {
        const remaining = manager.top();
        if (remaining && target?.isConnected) remaining.restoreFocus = target;
        remaining?.panel.focus();
      }
    };
  }, [present, manager]);

  useEffect(() => () => scope.cancelAll(), [scope]);

  if (!present) return null;
  return createPortal(<div ref={backdrop} data-ui-theme={appearance.theme} data-motion={appearance.motion} data-ui-preset={appearance.preset} data-closing={closing || undefined} className={`ui-modal-backdrop ${backdropClassName}`} onMouseDown={(event) => {
    if (event.target === event.currentTarget && !closeDisabled && !closing) onClose();
  }}>
    <div ref={panel} className={`ui-modal-panel ${className}`} role={role} aria-modal="true" aria-busy={closeDisabled || closing || undefined}
      aria-labelledby={`${id}-title`} aria-describedby={description ? `${id}-description` : undefined} tabIndex={-1}>
      <header className={`ui-modal-header ${headerClassName}`}>
        <div>{eyebrow ? <span className="settings-dialog-eyebrow">{eyebrow}</span> : null}<h2 id={`${id}-title`}>{title}</h2>
          {description ? <p id={`${id}-description`}>{description}</p> : null}</div>
        {headerExtra}
        <IconButton icon="close" label="关闭弹窗" disabled={closeDisabled || closing} onClick={onClose} />
      </header>
      {children}
    </div>
  </div>, document.body);
}
