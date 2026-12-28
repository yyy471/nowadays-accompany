import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { PaperSkeleton } from '../components/PaperSkeleton';
import { RoleFace } from '../components/RoleFace';
import { Button, Disclosure, Field, Select, ControlButton, Icon, IconButton, Modal, StatusDot, Textarea, UiThemeScope, readMotionPx, readMotionTime, readMotionValue, useMotionPolicy, type DotStatus } from '../ui';
import { ConfigNotice } from '../components/config/ConfigNotice';
import { ConfigThemeTransition } from '../ui/config-theme-transition';
import { api, ApiError } from '../api';
import { makeUuid } from '../conversation/session-types';
import { errorDescriptions } from '../lib/error-descriptions';
import type { FeedChanges } from '../activity/use-feed-events';
import { isFirstActivation, wakeText } from '../feed/wake-label';
import { useRoleActivity, type RoleActivityView } from '../activity/role-activity';
import type { RoleListItem } from '../types';
import {
  loadFeed, loadUpcoming, loadTranscript, createFeedVisibilityFilter, upcomingForRole, orderedExchangeTurns, awaitingReplyFor, type Exchange, type ExchangeTurn,
  type Activity, type DialogueAction, type FeedActionItem, type FeedActivityOrigin, type FeedData, type Task, type Wake,
} from '../feed/data';

import { dailyEvents, isRoutine, publicOutcome, readFeedView, type FeedType, type FeedEvent, type FeedView } from '../feed/reading';
type Range = 'today' | 'week' | 'all';
type LoadState<T> = { data: T | null; error: string; initialFailure?: boolean; loading: boolean };
type RefreshResult = { id: number; ok: boolean };
type RefreshRequest = { feed?: number; upcoming?: number };
type RefreshNotice = { message: string; tone: 'success' | 'warning' | 'error' };
type Status = { status: DotStatus; label: string; bare?: boolean; faint?: boolean; pulse?: boolean };
type ChatTarget = { roleId: string; windowId: string; messageId?: string; eventId: string };

const types: Array<[FeedType | 'all', string]> = [
  ['all', '全部'], ['exchange', '往来'], ['share', '分享'], ['activity', '活动'], ['wake', '安排'], ['system', '系统'],
];
const ranges: Array<[Range, string]> = [['today', '今天'], ['week', '7 天'], ['all', '不限时间']];
const labels: Record<FeedType, string> = { exchange: '往来', share: '分享', activity: '活动', wake: '安排', system: '系统' };
function eventLabel(event: FeedEvent) {
  if (event.dialogueAction) return '对话行动';
  return event.wake && isFirstActivation(event.wake) ? '首次活动' : labels[event.type];
}

const activityOriginLabels: Record<FeedActivityOrigin, string> = {
  reflection_evening: '晚间回顾',
  reflection_memory: '记忆整理后反思',
  reflection_idle: '独处思考',
  coplay: '扩展共玩',
  dialogue_observation: '跨角色观察',
  first_activation: '首次活动',
  budget_resume: '额度恢复',
  schedule: '预定安排',
  autonomy: '自主活动',
};

function activityOriginLabel(origin?: FeedActivityOrigin): string | null {
  return origin ? activityOriginLabels[origin] : null;
}

function activityOriginFallback(origin?: FeedActivityOrigin): string | null {
  if (origin === 'first_activation') return '首次进入自主活动';
  if (origin === 'budget_resume') return '恢复并继续未完任务';
  if (origin === 'schedule') return '完成了预定活动';
  return null;
}

function actionsSummary(actions?: readonly FeedActionItem[]): string {
  return (actions ?? []).map(item => item.label).join('；');
}

function feedErrorText(error: unknown, fallback: string) {
  if (!(error instanceof ApiError)) return fallback;
  if (error.code === 'BACKEND_OFFLINE' || error.code === 'BACKEND_UNREACHABLE') return '本地服务暂时连不上';
  return errorDescriptions.get(error.code ?? '') ?? fallback;
}

function useFeedRead<T>(roles: RoleListItem[], loader: (roles: RoleListItem[], signal: AbortSignal) => Promise<T>, activePage: boolean) {
  const [state, setState] = useState<LoadState<T>>({ data: null, error: '', loading: true });
  const [retry, setRetry] = useState(0);
  const [refreshResult, setRefreshResult] = useState<RefreshResult | null>(null);
  const retrySeq = useRef(0);
  const pendingRetry = useRef(0);
  // 供事件流静默补刷：不入队 refreshResult，也不打扰手动刷新提示。
  const silentRead = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!activePage) { pendingRetry.current = 0; return; }
    let active = true;
    let running = false;
    let reloadQueued = false;
    const controller = new AbortController();
    const retryToken = pendingRetry.current === retry ? retry : 0;
    const isCurrent = () => active && retrySeq.current === retry;
    const read = async (entry = false) => {
      if (!isCurrent()) return;
      if (running) { reloadQueued = true; return; }
      running = true;
      let ok = false;
      try {
        const data = await loader(roles, controller.signal);
        ok = true;
        if (isCurrent()) setState({ data, error: '', loading: false });
      } catch (error) {
        if (isCurrent()) {
          setState(previous => ({
            ...previous, loading: false, initialFailure: entry && previous.loading && !retryToken,
            error: feedErrorText(error, '暂时无法读取，请重试。'),
          }));
        }
      } finally {
        running = false;
        if (isCurrent() && retryToken && pendingRetry.current === retryToken) {
          pendingRetry.current = 0;
          setRefreshResult({ id: retryToken, ok });
        }
        if (reloadQueued && isCurrent()) {
          reloadQueued = false;
          void read();
        }
      }
    };
    void read(true);
    silentRead.current = () => { void read(); };
    const onVisible = () => { if (!document.hidden) void read(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      active = false;
      silentRead.current = null;
      controller.abort();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [roles, loader, retry, activePage]);
  const reload = useCallback(() => { silentRead.current?.(); }, []);
  return {
    ...state,
    refreshResult,
    reload,
    retry: () => {
      const token = ++retrySeq.current;
      pendingRetry.current = token;
      setRetry(token);
      return token;
    },
  };
}

function eventList(data: FeedData, wakes: readonly Wake[], roleActivities: readonly RoleActivityView[]): FeedEvent[] {
  const events: FeedEvent[] = [
    ...data.exchanges.map(exchange => ({
      id: JSON.stringify(['exchange', exchange.sessionId]), roleId: exchange.initiatorRoleId,
      at: exchange.startedAt, type: 'exchange' as const, exchange,
    })),
    ...wakes.map(wake => ({
      id: JSON.stringify([wake.roleId, 'wake', wake.wakeId]), roleId: wake.roleId,
      at: wake.createdAt, type: wake.kind === 'budget_resume' ? 'system' as const : 'wake' as const, wake,
    })),
    ...data.activities.map(activity => ({
      id: JSON.stringify([activity.roleId, 'activity', activity.activityId]), roleId: activity.roleId,
      at: activity.sharedMessage?.createdAt ?? activity.startedAt,
      type: activity.sharedMessageId ? 'share' as const : 'activity' as const, activity,
    })),
    ...data.dialogueActions.map(dialogueAction => ({
      id: JSON.stringify([dialogueAction.roleId, 'dialogue-action', dialogueAction.executionId]),
      roleId: dialogueAction.roleId,
      at: dialogueAction.startedAt,
      type: 'activity' as const,
      dialogueAction,
    })),
    ...roleActivities.filter(role => role.state === 'stopped' && role.confirmedAt).map(role => ({
      id: JSON.stringify([role.roleId, 'stop', role.confirmedAt]), roleId: role.roleId,
      at: role.confirmedAt!, type: 'system' as const, roleActivity: role,
    })),
  ];
  return events.filter(event => Number.isFinite(Date.parse(event.at)) && Date.parse(event.at) <= Date.now())
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.id.localeCompare(a.id));
}

