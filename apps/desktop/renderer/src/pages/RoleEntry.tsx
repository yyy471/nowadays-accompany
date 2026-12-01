import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { RoleListItem } from '../types';
import { Button, BrandMark, UiThemeScope, readMotionTime, useMotionPolicy } from '../ui';
import { useThemePreset } from '../ui/presets';
import { RolePortrait } from '../components/RolePortrait';
import { preloadRoleFace } from '../components/use-role-faces';
import { defaultEntryChoice, entryBadge, entryRoles, entrySubtitle, resolveEntryChoice } from '../entry/role-entry';

type EntryActivity = 'active' | 'stopping' | 'stopped';

function firstCharacter(name: string): string {
  return Array.from(name.trim())[0] || '角';
}

/** 书架上未选中藏书票的轻微倾斜，按序取用，避免整排过于整齐。 */
const TILTS = ['-0.8deg', '0.6deg', '-0.4deg', '0.9deg', '-0.6deg', '0.4deg', '-0.9deg', '0.7deg'];

function ordinal(index: number): string {
  return String(index + 1).padStart(2, '0');
}

/**
 * 选角页的大胸像。换角色时整块重挂（父层用 key），旧角色立刻消失，
 * 新角色等到自己的图就位再淡入——不再留上一张做交叉淡出，
 * 否则选框已经移走、画框里还停在原来的角色上。
 */
function RoleEntryBust({ roleId }: { roleId: string }) {
  return <div className="role-entry-bust"><RolePortrait roleId={roleId} framing="bust"/></div>;
}

