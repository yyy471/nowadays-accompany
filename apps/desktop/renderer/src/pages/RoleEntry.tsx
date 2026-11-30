import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { RoleListItem } from '../types';
import { Button, BrandMark, UiThemeScope, readMotionTime, useMotionPolicy } from '../ui';
import { useThemePreset } from '../ui/presets';
import { RolePortrait } from '../components/RolePortrait';
import { defaultEntryChoice, entryBadge, entryRoles, entrySubtitle, resolveEntryChoice } from '../entry/role-entry';

type EntryActivity = 'active' | 'stopping' | 'stopped';

function firstCharacter(name: string): string {
  return Array.from(name.trim())[0] || '角';
}

/**
 * 选角页的大胸像。切换角色时保留上一张，新图在上层淡入 220ms；
 * 减少动效时直接替换，不再创建动画。
 */
function RoleEntryBust({ roleId, reduced }: { roleId: string; reduced: boolean }) {
  const [layers, setLayers] = useState<string[]>(() => roleId ? [roleId] : []);
  const root = useRef<HTMLDivElement | null>(null);
  const shown = useRef(roleId);
  const reducedRef = useRef(reduced);
  reducedRef.current = reduced;
  const settle = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (roleId === shown.current) return;
    shown.current = roleId;
    window.clearTimeout(settle.current);
    if (!roleId) { setLayers([]); return; }
    const duration = readMotionTime(root.current, '--nd-semantic-motion-component', 220);
    if (reducedRef.current || duration <= 0) { setLayers([roleId]); return; }
    setLayers(previous => previous[previous.length - 1] === roleId ? previous : [...previous.slice(-1), roleId]);
    settle.current = window.setTimeout(() => setLayers([roleId]), duration);
    return () => window.clearTimeout(settle.current);
  }, [roleId]);

  return <div className="role-entry-bust" ref={root}>
    {layers.map(id => <div key={id} className={`role-entry-bust-layer${id === roleId ? ' is-current' : ' is-leaving'}`}>
      <RolePortrait roleId={id}/>
    </div>)}
  </div>;
}