function dialogueActionStatus(dialogueAction: DialogueAction): Status {
  if (dialogueAction.status === 'superseded') return { status: 'off', label: '已被替代' };
  if (dialogueAction.status === 'failed') return { status: 'error', label: '失败' };
  if (dialogueAction.status === 'running' || dialogueAction.actions.some(item => item.status === 'running')) {
    return { status: 'off', label: '进行中', pulse: true };
  }
  if (dialogueAction.actions.some(item => item.status === 'failed')) return { status: 'error', label: '部分行动失败' };
  if (dialogueAction.actions.some(item => item.status === 'unknown')) return { status: 'off', label: '部分结果未知' };
  if (dialogueAction.status === 'paused') return { status: 'off', label: '已暂停' };
  return { status: 'ok', label: '已完成', bare: true, faint: true };
}

function activityStatus(activity: Activity, task?: Task, role?: RoleActivityView): Status {
  if (activity.status === 'running') return { status: 'off', label: '进行中', pulse: true };
  if (activity.status === 'failed') return { status: 'error', label: '失败' };
  if (activity.status === 'paused') {
    if (awaitingReplyFor(activity, task)) return { status: 'dirty', label: '等你回复' };
    if (task?.waitReason === 'AWAITING_USER_INPUT') return { status: 'off', label: '已暂停' };
    if (task?.waitReason === 'CIRCUIT_BREAKER') return { status: 'error', label: '连续失败，已暂停' };
    if (task?.waitReason === 'AUTONOMY_BUDGET_EXHAUSTED') return { status: 'off', label: '额度用尽，已暂停' };
    if (role && role.state !== 'active') return { status: 'off', label: '角色已停止，已暂停' };
    return { status: 'off', label: '已暂停' };
  }
  return { status: 'ok', label: '已完成', bare: true, faint: true };
}
function wakeStatus(wake: Wake, role?: RoleActivityView): Status {
  if (wake.status === 'cancelled') return { status: 'off', label: '已取消' };
  if (wake.status === 'pending') {
    return role && role.state !== 'active'
      ? { status: 'off', label: '不会执行' }
      : { status: 'follow', label: '待执行', bare: true };
  }
  if (wake.status === 'claimed') return { status: 'off', label: '执行中', pulse: true };
  if (wake.hasError) return { status: 'error', label: '执行失败' };
  return { status: 'ok', label: '已执行', bare: true, faint: true };
}
function dateKey(value: string | Date): string {
  const date = new Date(value);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}
function dateLabel(value: string | Date): string {
  return new Date(value).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' });
}
function timeLabel(value: string): string {
  return new Date(value).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}
function dateTime(value: string | null | undefined): string {
  if (!value) return '—';
  return `${dateLabel(value)} ${timeLabel(value)}`;
}
function scheduleTime(value: string, day: string | Date): string {
  return dateKey(value) === dateKey(day) ? timeLabel(value) : dateTime(value);
}
function duration(start: string, end: string): string {
  const minutes = Math.max(1, Math.round((Date.parse(end) - Date.parse(start)) / 60000));
  return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
}
function StatusView({ value, visible = false }: { value: Status; visible?: boolean }) {
  return <span className="feed-status" data-pulse={value.pulse || undefined}><StatusDot status={value.status} label={value.label} bare={!visible && value.bare} faint={value.faint}/></span>;
}
function Intent({ children, letter = false }: { children: ReactNode; letter?: boolean }) {
  const id = useId();
  const text = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const requestedChange = useRef(false);
  const { reduced } = useMotionPolicy();
  useLayoutEffect(() => {
    const element = text.current;
    const changed = requestedChange.current;
    requestedChange.current = false;
    if (!element || !changed || reduced) return;
    const duration = readMotionTime(element, expanded ? '--nd-semantic-motion-component' : '--nd-semantic-motion-component-exit', expanded ? 220 : 160);
    const offset = readMotionPx(element, '--nd-semantic-motion-detail-page-offset', 4);
    const current = element.animate([{ opacity: 0, transform: `translateY(${expanded ? -offset : offset}px)` }, { opacity: 1, transform: 'none' }], {
      duration, easing: readMotionValue(element, expanded ? '--nd-semantic-motion-ease-out' : '--nd-semantic-motion-ease-in', 'ease'),
    });
    return () => current.cancel();
  }, [expanded, reduced]);
  useLayoutEffect(() => {
    const element = text.current;
    if (!element || expanded) return;
    let active = true;
    const measure = () => { if (active) setOverflow(element.scrollHeight > element.clientHeight + 1); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    void document.fonts?.ready.then(measure);
    return () => { active = false; observer.disconnect(); };
  }, [children, expanded]);
  return <div className="feed-intent"><p id={id} ref={text} className={letter ? 'feed-letter-text' : undefined} data-collapsed={!expanded || undefined}>{children}</p>
    {(overflow || expanded) && <ControlButton className="feed-expand" aria-controls={id} aria-expanded={expanded} onClick={() => {
      requestedChange.current = true;
      setExpanded(value => !value);
    }}>{expanded ? '收起' : '展开'}<Icon name="chevron" size={12}/></ControlButton>}
  </div>;
}

function ExchangeTranscript({ exchange }: { exchange: Exchange }) {
  const [turns, setTurns] = useState<ExchangeTurn[] | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void loadTranscript(exchange.sessionId, controller.signal).then(detail => {
      if (!controller.signal.aborted) setTurns(orderedExchangeTurns(detail.turns));
    }).catch(reason => {
      if (!controller.signal.aborted) setError(feedErrorText(reason, '暂时无法读取往来记录。'));
    });
    return () => controller.abort();
  }, [exchange.sessionId, exchange.turnCount, retry]);
  if (error) return <p role="alert">{error} <Button size="sm" onClick={() => setRetry(n => n + 1)}>重试</Button></p>;
  if (!turns) return <p role="status">正在读取聊天记录…</p>;
  return <ol className="feed-transcript" aria-label="完整聊天记录">{turns.map(turn => <li key={turn.exchangeId}>
    <strong>{turn.speakerName}</strong> · <time dateTime={turn.createdAt}>{dateTime(turn.createdAt)}</time>
    <p className="feed-letter-text">{turn.content}</p>
  </li>)}</ol>;
}

