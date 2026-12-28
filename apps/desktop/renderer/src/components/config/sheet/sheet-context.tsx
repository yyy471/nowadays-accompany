import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createMotionScope, readMotionTiming, skipsMotion, useMotionPolicy, type MotionScope } from '../../../ui';
import { focusableControls } from '../../../ui/focus';
import { useWrite } from '../write-runner';
import { canRestoreConfigFocus } from '../restore-focus';
import { captureSavedSummary, finishSavedFeedback } from './save-feedback';
import { animateSheetExit } from './sheet-motion';

/** 纸笺形态（规范 §2）：完整表单 / 只含一组的紧凑表单 / 删除确认。 */
export type SheetShape = 'full' | 'compact' | 'confirm';

export interface SheetState {
  /** 项编号（如 chat / memory / image / voice / role-resource / quota / outfit:<id> / delete-role）。 */
  id: string;
  title: string;
  shape: SheetShape;
  resourceId?: string;
  /** 紧凑纸笺对应的组名；同一项不同组视为不同纸笺。 */
  group?: string;
  /** 紧凑形态对齐的触发元素。 */
  anchor?: HTMLElement | null;
  /** 只读详情可在右页垂直居中。 */
  placement?: 'right-center';
  /** 显式焦点返回控件，允许锚定整行与触发按钮分开。 */
  focusReturn?: HTMLElement | null;
  /** 从清单直接编辑时关闭后恢复清单。已有导航目标优先。 */
  returnToList?: () => void;
}

export interface SheetContextValue {
  sheet: SheetState | null;
  dirty: boolean;
  /** 纸笺内未保存的改动数（T8 / T9 文案用）。 */
  dirtyCount: number;
  busy: boolean;
  confirming: boolean;
  closing: boolean;
  motionScope: MotionScope;
  /** 每次纸笺关闭后递增（含「放弃修改」与保存后关闭）；宿主据此把草稿回滚到已保存值（R11-2）。 */
  discardToken: number;
  closedId: string | null;
  closedSaved: boolean;
  open: (next: SheetState) => void;
  requestClose: (then?: () => void) => void;
  closeNow: (then?: () => void, receipt?: string) => void;
  suspend: (then: () => void) => void;
  discardNow: (then?: () => void) => void;
  setDirty: (value: boolean, count?: number) => void;
  setBusy: (value: boolean) => void;
  resolveConfirm: (keepEditing: boolean) => void;
}

const SheetContext = createContext<SheetContextValue | null>(null);

/**
 * 单纸笺状态（规范 §2 / §7.3）：同一时间最多一张；关闭时有改动先出 T9 确认；
 * 关闭后焦点回到触发元素，找不到时回该行的「编辑」按钮。
 */
/**
 * `controller` 让 Provider 之上的工作区（如分区页签）能在不重建组件树的前提下
 * 读到当前纸笺并按关闭规则收尾——纸笺开着时切分区必须先关纸笺（验收 29）。
 */