/**
 * 冷启动选角页（DL-147）：进入工作区前先选一位角色。
 * 与关系页、对话页共享同一个「当前角色」，只在此处决定初始值。
 * C2 改为藏书票陈列：listbox 键盘模型、零角色/读取失败各自独立，已有角色不显示创建入口与人数。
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
  const [previewId, setPreviewId] = useState(() => defaultEntryChoice(roles));
  const firstCard = useRef<HTMLButtonElement | null>(null);
  const root = useRef<HTMLDivElement | null>(null);
  const cardsById = useRef(new Map<string, HTMLButtonElement>());
  const previewTimer = useRef<number | undefined>(undefined);
  const cards = entryRoles(roles);
  const choice = resolveEntryChoice(roles, selected);
  const previewRole = cards.find(role => role.roleId === previewId)
    || cards.find(role => role.roleId === choice)
    || cards[0];
  const countTier = cards.length === 1 ? 'one' : cards.length <= 4 ? 'few' : 'many';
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
  const statusOf = (role: RoleListItem) => stoppedOf(role) ? '已停止'
    : role.status && role.status !== 'ready' ? '准备中' : '';

  useEffect(() => {
    const next = resolveEntryChoice(roles, selected);
    if (next !== selected) setSelected(next);
  }, [roles, selected]);

  useEffect(() => {
    if (!choice) { setPreviewId(''); return; }
    if (choice === previewId) return;
    window.clearTimeout(previewTimer.current);
    const delay = readMotionTime(root.current, '--nd-semantic-motion-micro', 120);
    if (motion.reduced || delay <= 0) { setPreviewId(choice); return; }
    previewTimer.current = window.setTimeout(() => setPreviewId(choice), delay);
    return () => window.clearTimeout(previewTimer.current);
  }, [choice, previewId, motion.reduced]);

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
        if (target) onEnter(target);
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
    <div className="role-entry" ref={root} data-ui-preset={preset} data-theme={night ? 'night' : 'day'} data-motion={motion.reduced ? 'reduced' : 'full'}
      onKeyDownCapture={() => setAutoFocus(false)}>
      <header className="role-entry-header">
        <span className="role-entry-brand"><BrandMark/><span>Nowadays<small>A NOTE FOR YOUR EVERYDAY.</small></span></span>
      </header>
      <main className="role-entry-stage" aria-labelledby="role-entry-title">
        <h1 className="role-entry-title nd-visually-hidden" id="role-entry-title">选择角色</h1>
        <p className="role-entry-help nd-visually-hidden" id="role-entry-help">用方向键选择角色，Home 和 End 移到首尾，Enter 进入书房，也可以双击卡片进入。</p>
        {blockingError ? <div className="role-entry-status role-entry-note" role="alert">
          <p className="role-entry-status-title">{errorTitle}</p>
          {errorReason && <p className="role-entry-error-reason">{errorReason}</p>}
          <Button busy={retrying} onClick={onRetry}>重试</Button>
        </div> : loading && cards.length === 0 ? <div className="role-entry-shelf role-entry-shelf-loading" aria-busy="true">
          <div className="role-entry-track" data-count="many" aria-hidden="true">
            {[0, 1, 2, 3].map(index => <div className="role-entry-card role-entry-skeleton-card" key={index}>
              <span className="role-entry-figure role-entry-skeleton-figure"/>
              <span className="role-entry-meta">
                <span className="role-entry-skeleton-line"/>
                <span className="role-entry-skeleton-line role-entry-skeleton-short"/>
              </span>
            </div>)}
          </div>
          <p className="nd-visually-hidden" role="status">正在读取角色…</p>
        </div> : cards.length === 0 ? <div className="role-entry-status" role="status">
          <p className="role-entry-status-title">还没有角色</p>
          <Button variant="entry" onClick={onCreate}>创建角色</Button>
        </div> : <>
          {inlineError && <div className="role-entry-status role-entry-note role-entry-note-inline" role="alert">
            <p className="role-entry-status-title">{errorTitle}</p>
            {errorReason && <p className="role-entry-error-reason">{errorReason}</p>}
            <Button busy={retrying} onClick={onRetry}>重试</Button>
          </div>}
          <div className="role-entry-showcase">
            <article className="role-entry-plate" aria-live="polite" aria-atomic="true">
              <div className="role-entry-plate-top"><span>人物藏书票</span><span>{statusOf(previewRole) || '馆藏'}</span></div>
              <div className="role-entry-mat">
                <span className="role-entry-initial" aria-hidden="true">{firstCharacter(previewRole.displayName)}</span>
                <RoleEntryBust roleId={previewRole.roleId} reduced={motion.reduced}/>
              </div>
              <div className="role-entry-plate-name">
                <strong title={previewRole.displayName}>{previewRole.displayName}</strong>
                {entryBadge(previewRole) && <em>{entryBadge(previewRole)}</em>}
              </div>
              <p className="role-entry-plate-bio">{entrySubtitle(previewRole)}</p>
            </article>
          </div>
          <div className="role-entry-shelf">
            <div className="role-entry-track" role="listbox" aria-label="角色列表" aria-orientation="horizontal" aria-describedby="role-entry-help"
              data-count={countTier} onKeyDown={onListKeyDown}>
              {cards.map((role, index) => <button
                type="button"
                key={role.roleId}
                role="option"
                aria-selected={role.roleId === choice}
                className="role-entry-card"
                ref={element => {
                  if (element) {
                    cardsById.current.set(role.roleId, element);
                    if (index === 0) firstCard.current = element;
                  } else {
                    cardsById.current.delete(role.roleId);
                  }
                }}
                tabIndex={role.roleId === choice ? 0 : -1}
                data-autofocus={autoFocus && index === 0 ? '' : undefined}
                data-builtin={role.isBuiltin ? '' : undefined}
                data-stopped={stoppedOf(role) ? '' : undefined}
                style={{ animationDelay: `calc(var(--nd-semantic-motion-stagger) * ${Math.min(index, 8)})` }}
                onBlur={() => setAutoFocus(false)}
                onClick={() => setSelected(role.roleId)}
                onDoubleClick={() => onEnter(role.roleId)}
              >
                <span className="role-entry-figure">
                  <span className="role-entry-initial" aria-hidden="true">{firstCharacter(role.displayName)}</span>
                  <RolePortrait roleId={role.roleId}/>
                  <span className="role-entry-seal" aria-hidden="true">此位</span>
                  {stoppedOf(role) && <span className="role-entry-stopped">已停止</span>}
                </span>
                <span className="role-entry-meta">
                  <span className="role-entry-name"><strong title={role.displayName}>{role.displayName}</strong>{entryBadge(role) && <em>{entryBadge(role)}</em>}</span>
                  <span className="role-entry-bio">{entrySubtitle(role)}</span>
                </span>
              </button>)}
            </div>
          </div>
        </>}
      </main>
      {cards.length > 0 && (!error || errorSource === 'details') && <footer className="role-entry-actions">
        <div className="role-entry-buttons">
          <Button variant="entry" disabled={!choice} onClick={() => choice && onEnter(choice)}>进入书房</Button>
        </div>
      </footer>}
    </div>
  </UiThemeScope>;
}