function EventContent({ event, activityWake, daily }: { event: FeedEvent; activityWake?: Wake; daily: boolean }) {
  if (event.exchange) return <p className="feed-exchange-topic">{event.exchange.topic}</p>;
  const message = event.activity?.sharedMessage;
  if (message?.channel === 'phone') return <p className="feed-letter-text">收到新短信</p>;
  if (message) {
    if (daily) return <Intent letter>{message.content}</Intent>;
    const actions = event.activity?.actions ?? [];
    if (!actions.length) return <p className="feed-letter-text">{message.content}</p>;
    return <>
      <p className="feed-letter-text">{message.content}</p>
      <p className="feed-action-note">同时{actionsSummary(actions)}</p>
    </>;
  }
  if (event.type === 'share') return <p className="feed-muted">分享原文不可用</p>;
  if (daily && (event.activity || event.dialogueAction)) {
    const item = event.activity ?? event.dialogueAction!;
    const outcome = item.status === 'superseded' ? null : publicOutcome(item.actions ?? []);
    const description = activityWake?.displayIntent && !isFirstActivation(activityWake) ? activityWake.displayIntent
      : activityOriginLabel(event.activity?.origin);
    return <Intent>{outcome || description || (event.dialogueAction ? '对话中的行动' : '自主活动')}</Intent>;
  }
  if (event.activity) {
    const summary = actionsSummary(event.activity.actions);
    if (summary) return <Intent>{summary}</Intent>;
    if (activityWake?.displayIntent) return <p>{wakeText(activityWake)}</p>;
    const fallback = event.activity.status === 'completed' ? activityOriginFallback(event.activity.origin) : activityOriginLabel(event.activity.origin);
    return fallback ? <p className="feed-muted">{fallback}</p> : null;
  }
  if (event.dialogueAction) {
    const summary = actionsSummary(event.dialogueAction.actions);
    return summary ? <Intent>{summary}</Intent> : null;
  }
  if (event.roleActivity) return <p>不再产生新的活动，已排的安排保留</p>;
  if (event.wake) {
    const time = scheduleTime(event.wake.scheduledAt, event.at);
    if (event.wake.kind === 'budget_resume' && event.wake.status === 'pending') return <p>进度已保存，{time}继续</p>;
    return <Intent><span className="feed-number">{time}</span> {wakeText(event.wake)}</Intent>;
  }
  return null;
}

function moveTimelineFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || !(event.target instanceof HTMLElement)) return;
  const item = event.target.closest('.feed-event');
  const currentButton = item?.querySelector<HTMLButtonElement>('.feed-detail');
  if (!currentButton) return;
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.feed-event .feed-detail')];
  const current = buttons.indexOf(currentButton);
  let next = current;
  if (event.key === 'Home') next = 0;
  if (event.key === 'End') next = buttons.length - 1;
  if (event.key === 'ArrowDown') next = Math.min(current + 1, buttons.length - 1);
  if (event.key === 'ArrowUp') next = Math.max(current - 1, 0);
  const button = buttons[next];
  if (!button) return;
  event.preventDefault();
  button.focus();
  button.closest('.feed-event')?.scrollIntoView({ block: 'nearest' });
}

function Upcoming({ wakes, roles, states, portraits, onOpen }: { wakes: Wake[]; roles: RoleListItem[]; states: RoleActivityView[]; portraits: FeedData['portraits']; onOpen: (event: FeedEvent, source: HTMLElement) => void }) {
  return <ul className="feed-next-list">{wakes.map(wake => {
    const role = roles.find(item => item.roleId === wake.roleId);
    const state = states.find(item => item.roleId === wake.roleId);
    const status = wakeStatus(wake, state);
    const item: FeedEvent = { id: JSON.stringify([wake.roleId, 'wake', wake.wakeId]), roleId: wake.roleId, at: wake.createdAt, type: 'wake', wake };
    return <li className="feed-next-item" key={item.id} onClick={event => {
      if ((event.target as Element).closest('button')) return;
      const trigger = event.currentTarget.querySelector<HTMLButtonElement>('.feed-next-open');
      if (trigger) onOpen(item, trigger);
    }}>
      <RoleFace name={role?.displayName || '角色'} image={portraits[wake.roleId]}/>
      <div className="feed-next-heading"><ControlButton className="feed-next-open" onClick={event => onOpen(item, event.currentTarget)}>{role?.displayName || '角色'}</ControlButton>
        {isFirstActivation(wake) && <span className="feed-kind">首次活动</span>}
        {wake.kind === 'budget_resume' && <span className="feed-kind">额度恢复后</span>}<time dateTime={wake.scheduledAt}>{scheduleTime(wake.scheduledAt, new Date())}</time></div>
      <Intent>{wakeText(wake)}</Intent>{!status.bare && <StatusView value={status} visible/>}
    </li>;
  })}</ul>;
}

export type FeedReplyDraft = { roleId: string; text: string; submission?: { content: string; id: string } };