/**
 * 冷启动选角页（DL-147）：进入工作区前先选一位角色。
 * C2 方向 A 的藏书票陈列：整页是一排立在书架上的票，选中那张原地放大并挂出「进入书房」吊牌。
 * 与关系页、对话页共享同一个「当前角色」，只在此处决定初始值。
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
}) {
  const { preset } = useThemePreset();
  const night = preset === 'nightwave';
  const motion = useMotionPolicy();
  const [selected, setSelected] = useState(() => defaultEntryChoice(roles));
  const [autoFocus, setAutoFocus] = useState(true);
  const [leaving, setLeaving] = useState(false);
  const firstCard = useRef<HTMLDivElement | null>(null);
  const root = useRef<HTMLDivElement | null>(null);
  const cardsById = useRef(new Map<string, HTMLDivElement>());
  const enterGuard = useRef(false);
  const cards = entryRoles(roles);
  const choice = resolveEntryChoice(roles, selected);
  const countTier = cards.length <= 1 ? 'one' : cards.length <= 3 ? 'few' : cards.length <= 6 ? 'mid' : 'many';
  const errorTitle = errorSource === 'details' ? '角色资料暂时无法更新。'
    : cards.length ? '暂时无法更新角色列表。' : '暂时无法读取角色列表。';
  // 角色列表读取失败按专项只给错误与重试；只有列表已就绪、单人详情读取失败时，
  // 才保留可用的角色与进入入口，用一条可重试的提示承载详情错误。
  const blockingError = Boolean(error) && (errorSource === 'list' || cards.length === 0);
  const inlineError = Boolean(error) && errorSource === 'details' && cards.length > 0;
  const reason = error.trim().split(/\r?\n/, 1)[0];
  const errorReason = reason === 'Failed to fetch' ? '无法连接本机服务。'
    : reason.length > 100 ? `${reason.slice(0, 100)}…` : reason;
  const stoppedOf = (role: RoleListItem) => activities?.[role.roleId] === 'stopped' || role.status === 'stopped';

  useEffect(() => {
    const next = resolveEntryChoice(roles, selected);
    if (next !== selected) setSelected(next);
  }, [roles, selected]);

  // 预取每位角色的头像：换人时只差一次本地接口往返，画框不会长时间空着。
  useEffect(() => {
    for (const role of cards) void preloadRoleFace(role.roleId);
    // 只在角色数量变化时预热一次，轮询刷新不重复请求。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cards.length]);

  useEffect(() => {
    if (!loading && !error && cards.length > 0) firstCard.current?.focus();
    // 只在首次载入后聚焦一次，避免轮询刷新抢走键盘焦点。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, cards.length === 0, Boolean(error)]);

  const focusOption = (roleId: string) => {
    const node = cardsById.current.get(roleId);
    if (!node) return;
    node.focus();
    node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };

  const pick = (roleId: string) => {
    setSelected(roleId);
    focusOption(roleId);
  };

  // 进入书房前先放完示例的一段离场：其余票沉下去、吊牌退出、整页淡出。
  const enter = (roleId: string) => {
    if (enterGuard.current) return;
    const duration = readMotionTime(root.current, '--nd-semantic-motion-page-exit', 260);
    if (motion.reduced || duration <= 0) { onEnter(roleId); return; }
    enterGuard.current = true;
    setLeaving(true);
    window.setTimeout(() => onEnter(roleId), duration);
    // 万一页面没有切走（父层拒绝或后端报错），别把选角页永久锁在离场态。
    window.setTimeout(() => { enterGuard.current = false; setLeaving(false); }, duration + 1500);
  };

  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const current = cards.findIndex(role => role.roleId === choice);
    const index = current < 0 ? 0 : current;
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
        if (target) enter(target);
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
    <div className={'role-entry' + (leaving ? ' is-leaving' : '')} ref={root} data-ui-preset={preset} data-theme={night ? 'night' : 'day'} data-motion={motion.reduced ? 'reduced' : 'full'}
      onKeyDownCapture={() => setAutoFocus(false)}>
      <header className="role-entry-header">
        <span className="role-entry-brand"><BrandMark/><span>Nowadays<small>A NOTE FOR YOUR EVERYDAY.</small></span></span>
      </header>
      <main className="role-entry-stage" aria-labelledby="role-entry-title">
        <span className="role-entry-lamp" aria-hidden="true"/>
        <h1 className="nd-visually-hidden" id="role-entry-title">选择角色</h1>
        <span className="nd-visually-hidden" id="role-entry-help">左右键挑选，按 Enter 进入书房</span>
        {blockingError ? <div className="role-entry-note" role="alert">
          <p>{errorTitle}{errorReason && <small>{errorReason}</small>}</p>
          <Button busy={retrying} onClick={onRetry}>重试</Button>
        </div> : loading && cards.length === 0 ? <div className="role-entry-shelf" data-count="many" aria-busy="true">
          <span className="role-entry-ornament" aria-hidden="true"><i/><b/><i/></span>
          <div className="role-entry-rack">
            <div className="role-entry-track" aria-hidden="true">
              {[0, 1, 2, 3].map(index => <div className="role-entry-col" key={index} style={{ '--i': Math.min(index, 8) } as React.CSSProperties}>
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
          <Button variant="entry" onClick={onCreate}>创建角色</Button>
        </div> : <>
          {inlineError && <div className="role-entry-note" role="alert">
            <p>{errorTitle}{errorReason && <small>{errorReason}</small>}</p>
            <Button busy={retrying} onClick={onRetry}>重试</Button>
          </div>}
          <div className="role-entry-shelf" data-count={countTier}>
            <span className="role-entry-ornament" aria-hidden="true"><i/><b/><i/></span>
            <div className="role-entry-rack">
              <div className="role-entry-track" role="listbox" aria-label="角色" aria-orientation="horizontal" aria-describedby="role-entry-help"
                onKeyDown={onListKeyDown}>
                {cards.map((role, index) => {
                  const on = role.roleId === choice;
                  const stopped = stoppedOf(role);
                  const badge = entryBadge(role);
                  return <div className={'role-entry-col' + (on ? ' on' : '')} key={role.roleId}
                    style={{ '--i': Math.min(index, 8), '--tilt': on ? '0deg' : TILTS[index % TILTS.length] } as React.CSSProperties}>
                    <div
                      role="option"
                      aria-selected={on}
                      aria-label={role.displayName + (stopped ? '，已停止' : '')}
                      aria-describedby="role-entry-help"
                      tabIndex={on ? 0 : -1}
                      className="role-entry-card"
                      data-builtin={role.isBuiltin ? '' : undefined}
                      data-stopped={stopped ? '' : undefined}
                      data-autofocus={autoFocus && index === 0 ? '' : undefined}
                      ref={element => {
                        if (element) {
                          cardsById.current.set(role.roleId, element);
                          if (index === 0) firstCard.current = element;
                        } else {
                          cardsById.current.delete(role.roleId);
                        }
                      }}
                      onBlur={() => setAutoFocus(false)}
                      onClick={() => setSelected(role.roleId)}
                      onDoubleClick={() => enter(role.roleId)}
                    >
                      <span className="role-entry-corners" aria-hidden="true"><i/><i/><i/><i/></span>
                      <span className="role-entry-head" aria-hidden="true">
                        <span>EX LIBRIS</span>
                        <span className="role-entry-no">№ {ordinal(index)}</span>
                      </span>
                      <span className="role-entry-window" aria-hidden="true">
                        <span className="role-entry-glyph">{firstCharacter(role.displayName)}</span>
                        {on ? <RoleEntryBust key={choice} roleId={choice}/> : <RolePortrait roleId={role.roleId} framing="full"/>}
                      </span>
                      <span className="role-entry-foot" aria-hidden="true">
                        <b className="role-entry-name">{role.displayName}{badge && <em>{badge}</em>}</b>
                        {stopped && <span className="role-entry-stop"><i/>已停止</span>}
                      </span>
                      <span className="role-entry-bio nd-visually-hidden">{entrySubtitle(role)}</span>
                      {on && <span className="role-entry-seal" aria-hidden="true"><span>{firstCharacter(role.displayName)}</span></span>}
                    </div>
                    <span className="role-entry-contact" aria-hidden="true"/>
                    {on && <div className="role-entry-tag role-entry-actions">
                      <span className="role-entry-string" aria-hidden="true"/>
                      <button type="button" className="role-entry-tag-btn" onClick={() => enter(role.roleId)}>
                        <span className="role-entry-hole" aria-hidden="true"/>
                        <span>进入书房</span>
                        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h9M8.5 4.5 12 8l-3.5 3.5"/></svg>
                      </button>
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
