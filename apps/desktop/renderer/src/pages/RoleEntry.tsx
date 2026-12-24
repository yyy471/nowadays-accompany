import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { RoleListItem } from '../types';
import { Button, IconButton, UiThemeScope, readMotionTime, useMotionPolicy } from '../ui';
import { StudioBrand } from '../components/shell/StudioBrand';
import { useThemePreset } from '../ui/presets';
import { RolePortrait } from '../components/RolePortrait';
import { entryBadge, entryRoles, entrySubtitle, initialEntryChoice, resolveEntryChoice } from '../entry/role-entry';

type EntryActivity = 'active' | 'stopping' | 'stopped';

function firstCharacter(name: string): string {
  return Array.from(name.trim())[0] || '角';
}

function ordinal(index: number): string {
  return String(index + 1).padStart(2, '0');
}

/**
 * 冷启动与切换角色选角页（DL-147 / DL-219）：
 * 整页是一排立在书架上的藏书票，选中那张原地放大并挂出「进入桌面」吊牌。
 * 从主页切换角色进入时传入 initialSelectedId / returnMode / onCancel，
 * 默认聚焦当前角色并支持按 Esc 或「返回桌面」平滑退回。
 */
export function RoleEntry({
  roles,
  loading,
  error,
  errorSource,
  onEnter,
  onCreate,
  onRetry,
  retrying,
  activities,
  primaryPortrait,
  initialSelectedId,
  returnMode = false,
  onCancel,
}: {
  roles: RoleListItem[];
  loading: boolean;
  error: string;
  errorSource: 'list' | 'details';
  onEnter: (roleId: string) => void;
  onCreate: () => void;
  onRetry: () => void;
  retrying?: boolean;
  /** 活动状态由 App 统一注入；本轮未接线时仅初始化状态可用。 */
  activities?: Record<string, EntryActivity>;
  primaryPortrait?: { roleId: string; assetId: string | null };
  initialSelectedId?: string;
  returnMode?: boolean;
  onCancel?: () => void;
}) {
  const { preset } = useThemePreset();
  const night = preset === 'nightwave';
  const motion = useMotionPolicy();
  const [selected, setSelected] = useState(() => initialEntryChoice(roles, initialSelectedId));
  const [autoFocus, setAutoFocus] = useState(true);
  const [leaving, setLeaving] = useState(false);
  const track = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const root = useRef<HTMLDivElement | null>(null);
  const cardsById = useRef(new Map<string, HTMLDivElement>());
  const pendingExit = useRef<(() => void) | null>(null);
  const exitTimer = useRef<number | undefined>(undefined);
  const fallbackTimer = useRef<number | undefined>(undefined);
  const cards = entryRoles(roles);
  const choice = resolveEntryChoice(roles, selected);
  const choiceIndex = cards.findIndex(role => role.roleId === choice);
  const countTier = cards.length <= 1 ? 'one' : cards.length <= 3 ? 'few' : cards.length <= 6 ? 'mid' : 'many';
  const errorTitle = errorSource === 'details' ? '角色资料暂时无法更新。'
    : cards.length ? '暂时无法更新角色列表。' : '暂时无法读取角色列表。';
  // 角色列表读取失败按专项只给错误与重试；只有列表已就绪、单人详情读取失败时，
  // 才保留可用的角色与进入入口，用一条可重试的提示承载详情错误。
  const blockingError = Boolean(error) && (errorSource === 'list' || cards.length === 0);
  const inlineError = Boolean(error) && errorSource === 'details' && cards.length > 0;
  const showNavigation = overflow && cards.length > 1 && !blockingError;
  const reason = error.trim().split(/\r?\n/, 1)[0];
  const errorReason = reason === 'Failed to fetch' ? '无法连接本机服务。'
    : reason.length > 100 ? `${reason.slice(0, 100)}…` : reason;
  const stoppedOf = (role: RoleListItem) => activities?.[role.roleId] === 'stopped' || role.status === 'stopped';

  const clearTimers = () => {
    window.clearTimeout(exitTimer.current);
    window.clearTimeout(fallbackTimer.current);
    exitTimer.current = undefined;
    fallbackTimer.current = undefined;
  };

  useEffect(() => clearTimers, []);

  useEffect(() => {
    if (!motion.reduced) return;
    clearTimers();
    const finish = pendingExit.current;
    pendingExit.current = null;
    setLeaving(false);
    finish?.();
  }, [motion.reduced]);

  useEffect(() => {
    const next = resolveEntryChoice(roles, selected);
    if (next !== selected) setSelected(next);
  }, [roles, selected]);

  // 让整个席位（含书签按钮）留在视口内，滚动不跟随票面的放大动画。
  const reveal = (node: HTMLElement, inline: ScrollLogicalPosition) => {
    node.parentElement?.scrollIntoView({ block: 'nearest', inline, behavior: 'instant' });
  };

  useLayoutEffect(() => {
    const row = track.current;
    if (!row) return;
    const observer = new ResizeObserver(() => {
      setOverflow(row.scrollWidth > row.clientWidth + 1);
      const active = row.querySelector<HTMLElement>('[aria-selected="true"]');
      if (active) reveal(active, 'nearest');
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, [cards.length, blockingError]);

  useLayoutEffect(() => {
    if (loading || blockingError) return;
    const target = cardsById.current.get(choice);
    if (!target) return;
    target.focus({ preventScroll: true });
    reveal(target, 'center');
    // 仅在首次载入或列表恢复时聚焦，后台刷新不抢走用户焦点。
  }, [loading, blockingError, cards.length === 0]);

  const pick = (roleId: string) => {
    const node = cardsById.current.get(roleId);
    if (!node || leaving) return;
    setSelected(roleId);
    node.focus({ preventScroll: true });
    reveal(node, 'nearest');
  };

  // 进入或返回只退场一次。中途切到减少动效时立即执行待处理的动作。
  const leaveAnd = (action: () => void) => {
    if (pendingExit.current || leaving) return;
    const duration = readMotionTime(root.current, '--nd-semantic-motion-page-exit', 260);
    if (motion.reduced || document.hidden || duration <= 0) { action(); return; }
    pendingExit.current = action;
    setLeaving(true);
    clearTimers();
    exitTimer.current = window.setTimeout(() => {
      pendingExit.current = null;
      action();
    }, duration);
    // 万一页面没有切走（父层拒绝或后端报错），别把选角页永久锁在离场态。
    fallbackTimer.current = window.setTimeout(() => {
      setLeaving(false);
    }, duration + 1500);
  };

  useEffect(() => {
    if (!onCancel) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      leaveAnd(onCancel);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
    // leaveAnd 只依赖当前最新的 onCancel 与 motion.reduced。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onCancel, motion.reduced]);

  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // 书签按钮保留原生 Enter / 空格激活，列表只处理藏书票上的按键。
    if (event.target instanceof HTMLButtonElement || event.altKey || event.ctrlKey || event.metaKey) return;
    const index = Math.max(0, choiceIndex);
    let nextIndex: number | null = null;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown': nextIndex = Math.min(cards.length - 1, index + 1); break;
      case 'ArrowLeft':
      case 'ArrowUp': nextIndex = Math.max(0, index - 1); break;
      case 'Home': nextIndex = 0; break;
      case 'End': nextIndex = cards.length - 1; break;
      case 'Enter': {
        event.preventDefault();
        const target = choice || cards[index]?.roleId;
        if (target) leaveAnd(() => onEnter(target));
        return;
      }
      case ' ': {
        event.preventDefault();
        if (cards[index]) setSelected(cards[index].roleId);
        return;
      }
      default: {
        if (event.key.length !== 1 || /\s/.test(event.key)) return;
        const typed = event.key.toLocaleLowerCase();
        for (let step = 1; step <= cards.length; step += 1) {
          const role = cards[(index + step) % cards.length];
          if (firstCharacter(role.displayName).toLocaleLowerCase() === typed) {
            event.preventDefault();
            pick(role.roleId);
            return;
          }
        }
        return;
      }
    }
    event.preventDefault();
    if (nextIndex === null) return;
    const next = cards[nextIndex];
    if (next) pick(next.roleId);
  };

  return <UiThemeScope theme="xiacheng" preset={preset} motion={motion.reduced ? 'reduced' : 'full'} className="role-entry-host">
    <div className={'role-entry' + (leaving ? ' is-leaving' : '')} ref={root}
      data-ui-preset={preset} data-theme={night ? 'night' : 'day'} data-motion={motion.reduced ? 'reduced' : 'full'}
      data-return={returnMode ? 'true' : undefined}
      onKeyDownCapture={() => setAutoFocus(false)}>
      <header className="role-entry-header">
        <StudioBrand/>
        {cards.length > 0 && !blockingError && <Button icon="plus" variant="ghost" size="sm" className="role-entry-create"
          onClick={() => leaveAnd(onCreate)}>新建或导入角色</Button>}
        {onCancel ? (
          <Button variant="ghost" size="sm" className="role-entry-back" onClick={() => leaveAnd(onCancel)}>返回桌面</Button>
        ) : null}
      </header>
      <main className="role-entry-stage" aria-labelledby="role-entry-title">
        <div className="role-entry-heading">
          {showNavigation && <IconButton icon="chev-left" label="上一位角色"
            disabled={choiceIndex <= 0} onClick={() => pick(cards[choiceIndex - 1].roleId)}/>}
          <h1 id="role-entry-title">选择角色</h1>
          {showNavigation && <IconButton icon="chev-right" label="下一位角色"
            disabled={choiceIndex >= cards.length - 1} onClick={() => pick(cards[choiceIndex + 1].roleId)}/>}
        </div>
        <span className="nd-visually-hidden" id="role-entry-help">左右键挑选，按 Enter 进入桌面</span>
        {blockingError ? <div className="role-entry-note" role="alert">
          <p>{errorTitle}{errorReason && <small>{errorReason}</small>}</p>
          <Button busy={retrying} onClick={onRetry}>重试</Button>
        </div> : loading && cards.length === 0 ? <div className="role-entry-shelf" data-count="many" aria-busy="true">
          <div className="role-entry-rack">
            <div className="role-entry-track" aria-hidden="true">
              {[0, 1, 2, 3].map(index => <div className="role-entry-col" key={index}>
                <div className="role-entry-card role-entry-skeleton">
                  <span className="role-entry-window"/>
                  <span className="role-entry-foot"><span className="role-entry-skeleton-line"/></span>
                </div>
              </div>)}
            </div>
            <span className="role-entry-ledge" aria-hidden="true"/>
          </div>
          <p className="nd-visually-hidden" role="status">正在读取角色…</p>
        </div> : cards.length === 0 ? <div className="role-entry-empty" role="status">
          <p>还没有角色</p>
          <Button variant="entry" finish="framed" onClick={onCreate}>创建角色</Button>
        </div> : <>
          {inlineError && <div className="role-entry-note" role="alert">
            <p>{errorTitle}{errorReason && <small>{errorReason}</small>}</p>
            <Button busy={retrying} onClick={onRetry}>重试</Button>
          </div>}
          <div className="role-entry-shelf" data-count={countTier}>
            <div className="role-entry-rack">
              <div className="role-entry-track" ref={track} role="listbox" aria-label="角色" aria-orientation="horizontal" aria-describedby="role-entry-help"
                onKeyDown={onListKeyDown}>
                {cards.map((role, index) => {
                  const on = role.roleId === choice;
                  const stopped = stoppedOf(role);
                  const badge = entryBadge(role);
                  return <div className={'role-entry-col' + (on ? ' on' : '')} key={role.roleId}>
                    <div
                      role="option"
                      aria-selected={on}
                      aria-label={role.displayName + (stopped ? '，已停止' : '')}
                      aria-describedby="role-entry-help"
                      tabIndex={on ? 0 : -1}
                      className="role-entry-card"
                      data-builtin={role.isBuiltin ? '' : undefined}
                      data-stopped={stopped ? '' : undefined}
                      data-autofocus={autoFocus && on ? '' : undefined}
                      ref={element => {
                        if (element) {
                          cardsById.current.set(role.roleId, element);
                        } else {
                          cardsById.current.delete(role.roleId);
                        }
                      }}
                      onBlur={event => { if (event.relatedTarget) setAutoFocus(false); }}
                      onClick={() => pick(role.roleId)}
                      onDoubleClick={() => leaveAnd(() => onEnter(role.roleId))}
                    >
                      <span className="role-entry-head" aria-hidden="true">
                        <span>EX LIBRIS</span>
                        <span className="role-entry-no">№ {ordinal(index)}</span>
                      </span>
                      <span className="role-entry-window" aria-hidden="true">
                        <span className="role-entry-glyph">{firstCharacter(role.displayName)}</span>
                        <RolePortrait roleId={role.roleId} framing={on ? 'bust' : 'full'}
                          previewAssetId={primaryPortrait?.roleId === role.roleId ? primaryPortrait.assetId : undefined}/>
                      </span>
                      <span className="role-entry-foot" aria-hidden="true">
                        <b className="role-entry-name" title={role.displayName}>{role.displayName}{badge && <em>{badge}</em>}</b>
                        {stopped && <span className="role-entry-stop" title="仍可进入桌面查看资料和历史对话"><i/>已停止</span>}
                      </span>
                      <span className="role-entry-bio nd-visually-hidden">{entrySubtitle(role)}</span>
                      {on && <span className="role-entry-seal" aria-hidden="true"><span>{firstCharacter(role.displayName)}</span></span>}
                    </div>
                    {on && <div className="role-entry-tag role-entry-actions">
                      <span className="role-entry-string" aria-hidden="true"/>
                      <Button variant="entry" finish="framed" className="role-entry-tag-btn" onClick={() => leaveAnd(() => onEnter(role.roleId))}>进入桌面</Button>
                    </div>}
                  </div>;
                })}
              </div>
              <span className="role-entry-ledge" aria-hidden="true"/>
            </div>
          </div>
        </>}
      </main>
    </div>
  </UiThemeScope>;
}