export function FeedPage({ replies, update, active, roles, rolesLoading, roleError, retryingRoles, onRetryRoles, onOpenChat }: {
  replies: Map<string, FeedReplyDraft>;
  update?: { changes: FeedChanges | null };
  active: boolean; roles: RoleListItem[]; rolesLoading: boolean; roleError: string; retryingRoles?: boolean; onRetryRoles: () => void; onOpenChat: (target: ChatTarget) => void;
}) {
  const { reduced } = useMotionPolicy();
  // 角色活动快照由 App 层的 RoleActivityProvider 统一维护；动态只订阅，不重复读取。
  const { activities: roleActivities, refresh: refreshActivities } = useRoleActivity();
  const canRead = active && !rolesLoading && !roleError;
  // 动态页可见时顺势刷新共享快照；并发读取由 Provider 合并，不会与首页重复。
  useEffect(() => {
    if (!active) return;
    void refreshActivities();
  }, [active, refreshActivities]);
  const feed = useFeedRead(roles, loadFeed, canRead);
  const upcoming = useFeedRead(roles, loadUpcoming, canRead);
  const [scheduleOpen, setScheduleOpen] = useState(() => window.matchMedia('(min-width: 1100px)').matches);
  useEffect(() => {
    const wide = window.matchMedia('(min-width: 1100px)');
    const resize = () => setScheduleOpen(wide.matches);
    wide.addEventListener('change', resize);
    return () => wide.removeEventListener('change', resize);
  }, []);
  const [view, setView] = useState<FeedView>(readFeedView);
  const changeView = (next: FeedView) => {
    setView(next);
    try { localStorage.setItem('nowadays-feed-view', next); } catch { /* 只在当前窗口保留。 */ }
  };
  const [roleId, setRoleId] = useState('all');
  const [type, setType] = useState<FeedType | 'all'>('all');
  const [range, setRange] = useState<Range>('week');
  const [selectedSnapshot, setSelected] = useState<FeedEvent | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [source, setSource] = useState<HTMLElement | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [refreshRequest, setRefreshRequest] = useState<RefreshRequest | null>(null);
  const [refreshNotice, setRefreshNotice] = useState<RefreshNotice | null>(null);
  const [replyDraft, setReplyDraft] = useState('');
  const [replyBusy, setReplyBusy] = useState(false);
  const [replyError, setReplyError] = useState('');
  const replyEvent = useRef<string | null>(null);
  const [focusReply, setFocusReply] = useState(false);
  const [expandedDays, setExpandedDays] = useState<Set<string>>(() => new Set());
  const [locatedEvent, setLocatedEvent] = useState<string | null>(null);
  const [seen, setSeen] = useState<Set<string>>(() => new Set());
  const [fading, setFading] = useState<Set<string>>(() => new Set());
  const [now, setNow] = useState(Date.now());
  const since = useRef<number | null>(null);
  const openedAt = useRef(0);
  const savedOpen = useRef(false);
  const pendingChat = useRef<ChatTarget | null>(null);
  const returnToEvent = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const [displayedFilter, setDisplayedFilter] = useState({ roleId, type, range, view });
  const filterRef = useRef(displayedFilter);
  filterRef.current = displayedFilter;
  useEffect(() => {
    const visible = filterRef.current;
    if (roleId === visible.roleId && type === visible.type && range === visible.range && view === visible.view) return;
    const next = { roleId, type, range, view };
    const element = listRef.current?.querySelector<HTMLElement>('.feed-filter-results');
    if (reduced || !element) { setDisplayedFilter(next); return; }
    let cancelled = false;
    const departure = element.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: readMotionTime(element, '--nd-semantic-motion-micro-exit', 90),
      easing: readMotionValue(element, '--nd-semantic-motion-ease-in', 'ease-in'), fill: 'forwards',
    });
    let arrival: Animation | undefined;
    void departure.finished.then(() => {
      if (cancelled) return;
      flushSync(() => setDisplayedFilter(next));
      if (cancelled) return;
      const offset = readMotionPx(element, '--nd-semantic-motion-detail-page-offset', 4);
      arrival = element.animate([{ opacity: 0, transform: `translateY(${offset}px)` }, { opacity: 1, transform: 'none' }], {
        duration: readMotionTime(element, '--nd-semantic-motion-component', 220),
        easing: readMotionValue(element, '--nd-semantic-motion-ease-out', 'ease-out'), fill: 'backwards',
      });
      departure.cancel();
    }, () => { /* 快速切换筛选时取消旧动画。 */ });
    return () => { cancelled = true; departure.cancel(); arrival?.cancel(); };
  }, [roleId, type, range, view, reduced]);
  useEffect(() => {
    if (since.current !== null) return;
    const time = Date.now();
    openedAt.current = time;
    try {
      const previous = Number(localStorage.getItem('nowadays-feed-last-open'));
      since.current = previous > 0 && previous <= time ? previous : time - 86400000;
    } catch { since.current = time - 86400000; }
  }, []);
  useEffect(() => {
    if (!canRead || !feed.data || savedOpen.current) return;
    savedOpen.current = true;
    try { localStorage.setItem('nowadays-feed-last-open', String(openedAt.current)); } catch { /* 本机偏好不可写时仅保留本次状态。 */ }
  }, [canRead, feed.data]);
  useEffect(() => {
    if (!active) return;
    let timer: number;
    function sync() {
      window.clearInterval(timer);
      if (document.hidden) return;
      setNow(Date.now());
      timer = window.setInterval(() => setNow(Date.now()), 30000);
    }
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', sync); };
  }, [active]);
  useEffect(() => { if (roleId !== 'all' && !roles.some(role => role.roleId === roleId)) setRoleId('all'); }, [roles, roleId]);
  useLayoutEffect(() => {
    if (!active) { setLocatedEvent(null); return; }
    if (!returnToEvent.current) return;
    const id = returnToEvent.current;
    returnToEvent.current = null;
    const root = listRef.current;
    const card = [...(root?.querySelectorAll<HTMLElement>('[data-feed-event]') ?? [])]
      .find(element => element.dataset.feedEvent === id);
    if (!root || !card) {
      document.getElementById('feed-title')?.focus({ preventScroll: true });
      return;
    }
    const chatTrigger = card.querySelector<HTMLButtonElement>('button[data-feed-chat]:enabled');
    const focusTarget = chatTrigger ?? card.querySelector<HTMLButtonElement>('.feed-detail');
    const scrollTarget = card.offsetHeight < root.clientHeight ? card : focusTarget ?? card;
    scrollTarget.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    focusTarget?.focus({ preventScroll: true });
    setLocatedEvent(id);
  }, [active]);
  useEffect(() => {
    if (!canRead) {
      setRefreshRequest(null);
      setRefreshNotice(null);
      return;
    }
    if (!refreshRequest) return;
    const feedResult = feed.refreshResult;
    const upcomingResult = upcoming.refreshResult;
    if (refreshRequest.feed && feedResult?.id !== refreshRequest.feed) return;
    if (refreshRequest.upcoming && upcomingResult?.id !== refreshRequest.upcoming) return;
    const feedOk = refreshRequest.feed ? feedResult?.ok : null;
    const upcomingOk = refreshRequest.upcoming ? upcomingResult?.ok : null;
    let notice: RefreshNotice = { message: '动态与安排已刷新', tone: 'success' };
    if (feedOk === false && upcomingOk === false) notice = { message: '动态与安排暂时无法刷新', tone: 'error' };
    else if (feedOk === false) notice = upcomingOk
      ? { message: '安排已刷新，动态暂时无法刷新', tone: 'warning' }
      : { message: '动态暂时无法刷新', tone: 'error' };
    else if (upcomingOk === false) notice = feedOk
      ? { message: '动态已刷新，安排暂时无法刷新', tone: 'warning' }
      : { message: '安排暂时无法刷新', tone: 'error' };
    else if (upcomingOk === null) notice = { message: '动态已刷新', tone: 'success' };
    else if (feedOk === null) notice = { message: '安排已刷新', tone: 'success' };
    setRefreshNotice(notice);
    setRefreshRequest(null);
  }, [canRead, feed.refreshResult, upcoming.refreshResult, refreshRequest]);
  const refresh = (scope?: keyof RefreshRequest) => {
    if (!canRead || refreshRequest) return;
    setRefreshNotice(null);
    // 手动刷新同时同步共享活动快照，保持角色状态与动态一致。
    void refreshActivities();
    setRefreshRequest({
      feed: scope !== 'upcoming' ? feed.retry() : undefined,
      upcoming: scope !== 'feed' ? upcoming.retry() : undefined,
    });
  };
  // 进入页面和窗口恢复时由 useFeedRead 拉取，其余时间只补读发生变化的列表。
  useEffect(() => {
    if (!update) return;
    const { changes } = update;
    if (!changes || changes.has('wake') || changes.has('role_activity')) {
      feed.reload();
      upcoming.reload();
    } else if (changes.has('activity') || changes.has('exchange')) {
      feed.reload();
    }
  }, [update, feed.reload, upcoming.reload]);
  const isVisible = useMemo(() => createFeedVisibilityFilter(roles), [roles]);
  const events = useMemo(() => feed.data ? eventList(feed.data, upcoming.data?.wakes ?? [], roleActivities).filter(isVisible) : [],
    [feed.data, upcoming.data, roleActivities, isVisible]);
  const selected = useMemo(() => {
    if (!selectedSnapshot || !isVisible(selectedSnapshot)) return null;
    if (selectedSnapshot.wake && upcoming.data) {
      const wake = upcoming.data.wakes.find(item => item.roleId === selectedSnapshot.roleId && item.wakeId === selectedSnapshot.wake?.wakeId);
      return wake ? { ...selectedSnapshot, wake, type: wake.kind === 'budget_resume' ? 'system' as const : 'wake' as const } : null;
    }
    return feed.data ? events.find(event => event.id === selectedSnapshot.id) ?? null : selectedSnapshot;
  }, [selectedSnapshot, isVisible, upcoming.data, feed.data, events]);
  useEffect(() => {
    if (sheetOpen && selectedSnapshot && !selected) {
      setSheetOpen(false);
      setAnnouncement('这条记录已不可用');
    }
  }, [sheetOpen, selectedSnapshot, selected]);
  const daily = displayedFilter.view === 'daily';
  const pending = upcomingForRole(upcoming.data?.wakes ?? [], displayedFilter.roleId).filter(isVisible);
  const scoped = events.filter(event => (displayedFilter.roleId === 'all' || event.roleId === displayedFilter.roleId || event.exchange?.targetRoleId === displayedFilter.roleId)
    && (daily || displayedFilter.type === 'all' || event.type === displayedFilter.type)
    && (displayedFilter.range === 'all' || (displayedFilter.range === 'today' ? dateKey(event.at) === dateKey(new Date(now)) : now - Date.parse(event.at) <= 7 * 86400000)));
  const candidates = daily ? dailyEvents(scoped, pending) : scoped;
  const filterKey = JSON.stringify(displayedFilter);
  // 阅读时只固定已有记录的 ID。始终从最新快照取正文与权限，撤销、失效和回复即时生效。
  const [reading, setReading] = useState<{ key: string; ids: Set<string> } | null>(null);
  const holding = reading?.key === filterKey;
  const filtered = holding ? candidates.filter(item => reading.ids.has(item.id)) : candidates;
  const freshCount = candidates.length - filtered.length;
  useLayoutEffect(() => {
    setReading(null);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [filterKey]);
  const currentData = feed.data;
  const tasks = useMemo(() => new Map(currentData?.tasks.map(task => [JSON.stringify([task.roleId, task.taskId]), task])), [currentData]);
  const taskFor = (role: string, id?: string | null) => tasks.get(JSON.stringify([role, id]));
  const awaitingFor = (event: FeedEvent) => awaitingReplyFor(event.activity, event.activity ? taskFor(event.roleId, event.activity.taskId) : undefined);
  const collapsedCounts = new Map<string, number>();
  const groups: Array<{ day: string; at: string; events: FeedEvent[] }> = [];
  const waiting: FeedEvent[] = [];
  const collapsible = (entry: FeedEvent) => daily ? isRoutine(entry) : !!entry.roleActivity && displayedFilter.type === 'all';
  for (const event of filtered) {
    if (daily && event.type === 'share' && awaitingFor(event)) { waiting.push(event); continue; }
    const day = dateKey(event.at);
    if (collapsible(event)) collapsedCounts.set(day, (collapsedCounts.get(day) ?? 0) + 1);
    const last = groups.at(-1);
    if (last?.day === day) last.events.push(event);
    else groups.push({ day, at: event.at, events: [event] });
  }
  if (waiting.length) groups.unshift({ day: 'waiting', at: waiting[0].at, events: waiting });
  useEffect(() => { if (feed.data) setAnnouncement(`显示 ${filtered.length} 条动态`); }, [filterKey]);
  useEffect(() => {
    const root = listRef.current;
    if (!active || !root || !feed.data || sheetOpen) return;
    const timers = new Map<string, number>();
    const queue: string[] = [];
    let fading = false;
    let fadeTimer = 0;
    const process = () => {
      const id = queue.shift();
      if (!id) { fading = false; return; }
      fading = true;
      setFading(previous => new Set(previous).add(id));
      fadeTimer = window.setTimeout(() => {
        setSeen(previous => new Set(previous).add(id));
        process();
      }, reduced ? 0 : readMotionTime(root, '--nd-semantic-motion-linger', 600));
    };
    const observer = new IntersectionObserver(entries => entries.forEach(entry => {
      const id = (entry.target as HTMLElement).dataset.feedNew;
      if (!id) return;
      if (entry.isIntersecting && entry.intersectionRatio >= .6 && !timers.has(id)) {
        timers.set(id, window.setTimeout(() => { timers.delete(id); queue.push(id); if (!fading) process(); }, reduced ? 0 : 1500));
      } else if (!entry.isIntersecting || entry.intersectionRatio < .6) { window.clearTimeout(timers.get(id)); timers.delete(id); }
    }), { root, threshold: [0, .6, 1] });
    root.querySelectorAll<HTMLElement>('[data-feed-new]').forEach(node => observer.observe(node));
    return () => { observer.disconnect(); timers.forEach(timer => window.clearTimeout(timer)); window.clearTimeout(fadeTimer); };
  }, [active, feed.data, upcoming.data, filterKey, sheetOpen, reduced, holding, expandedDays]);

  const [fromAgenda, setFromAgenda] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState('');
  const cancelWake = async (wake: Wake) => {
    if (cancelling || !wake.canCancel || wake.status !== 'pending') return;
    setCancelling(true);
    setCancelError('');
    try {
      await api('/v1/roles/' + encodeURIComponent(wake.roleId) + '/autonomy/wakes/' + encodeURIComponent(wake.wakeId), { method: 'DELETE' });
      setSheetOpen(false);
      setRefreshNotice({ message: '已取消安排', tone: 'success' });
    } catch (reason) {
      setCancelError(feedErrorText(reason, '安排可能已开始执行，无法取消。'));
    } finally {
      setCancelling(false);
      upcoming.reload();
      feed.reload();
    }
  };
  const open = (event: FeedEvent, trigger: HTMLElement, agenda = false, reply = false) => {
    setFocusReply(reply);
    setFromAgenda(agenda);
    setCancelError('');
    trigger.focus({ preventScroll: true });
    if (replyEvent.current !== event.id) {
      replyEvent.current = event.id;
      setReplyDraft(replies.get(event.id)?.text ?? '');
      setReplyError('');
      setReplyBusy(false);
    }
    setSelected(event);
    setSource(trigger);
    setSheetOpen(true);
  };
  const portraits = feed.data?.portraits ?? {};
  const roleFor = (id: string) => roles.find(role => role.roleId === id);
  const exchangeNames = (exchange: Exchange) => [
    roleFor(exchange.initiatorRoleId)?.displayName || exchange.initiatorName,
    roleFor(exchange.targetRoleId)?.displayName || exchange.targetName,
  ];
  const stateFor = (id: string) => roleActivities.find(role => role.roleId === id);
  const wakesByRole = useMemo(() => new Map(upcoming.data?.wakes.map(wake => [JSON.stringify([wake.roleId, wake.wakeId]), wake])), [upcoming.data]);
  const wakeFor = (role: string, id?: string | null) => wakesByRole.get(JSON.stringify([role, id]));
  const showStatus = (event: FeedEvent): Status | null => {
    if (event.exchange?.status === 'failed') return { status: 'error', label: '往来中断' };
    if (event.exchange?.status === 'cancelled') return { status: 'off', label: '已取消' };
    if (event.exchange?.status === 'active') return { status: 'off', label: '进行中' };
    if (event.activity?.status === 'completed' && event.activity.actions?.some(item => item.status === 'failed')) return { status: 'error', label: '部分行动失败' };
    if (event.activity?.status === 'completed' && event.activity.actions?.some(item => item.status === 'unknown')) return { status: 'off', label: '部分结果未知' };
    if (event.activity) return activityStatus(event.activity, taskFor(event.roleId, event.activity.taskId), stateFor(event.roleId));
    if (event.dialogueAction) return dialogueActionStatus(event.dialogueAction);
    if (event.roleActivity) return { status: 'off', label: '已停止' };
    if (event.wake?.kind === 'budget_resume' && event.wake.status === 'pending') return { status: 'off', label: '额度用尽' };
    if (event.wake) return wakeStatus(event.wake, stateFor(event.roleId));
    return null;
  };
  const chatTarget = (event: FeedEvent): ChatTarget | null => {
    if (event.dialogueAction) {
      if (!event.dialogueAction.windowId) return null;
      return {
        roleId: event.roleId,
        windowId: event.dialogueAction.windowId,
        ...(event.dialogueAction.replyMessageId ? { messageId: event.dialogueAction.replyMessageId } : {}),
        eventId: event.id,
      };
    }
    const role = roleFor(event.roleId);
    if (!event.activity) return null;
    // 待回复动态直达角色提问所在的直接会话消息，而不是自主活动窗口。
    const awaiting = awaitingFor(event);
    if (awaiting) return { roleId: event.roleId, windowId: awaiting.windowId, messageId: awaiting.messageId, eventId: event.id };
    const message = event.activity.sharedMessage;
    if (!message || message.windowId !== role?.defaultWindowId) return null;
    return { roleId: event.roleId, windowId: message.windowId, messageId: message.messageId, eventId: event.id };
  };
  const goChat = (event: FeedEvent, fromSheet = false) => {
    const target = chatTarget(event);
    if (!target) {
      setAnnouncement('无法打开对话，窗口信息不可用');
      return;
    }
    returnToEvent.current = event.id;
    if (fromSheet) {
      pendingChat.current = target;
      setSheetOpen(false);
    } else onOpenChat(target);
  };
  // 原位回复与对话页共用消息提交路径；成功后刷新动态，失败保留草稿和同一提交标识。
  const submitReply = async () => {
    const event = selected;
    const awaiting = event ? awaitingFor(event) : null;
    const content = replyDraft.trim();
    if (!event || !awaiting || !content || replyBusy) return;
    const previous = replies.get(event.id)?.submission;
    const submissionId = previous?.content === content ? previous.id : makeUuid();
    replies.set(event.id, { roleId: event.roleId, text: replyDraft, submission: { content, id: submissionId } });
    setReplyBusy(true);
    setReplyError('');
    try {
      await api(`/v1/roles/${encodeURIComponent(event.roleId)}/windows/${encodeURIComponent(awaiting.windowId)}/messages`, {
        method: 'POST',
        body: {
          content, submissionId, source: 'nowadays',
          replyToMessageId: awaiting.messageId,
        },
      });
      replies.delete(event.id);
      setReplyDraft('');
      setSheetOpen(false);
      setAnnouncement('回复已发送，等待已结束');
      feed.reload();
    } catch (error) {
      const ended = error instanceof ApiError && ['TASK_REPLY_NOT_PENDING', 'TASK_REPLY_ALREADY_SETTLED', 'TASK_REPLY_TASK_NOT_WAITING'].includes(error.code ?? '');
      setReplyError(ended ? '这条提问已结束等待，请刷新动态。' : feedErrorText(error, '暂时无法发送回复，请重试。'));
    } finally {
      setReplyBusy(false);
    }
  };
  const emptyUpcoming = upcoming.data && pending.length === 0 && !roleError && !upcoming.error;
  const nextWake = pending[0];
  const preview = nextWake ? Array.from(wakeText(nextWake).replace(/\s+/g, ' ').trim()) : [];
  const nextSummary = preview.length > 14 ? preview.slice(0, 14).join('') + '…' : preview.join('');
  const nextContent = <>
    {(roleError || upcoming.error) && <div className="feed-error" role={roleError || upcoming.initialFailure ? 'alert' : undefined}>
      {roleError ? '暂时无法读取角色，请重试。' : upcoming.error}
      <Button size="sm" busy={roleError ? retryingRoles : refreshRequest?.upcoming !== undefined}
        aria-disabled={!roleError && refreshRequest !== null && refreshRequest.upcoming === undefined ? true : undefined}
        onClick={roleError ? onRetryRoles : () => refresh('upcoming')}>重试</Button>
    </div>}
    {canRead && upcoming.loading && !upcoming.data
      ? <PaperSkeleton label="正在读取安排…"/>
      : upcoming.data && <Upcoming wakes={pending} roles={roles} states={roleActivities} portraits={portraits} onOpen={(item, trigger) => open(item, trigger, true)}/>}
  </>;

  const detailRows: Array<[string, ReactNode]> = [];
  const selectedAwaiting = selected ? awaitingFor(selected) : null;
  if (selected) {
    const status = showStatus(selected);
    const renderActionList = (actions: readonly FeedActionItem[]) => (
      <ul className="feed-action-list">
        {actions.map((item, idx) => <li key={`${item.occurredAt}-${idx}`}>{item.label}</li>)}
      </ul>
    );
    if (selected.exchange) {
      const exchange = selected.exchange;
      detailRows.push(['话题', exchange.topic], ['状态', {active: '进行中', completed: '已结束', failed: '未完成', cancelled: '已取消'}[exchange.status]]);
      const historicalNames = [exchange.initiatorName, exchange.targetName];
      if (exchangeNames(exchange).some((name, index) => name !== historicalNames[index])) {
        detailRows.push(['会话时姓名', historicalNames.join(' 与 ')]);
      }
      if (exchange.reason) detailRows.push(['原因', errorDescriptions.get(exchange.reason) || '这次往来已中止。']);
    } else if (selected.activity) {
      const activity = selected.activity;
      const wake = wakeFor(selected.roleId, activity.wakeId);
      const actions = activity.actions ?? [];
      detailRows.push(
        ['状态', status && <StatusView value={status} visible/>],
        ['开始', dateTime(activity.startedAt)], ['结束', dateTime(activity.finishedAt)],
      );
      if (activity.finishedAt) detailRows.push(['用时', duration(activity.startedAt, activity.finishedAt)]);
      if (activity.sharedMessage?.channel === 'phone') detailRows.push(['短信', '收到新短信']);
      else if (selected.type === 'share') detailRows.push(['分享原文', activity.sharedMessage?.content ?? '不可用']);
      if (activity.sharedMessage?.channel !== 'phone' && actions.length > 0) detailRows.push(['本次行动', renderActionList(actions)]);
      if (wake && activity.sharedMessage?.channel !== 'phone') {
        detailRows.push(['安排于', dateTime(wake.createdAt)]);
        detailRows.push(isFirstActivation(wake)
          ? ['来自', `首次活动 · ${dateTime(wake.scheduledAt)}`]
          : [wake.kind === 'budget_resume' ? '来自' : '来自安排', `${dateTime(wake.scheduledAt)} · ${wakeText(wake)}`]);
      } else if (activity.sharedMessage?.channel !== 'phone') {
        const originText = activityOriginLabel(activity.origin);
        if (originText) detailRows.push(['来自', originText]);
      }
    } else if (selected.dialogueAction) {
      const dialogue = selected.dialogueAction;
      detailRows.push(
        ['状态', status && <StatusView value={status} visible/>],
        ['开始', dateTime(dialogue.startedAt)],
        ['结束', dateTime(dialogue.finishedAt)],
      );
      if (dialogue.finishedAt) detailRows.push(['用时', duration(dialogue.startedAt, dialogue.finishedAt)]);
      if (dialogue.actions.length > 0) detailRows.push(['本次行动', renderActionList(dialogue.actions)]);
      detailRows.push(['来自', '直接对话']);
    } else if (selected.wake) {
      const wake = selected.wake;
      detailRows.push(
        isFirstActivation(wake) ? ['类型', '首次活动'] : ['安排', wakeText(wake)], ['预定时间', dateTime(wake.scheduledAt)],
        ['安排于', dateTime(wake.createdAt)], ['状态', status && <StatusView value={status} visible/>],
      );
    } else if (selected.roleActivity) {
      detailRows.push(
        ['请求停止', dateTime(selected.roleActivity.requestedAt)],
        ['确认停止', dateTime(selected.roleActivity.confirmedAt)], ['已排的安排', '保留，恢复后继续'],
      );
    }
  }

  return <UiThemeScope theme="xiacheng" motion={reduced ? 'reduced' : 'full'} className="feed-scope">
    {active && <ConfigThemeTransition/>}
    <div className="feed-book">
      <div className="feed-surface" aria-hidden="true"/>
      <section className="feed-leaf" aria-labelledby="feed-title">
        <div className="feed-body">
          <header className="feed-heading" data-view={view}>
            {freshCount > 0 && <Button size="sm" className="feed-fresh" onClick={() => {
              setReading(null);
              listRef.current?.scrollTo({ top: 0, behavior: 'instant' });
              listRef.current?.focus({ preventScroll: true });
            }}>有 {freshCount} 条新动态</Button>}
            <div className="feed-heading-row">
              <h1 id="feed-title" tabIndex={-1}>动态</h1>
              <div className="feed-segment" role="group" aria-label="时间范围">
                {ranges.map(([value, label]) => <ControlButton key={value} aria-pressed={range === value} onClick={() => setRange(value)}>{label}</ControlButton>)}
              </div>
              <IconButton className="feed-refresh" icon="refresh" label="刷新动态" disabled={!canRead} busy={refreshRequest !== null} onClick={() => refresh()}/>
            </div>
            <div className="feed-filters">
              <Field label="角色" className="feed-roles">
                <Select aria-label="角色筛选" value={roleId} onChange={event => setRoleId(event.target.value)}>
                  <option value="all">全部角色</option>
                  {roles.map(role => {
                    const stopped = roleActivities.some(item => item.roleId === role.roleId && item.state === 'stopped');
                    return <option key={role.roleId} value={role.roleId}>{role.displayName}{stopped ? ' · 已停止' : ''}</option>;
                  })}
                </Select>
              </Field>
              <div className="feed-segment feed-view" role="group" aria-label="动态视图">
                <ControlButton aria-pressed={view === 'daily'} onClick={() => changeView('daily')}>日常</ControlButton>
                <ControlButton aria-pressed={view === 'records'} onClick={() => changeView('records')}>全部记录</ControlButton>
              </div>
              {view === 'records' && <div className="feed-segment" role="group" aria-label="类型筛选">
                {types.map(([value, label]) => <ControlButton key={value} aria-pressed={type === value} onClick={() => setType(value)}>{label}</ControlButton>)}
              </div>}
            </div>
          </header>
          {!emptyUpcoming && <aside className="feed-agenda" aria-label="接下来的安排">
            <div className="feed-bookmark">
              <Disclosure title="接下来" open={scheduleOpen} onOpenChange={setScheduleOpen}
                description={roleError || upcoming.error ? '读取失败' : upcoming.data
                  ? [!scheduleOpen && nextWake && scheduleTime(nextWake.scheduledAt, new Date(now)), !scheduleOpen && nextSummary, `${pending.length} 项安排`].filter(Boolean).join(' · ')
                  : undefined}>
                {nextContent}
              </Disclosure>
            </div>
          </aside>}
        <div className="feed-scroll" ref={listRef} tabIndex={-1} data-daily={daily || undefined}
          onScroll={event => {
            if (event.currentTarget.scrollTop > 24 && !holding) {
              setReading({ key: filterKey, ids: new Set(candidates.map(item => item.id)) });
            } else if (!event.currentTarget.scrollTop && holding && !freshCount) setReading(null);
          }}
          aria-busy={rolesLoading || (!roleError && feed.loading && !currentData) || undefined} onKeyDown={moveTimelineFocus}>
          <div className="feed-filter-results">
          {(roleError || feed.error) && <div className="feed-error" role={roleError || feed.initialFailure ? 'alert' : undefined}>
            {roleError ? '暂时无法读取角色，请重试。' : feed.error}
            <Button size="sm" busy={roleError ? retryingRoles : refreshRequest?.feed !== undefined}
              aria-disabled={!roleError && refreshRequest !== null && refreshRequest.feed === undefined ? true : undefined}
              onClick={roleError ? onRetryRoles : () => refresh('feed')}>重试</Button>
          </div>}
          {active && !currentData && (rolesLoading || (canRead && feed.loading)) && <PaperSkeleton label="正在读取动态…"/>}
          {!rolesLoading && currentData && !candidates.length && <div className="feed-empty">
            <p>{daily && scoped.length ? '待执行的安排已列在「接下来」。' : events.length ? '没有符合条件的动态。' : '角色有新活动时会显示在这里。'}</p>
            {daily && scoped.length ? <Button size="sm" onClick={() => changeView('records')}>查看全部记录</Button> : events.length > 0 && <Button size="sm" onClick={() => {
              setRoleId('all'); setType('all'); setRange('all'); setAnnouncement('已清除筛选');
              requestAnimationFrame(() => document.getElementById('feed-title')?.focus({ preventScroll: true }));
            }}>清除筛选</Button>}
          </div>}
          {groups.map(group => <section key={group.day} className="feed-day">
            <h2><b>{group.day === 'waiting' ? '待回复' : dateLabel(group.at)}</b>{group.day === dateKey(new Date(now)) && <em>今天</em>}</h2>
            {(collapsedCounts.get(group.day) ?? 0) >= (daily ? 1 : 2) && <Button variant="ghost" size="sm"
              icon={expandedDays.has(group.day) ? 'chev-up' : 'chev-down'} aria-expanded={expandedDays.has(group.day)}
              onClick={() => setExpandedDays(previous => {
                const next = new Set(previous);
                if (!next.delete(group.day)) next.add(group.day);
                return next;
              })}>{daily ? '系统记录 · ' + collapsedCounts.get(group.day) + ' 条' : collapsedCounts.get(group.day) + ' 位角色已停止'}</Button>}
            <ol className="feed-events">{group.events.filter(event => !collapsible(event) ||
              (collapsedCounts.get(group.day) ?? 0) < (daily ? 1 : 2) || expandedDays.has(group.day)).map((event, index, visible) => {
            const role = roleFor(event.roleId);
            const status = showStatus(event);
            const activity = event.activity;
            const count = activity?.sharedMessage?.channel === 'phone' ? 0 : (activity?.actions ?? event.dialogueAction?.actions)?.length ?? 0;
            const detailLabel = !daily ? '详情' : event.exchange ? '查看对话' : count ? '查看 ' + count + ' 项行动' : '详情';
            const names = event.exchange ? exchangeNames(event.exchange) : null;
            const isNew = since.current !== null && Date.parse(event.at) > since.current && !seen.has(event.id);
            const time = timeLabel(event.at);
            const repeat = index > 0 && time === timeLabel(visible[index - 1].at);
            return <li className="feed-event" key={event.id}>
              {!daily && <time dateTime={event.at} data-repeat={repeat || undefined}>{time}</time>}
              <RoleFace name={role?.displayName || '角色'} image={role ? portraits[event.roleId] : undefined}/>
              <div className={`feed-slip${event.exchange ? ' feed-exchange' : ''}${event.type === 'share' ? ' feed-letter' : ''}${event.type === 'system' ? ' feed-system' : ''}`}
                data-feed-event={event.id} data-feed-new={isNew ? event.id : undefined} onClick={click => {
                  if ((click.target as Element).closest('button')) return;
                  const button = click.currentTarget.querySelector<HTMLButtonElement>('.feed-detail');
                  if (button) open(event, button);
                }}>
                <div className="feed-slip-main">
                  <div className="feed-event-title">
                    {event.exchange && names ? <>
                      <strong>{names[0]}</strong><span>与</span><strong>{names[1]}</strong>
                      <span className="feed-turn-count">{event.exchange.turnCount} 轮</span>
                    </> : <><strong>{role?.displayName || '角色'}</strong>{(!daily || !activity) && <span>· {eventLabel(event)}</span>}</>}
                    {daily && status && !status.bare && <StatusView value={status}/>}
                    {daily && <time dateTime={event.at}>{group.day === 'waiting' ? scheduleTime(event.at, new Date(now)) : time}</time>}
                    {isNew && <span className="feed-new" data-fading={fading.has(event.id) || undefined}>新</span>}
                  </div>
                  <EventContent daily={daily} event={event} activityWake={wakeFor(event.roleId, activity?.wakeId)}/>
                </div>
                <div className="feed-event-end">
                  {!daily && status && (event.type !== 'share' || status.status === 'dirty') && <StatusView value={status}/>}
                  <Button className="feed-detail" variant="ghost" size="sm" aria-label={event.exchange ? `查看「${event.exchange.topic}」的完整聊天记录` : `${role?.displayName || '角色'}的${eventLabel(event)}详情`}
                    onClick={click => open(event, click.currentTarget)}>{detailLabel}</Button>
                </div>
                {activity && (event.type === 'share' || status?.label === '等你回复') && <div className="feed-letter-actions">
                  {awaitingFor(event) && <Button size="sm" onClick={click => open(event, click.currentTarget, false, true)}>直接回复</Button>}
                  <Button size="sm" variant={awaitingFor(event) ? 'ghost' : 'default'} icon="messages" data-feed-chat={event.id} disabled={event.type === 'share' && !chatTarget(event)} onClick={() => goChat(event)}>{activity.sharedMessage?.channel === 'phone' ? '查看短信' : '打开对话'}</Button>
                  {event.type === 'share' && <span className="feed-stamp" aria-hidden="true"><Icon name="messages" size={14}/></span>}
                </div>}
                {locatedEvent === event.id && <span className="feed-return-ink" aria-hidden="true"/>}
              </div>
            </li>;
          })}</ol>
          </section>)}</div>
        </div></div>
      </section>
    </div>
    <Modal open={sheetOpen} title={selected ? `${eventLabel(selected)} · ${selected.exchange ? exchangeNames(selected.exchange).join(' 与 ') : roleFor(selected.roleId)?.displayName || '角色'}` : '详情'}
      description={selected ? dateTime(selected.at) : undefined} source={source} className="feed-dialog"
      backdropClassName="feed-dialog-backdrop" closeDisabled={replyBusy || cancelling} onClose={() => setSheetOpen(false)} onExited={() => {
        if (!pendingChat.current) {
          if (active) requestAnimationFrame(() => requestAnimationFrame(() => {
            if (document.activeElement === document.body) document.getElementById('feed-title')?.focus({ preventScroll: true });
          }));
          return;
        }
        const target = pendingChat.current;
        pendingChat.current = null;
        onOpenChat(target);
      }}>
      <dl className="feed-detail-grid">
        {detailRows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl>
      {sheetOpen && fromAgenda && cancelError && <p className="feed-reply-error" role="alert">{cancelError}</p>}
      {sheetOpen && fromAgenda && selected?.wake?.status === 'pending' && selected.wake.canCancel &&
        <div className="feed-dialog-actions">
          <Button size="sm" busy={cancelling} onClick={() => void cancelWake(selected.wake!)}>取消安排</Button>
        </div>}
      {sheetOpen && selected?.exchange && <ExchangeTranscript key={selected.exchange.sessionId} exchange={selected.exchange}/>}
      {sheetOpen && selected?.activity && selectedAwaiting && <div className="feed-reply">
        <label className="feed-reply-label" htmlFor="feed-reply-draft">回复</label>
        <Textarea id="feed-reply-draft" rows={3} value={replyDraft} disabled={replyBusy}
          data-autofocus={focusReply || undefined} placeholder="输入回复" onChange={event => {
            const text = event.target.value;
            setReplyDraft(text);
            if (text) replies.set(selected.id, { ...replies.get(selected.id), roleId: selected.roleId, text });
            else replies.delete(selected.id);
          }}/>
        <p className="feed-reply-hint">发送到原对话并结束等待。</p>
        {replyError && <p className="feed-reply-error" role="alert">{replyError}</p>}
        <div className="feed-reply-actions">
          <Button variant="primary" size="sm" busy={replyBusy} disabled={!replyDraft.trim()} onClick={() => void submitReply()}>发送回复</Button>
        </div>
      </div>}
      {((selected?.activity && (selected.type === 'share' || selectedAwaiting)) || selected?.dialogueAction) && <div className="feed-dialog-actions">
        <Button variant={selectedAwaiting ? "ghost" : "primary"} size="sm" disabled={replyBusy || !chatTarget(selected)} onClick={() => goChat(selected, true)}>{selected.activity?.sharedMessage?.channel === 'phone' ? '查看短信' : '打开对话'}</Button>
      </div>}
    </Modal>
    <ConfigNotice message={refreshNotice?.message ?? ''} tone={refreshNotice?.tone} onDismiss={() => setRefreshNotice(null)}/>
    <div className="ui-live" role="status" aria-atomic="true">{refreshNotice?.message}</div>
    <div className="ui-live" aria-live="polite" aria-atomic="true">{announcement}</div>
  </UiThemeScope>;
}