export function SheetProvider({ children, controller }: { children: ReactNode; controller?: MutableRefObject<SheetContextValue | null> }) {
  const { reportResult } = useWrite();
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [dirty, setDirtyState] = useState(false);
  const [dirtyCount, setDirtyCount] = useState(0);
  const [busy, setBusyState] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [closing, setClosing] = useState(false);
  const [discardToken, setDiscardToken] = useState(0);
  const [closedId, setClosedId] = useState<string | null>(null);
  const [closedSaved, setClosedSaved] = useState(false);
  const { reduced } = useMotionPolicy();
  const lastTrigger = useRef<HTMLElement | null>(null);
  const pendingThen = useRef<(() => void) | null>(null);
  const current = useRef<SheetState | null>(null);
  const savedFeedback = useRef<ReturnType<typeof captureSavedSummary> | null>(null);
  const leaving = useRef(false);
  const busyRef = useRef(false);
  const pendingFinalization = useRef<(() => void) | null>(null);
  const pendingOpen = useRef<SheetState | null>(null);
  const [motionScope] = useState(createMotionScope);
  // 新纸笺可在卸载后立刻打开，旧焦点回调须识别这次打开。
  const closeSeq = useRef(0);

  const focusAfterClose = useCallback((target: SheetState | null) => {
    const trigger = lastTrigger.current;
    if (trigger && trigger.isConnected && trigger !== document.body && trigger.tabIndex >= 0 && !trigger.matches(':disabled')) {
      trigger.focus({ preventScroll: true });
      return;
    }
    if (target) {
      const rowId = target.id.replace(/:(service|test)$/, '');
      const edit = [...document.querySelectorAll<HTMLElement>(`[data-edit="${CSS.escape(rowId)}"]`)].find(element => element.offsetParent !== null);
      const control = edit?.querySelector<HTMLElement>('button.config-sum-edit') ?? edit;
      if (control) {
        control.focus({ preventScroll: true });
        return;
      }
    }
    [...document.querySelectorAll<HTMLElement>('.config-leaf-body h2')].find(element => element.offsetParent !== null)?.focus({ preventScroll: true });
  }, []);

  const setDirty = useCallback((next: boolean, count = 0) => {
    setDirtyState(next);
    setDirtyCount(next ? count : 0);
  }, []);

  const setBusy = useCallback((next: boolean) => {
    busyRef.current = next;
    setBusyState(next);
  }, []);

  const applyOpen = useCallback((next: SheetState) => {
    const sameSheet = current.current?.id === next.id;
    if (!sameSheet) {
      const active = document.activeElement;
      const trigger = next.focusReturn ?? (active instanceof HTMLElement ? active : null);
      lastTrigger.current = trigger?.matches('.config-chip-v,.config-chip-k')
        ? trigger.closest('.config-sum')?.querySelector<HTMLElement>('.config-sum-edit') ?? trigger
        : trigger;
      savedFeedback.current = captureSavedSummary();
    }
    // 重新打开时作废上一次关闭尚未广播的丢弃信号，避免把新纸笺的草稿清掉。
    closeSeq.current += 1;
    current.current = next;
    pendingThen.current = null;
    setConfirming(false);
    // 同一纸笺变换形态（如紧凑展开为完整表单）时保留 dirty 状态与防丢计数。
    if (!sameSheet) {
      setDirtyState(false);
      setDirtyCount(0);
      setBusy(false);
    }
    setSheet(next);
  }, [setBusy]);

  const close = useCallback((saved: boolean, after?: () => void, receipt?: string, suspendDraft = false) => {
    const target = current.current;
    if (!target || leaving.current) return;
    const then = after ?? pendingThen.current ?? target.returnToList;
    pendingThen.current = null;
    leaving.current = true;
    setClosing(true);
    setDirtyState(false);
    setDirtyCount(0);
    setBusy(false);
    setConfirming(false);
    // 退出动画结束后再广播丢弃信号：否则淡出中的纸笺会立刻显示回滚后的值。
    const seq = ++closeSeq.current;
    const finalize = () => {
      if (closeSeq.current !== seq || !leaving.current) return;
      pendingFinalization.current = null;
      current.current = null;
      leaving.current = false;
      const queued = pendingOpen.current;
      pendingOpen.current = null;
      flushSync(() => {
        setSheet(null);
        setClosing(false);
        // 临时前往服务目录时保留编辑器的草稿，不广播保存或丢弃。
        if (!suspendDraft) {
          setClosedId(target.id);
          setClosedSaved(saved);
          setDiscardToken(token => token + 1);
        }
      });
      motionScope.cancelAll();
      if (saved) savedFeedback.current?.();
      savedFeedback.current = null;
      if (receipt) reportResult(receipt);
      if (then) then();
      if (queued) {
        if (!current.current) applyOpen(queued);
        return;
      }
      if (!then) {
        const previous = document.activeElement;
        requestAnimationFrame(() => {
          if (closeSeq.current === seq && !current.current && canRestoreConfigFocus(previous)) focusAfterClose(target);
        });
      }
    };
    pendingFinalization.current = finalize;
    const frame = document.querySelector<HTMLElement>('.config-sheet');
    const panelExit = frame ? animateSheetExit(frame, motionScope, reduced) : null;
    if (!panelExit) { finalize(); return; }

    const exits = [panelExit];
    for (const node of document.querySelectorAll<HTMLElement>('.config-scrim, .config-book-scrim')) {
      const exit = motionScope.transition(node, [{ opacity: getComputedStyle(node).opacity }, { opacity: 0 }], {
        ...readMotionTiming(node, 'page', 'exit'), slot: 'sheet-scrim', fill: 'both',
      });
      if (exit) exits.push(exit);
    }
    if (saved) requestAnimationFrame(() => {
      if (leaving.current && closeSeq.current === seq) savedFeedback.current?.hold();
    });
    // 后台窗口可能暂停文档动画时间线。正常按三层完成信号关闭，停帧时也要释放正文和写入回执。
    const duration = Math.max(...exits.map(animation => Number(animation.effect!.getComputedTiming().endTime)));
    const deadline = window.setTimeout(finalize, 2 * duration);
    void Promise.allSettled(exits.map(animation => animation.finished)).then(() => {
      window.clearTimeout(deadline);
      finalize();
    });
  }, [applyOpen, motionScope, focusAfterClose, reduced, reportResult, setBusy]);

  const closeNow = useCallback((then?: () => void, receipt?: string) => close(true, then, receipt), [close]);
  const suspend = useCallback((then: () => void) => {
    if (!busyRef.current && !confirming) close(false, then, undefined, true);
  }, [close, confirming]);
  const discardNow = useCallback((then?: () => void) => close(false, then), [close]);

  const open = useCallback((next: SheetState) => {
    // 退出动画期间收到新 open 请求时排队等待收尾后立即打开，避免被静默吞掉。
    if (leaving.current) {
      pendingOpen.current = next;
      return;
    }
    applyOpen(next);
  }, [applyOpen]);

  const requestClose = useCallback((then?: () => void) => {
    if (busyRef.current || leaving.current || !current.current) return;
    if (dirty) {
      if (confirming) {
        document.querySelector<HTMLElement>('.config-sheet-confirm [data-sheet-focus]')?.focus({ preventScroll: true });
        return;
      }
      pendingThen.current = then ?? null;
      setConfirming(true);
      return;
    }
    if (then) pendingThen.current = then;
    close(false);
  }, [confirming, dirty, close]);

  useLayoutEffect(() => {
    if (!reduced) return;
    finishSavedFeedback(document.querySelector<HTMLElement>('.config-workspace'));
    const finalize = pendingFinalization.current;
    if (finalize) queueMicrotask(finalize);
    else motionScope.cancelAll();
  }, [reduced, motionScope]);

  useEffect(() => {
    const visibility = () => {
      if (!skipsMotion(false)) return;
      const finalize = pendingFinalization.current;
      if (finalize) finalize();
      else motionScope.cancelAll();
    };
    document.addEventListener('visibilitychange', visibility);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      pendingFinalization.current = null;
      pendingOpen.current = null;
      leaving.current = false;
      motionScope.cancelAll();
    };
  }, [motionScope]);

  const resolveConfirm = useCallback((keepEditing: boolean) => {
    if (keepEditing) {
      setConfirming(false);
      pendingThen.current = null;
      // 取消关闭后回到第一个字段（demo 行为），而不是停在关闭按钮上（§17.6 观察项 3）。
      requestAnimationFrame(() => {
        const frame = document.querySelector<HTMLElement>('.config-sheet');
        if (!frame) return;
        const first = frame.querySelector<HTMLElement>('[data-sheet-focus]')
          ?? focusableControls(frame).find(element => !element.classList.contains('config-sheet-x'))
          ?? frame;
        first.focus({ preventScroll: true });
      });
      return;
    }
    close(false);
  }, [close]);

  const value = useMemo<SheetContextValue>(() => ({
    sheet,
    dirty,
    dirtyCount,
    busy,
    confirming,
    closing,
    motionScope,
    discardToken,
    closedId,
    closedSaved,
    open,
    requestClose,
    closeNow,
    suspend,
    discardNow,
    setDirty,
    setBusy,
    resolveConfirm,
  }), [sheet, dirty, dirtyCount, busy, confirming, closing, motionScope, discardToken, closedId, closedSaved, open, requestClose, closeNow, suspend, discardNow, resolveConfirm, setBusy, setDirty]);

  useEffect(() => {
    if (!controller) return;
    controller.current = value;
    return () => {
      if (controller.current === value) controller.current = null;
    };
  }, [controller, value]);

  return <SheetContext.Provider value={value}>{children}</SheetContext.Provider>;
}

export function useSheet(): SheetContextValue {
  const value = useContext(SheetContext);
  if (!value) throw new Error('SHEET_PROVIDER_MISSING');
  return value;
}
