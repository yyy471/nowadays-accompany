import { Activity } from 'react';
import { errorText } from './lib/error-text';
import { displayOutfit, roleFaceImage } from './components/role-face-image';
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { api } from './api';
import type { Outfit, RoleListItem, RoleStateResponse } from './types';
import { appearanceAssetUrl } from './types';
import { ControlButton, LoadingNote, UiThemeProvider, UiThemeScope, readMotionPx, readMotionTime, readMotionValue, useMotionPolicy } from './ui';
import { StudioBrand } from './components/shell/StudioBrand';
import { useThemePreset } from './ui/presets';
import { ThemeSwitcher } from './components/shell/ThemeSwitcher';
import { EngineeringCapsule } from './components/shell/EngineeringCapsule';
import { BackendConnection } from './components/shell/BackendConnection';
import { createDialogueNavigation, type ConversationMode } from './conversation/dialogue-navigation';
import { PageDock } from './components/shell/PageDock';
import { ExtensionsPage, ExtensionOverlays } from './extensions/ExtensionViews';
import type { DeskPosition } from './extensions/desk';
import { useExtensions } from './extensions/use-extensions';
import { ShareSlip, useShareNotices } from './components/shell/ShareSlip';
import { HomePage } from './pages/Home';
import type { ConfigNavigationGuard, WorkspaceRequest } from './pages/Settings';
import type { FeedReplyDraft } from './pages/Feed';
import type { ConversationReturn } from './pages/Conversation';
import dialogueDay from './assets/themes/study/dialogue-day.webp';
import dialogueNight from './assets/themes/study/dialogue-night.webp';
import { createRoomDrafts } from './conversation/room-drafts';
import { RoleEntry } from './pages/RoleEntry';
import { needsEntryPick } from './entry/role-entry';
import { createStateVersionGate } from './state-version';
import { RoleActivityProvider, useRoleActivity } from './activity/role-activity';
import { useFeedEvents, type FeedChanges } from './activity/use-feed-events';
import { appliesToCurrentRole, isStateRefreshTopic, stateRefreshInterval } from './live-refresh';

import { WindowIntent } from './components/shell/WindowIntent';

// 首屏只加载选角和桌面。分区各自等待本地模块，保留外壳、导航和已打开的配置草稿。
const SettingsWorkspace = lazy(() => import('./pages/Settings').then(m => ({ default: m.SettingsWorkspace })));
const ConversationPage = lazy(() => import('./pages/Conversation').then(m => ({ default: m.ConversationPage })));
const Relations = lazy(() => import('./pages/Relations').then(m => ({ default: m.Relations })));
const FeedPage = lazy(() => import('./pages/Feed').then(m => ({ default: m.FeedPage })));
const Stories = lazy(() => import('./stories/Stories'));

export function App({ skipEntry }: { skipEntry: boolean }) {
  // 活动快照提升到工作区与选角页之前，首屏、关系页、首页与动态共享同一份读取。
  return <RoleActivityProvider><WindowIntent/><DeskWorkspace skipEntry={skipEntry}/></RoleActivityProvider>;
}

function DeskWorkspace({ skipEntry }: { skipEntry: boolean }) {
  const { preset } = useThemePreset();
  const [storyMode, showStories] = useState(false);
  const motion = useMotionPolicy();
  // 角色活动快照统一由 Provider 维护；首屏与关系页只消费，不各自读取。
  const { activities: roleActivities, refresh: refreshRoleActivities, forget: forgetRoleActivity } = useRoleActivity();
  useEffect(() => { void refreshRoleActivities(); }, [refreshRoleActivities]);
  const entryActivities = useMemo(() => {
    const record: Record<string, 'active' | 'stopping' | 'stopped'> = {};
    for (const item of roleActivities) record[item.roleId] = item.state;
    return record;
  }, [roleActivities]);
  const pageBody = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState('home');
  const [rooms, setRooms] = useState(false);
  const [dialogue] = useState(() => createDialogueNavigation());
  const [dialogueMenu, setDialogueMenu] = useState(false);
  const [peekDock, setPeekDock] = useState(false);
  const captureDirect = useRef<(() => void) | null>(null);
  const conversationReturn = useRef<ConversationReturn | null>(null);
  // 从同一群聊分别找多位成员说话时，手机草稿、附件及阅读位置仍属于各自的原窗口。
  const memberReturns = useRef(new Map<string, ConversationReturn>());
  const discardConversationReturn = () => {
    conversationReturn.current?.discard?.();
    conversationReturn.current = null;
    for (const saved of memberReturns.current.values()) saved.discard?.();
    memberReturns.current.clear();
  };
  const [conversationTarget, setConversationTarget] = useState<{ roleId: string; windowId: string; messageId?: string } | null>(null);
  const deskPosition = useRef<DeskPosition>({ view: 'desk' });
  const rememberDesk = useCallback((position: DeskPosition) => { deskPosition.current = position; }, []);
  // 页面切换会卸载对话，文字只在这次应用会话内按角色和窗口暂存。
  const messageDrafts = useRef(new Map<string, string>());
  const [roomDrafts] = useState(createRoomDrafts);
  // 打开选角或故事会卸载动态页。按原事件保留未发文字与重试编号，角色删除时同步清理。
  const [feedReplies] = useState(() => new Map<string, FeedReplyDraft>());
  const openingDrafts = useRef(new Map<string, { text: string; stageId: string }>());
  const visitedMain = useRef(new Set<string>());
  const markMainVisited = useCallback((roleId: string) => { visitedMain.current.add(roleId); }, []);
  const [deskBookmark, setDeskBookmark] = useState<DeskPosition>();
  const [returnPosition, setReturnPosition] = useState<DeskPosition>();
  const [conversationFromFeed, setConversationFromFeed] = useState(false);
  const [visibleWindow, setVisibleWindow] = useState<string | null>(null);
  const [feedVisited, setFeedVisited] = useState(false);
  const handleConversationTarget = useCallback(() => setConversationTarget(null), []);
  useEffect(() => { if (page === 'feed') setFeedVisited(true); }, [page]);
  useEffect(() => {
    if (page !== 'conversation') {
      setConversationTarget(null);
      setRooms(false);
      if (page !== 'settings' && page !== 'role-config') {
        discardConversationReturn();
        setConversationFromFeed(false);
      }
    }
  }, [page]);
  const [configFooterLeft, setConfigFooterLeft] = useState<HTMLDivElement | null>(null);
  const [configFooterRight, setConfigFooterRight] = useState<HTMLDivElement | null>(null);
  const configGuard = useRef<ConfigNavigationGuard | null>(null);
  const pageSwap = useRef({ generation: 0, skipEnter: false, animations: [] as Animation[] });
  const entrySwap = useRef({ generation: 0, animations: [] as Animation[], entering: false as false | 'primary' | 'switch' });
  const feedTransition = useRef<{ transition: ViewTransition; release: () => void } | null>(null);
  const feedNavigationId = useRef(0);
  const feedOrigin = useRef<{ eventId: string; roleId: string; messageId?: string } | null>(null);
  const cancelFeedNavigation = () => {
    feedNavigationId.current += 1;
    const active = feedTransition.current;
    feedTransition.current = null;
    active?.release();
    active?.transition.skipTransition();
    delete document.documentElement.dataset.feedTransition;
  };
  const cancelPageSwap = () => {
    const state = pageSwap.current;
    state.generation += 1;
    state.animations.forEach(animation => animation.cancel());
    state.animations = [];
  };
  const cancelEntrySwap = () => {
    const state = entrySwap.current;
    state.generation += 1;
    state.animations.forEach(animation => animation.cancel());
    state.animations = [];
  };
  const applyPage = (next: string, after?: () => void, feedRequest?: number) => {
    if (feedRequest === undefined) cancelFeedNavigation();
    else if (feedRequest !== feedNavigationId.current) return;
    cancelEntrySwap();
    cancelPageSwap();
    if (next === page) return;
    const apply = () => {
      if (next !== 'extensions' && next !== 'settings') showStories(false);
      if (next === 'extensions' && !storyMode) deskPosition.current = { view: 'catalog' };
      // 临时离开去补配置时，保留原来的消息与来源页。
      if (!['settings', 'role-config', 'conversation'].includes(next)) setDeskBookmark(undefined);
      setReturnPosition(undefined);
      after?.();
      setPage(next);
    };
    const configPages = ['role-config', 'settings'];
    const withinConfig = configPages.includes(page) && configPages.includes(next);
    const state = pageSwap.current;
    const generation = state.generation;
    // 动态纸条跳入指定消息时，原有共享元素转场自行提交页面。
    if (motion.reduced || document.hidden || document.documentElement.hasAttribute('data-feed-transition')) { apply(); return; }
    state.skipEnter = false;
    const targets = () => {
      if (!withinConfig) return pageBody.current ? [pageBody.current] : [];
      return [...document.querySelectorAll<HTMLElement>(
        '.studio-shell :is(.config-stage,.config-tabs,.config-leaf,#config-footer-left,#config-footer-right)',
      )].filter(element => element.offsetParent !== null);
    };
    // 对话启动要读取窗口和立绘。立即挂载，避免等待上一页退出和整页文字的二次绘制。
    if (next === 'conversation') {
      apply();
      return;
    }
    const previous = targets();
    state.animations = previous.map(element => element.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: readMotionTime(element, '--nd-semantic-motion-micro-exit', 90),
      easing: readMotionValue(element, '--nd-semantic-motion-ease-in', 'ease-in'), fill: 'forwards',
    }));
    void Promise.allSettled(state.animations.map(animation => animation.finished)).then(() => {
      if (generation !== state.generation) return;
      flushSync(apply);
      state.animations.forEach(animation => animation.cancel());
      if (state.skipEnter || document.hidden) return;
      state.animations = targets().map(element => {
        const duration = withinConfig ? readMotionTime(element, '--nd-semantic-motion-component', 220)
          : readMotionTime(element, '--nd-semantic-motion-page', 360);
        const frames = withinConfig
          ? [{ opacity: 0, transform: `translateY(${readMotionPx(element, '--nd-semantic-motion-detail-page-offset', 4)}px)` }, { opacity: 1, transform: 'none' }]
          : [{ opacity: 0 }, { opacity: 1 }];
        return element.animate(frames, {
          duration, easing: readMotionValue(element, '--nd-semantic-motion-ease-out', 'ease-out'),
        });
      });
    });
  };
  const navigate = (next: string, after?: () => void) => {
    if (next === page) { applyPage(next); return; }
    const proceed = () => applyPage(next, after);
    if ((page === 'role-config' || page === 'settings') && configGuard.current) configGuard.current(next, proceed);
    else proceed();
  };
  const navigateFeedChat = (next: 'feed' | 'conversation', target?: { roleId: string; windowId: string; messageId?: string; eventId: string }) => {
    cancelFeedNavigation();
    const request = feedNavigationId.current;
    if (target) feedOrigin.current = { eventId: target.eventId, roleId: target.roleId, messageId: target.messageId };
    const origin = feedOrigin.current;
    const feedCard = () => [...document.querySelectorAll<HTMLElement>('[data-feed-chat]')]
      .find(element => element.dataset.feedChat === origin?.eventId)?.closest<HTMLElement>('.feed-slip') ?? null;
    const old = next === 'conversation' ? feedCard() : [...document.querySelectorAll<HTMLElement>('.dialogue-message[data-message-id]')]
      .find(element => {
        const host = element.closest('.dialogue-messages')?.getBoundingClientRect();
        const rect = element.getBoundingClientRect();
        return origin?.roleId === currentId && element.dataset.messageId === origin.messageId && !!host && rect.bottom > host.top && rect.top < host.bottom;
      })?.querySelector<HTMLElement>('.dialogue-bubble') ?? null;
    const preview = next === 'conversation' ? old?.querySelector('.feed-letter-text')?.textContent : null;
    const apply = () => applyPage(next, target ? () => { discardConversationReturn(); setCurrentId(target.roleId); setConversationTarget(target); setConversationFromFeed(true); } : undefined, request);
    const root = document.documentElement;
    if (motion.reduced || document.hidden || root.hasAttribute('data-theme-transition') || root.hasAttribute('data-switching') || !document.startViewTransition) { apply(); return; }
    const scopeElement = old ?? pageBody.current;
    if (!scopeElement) { apply(); return; }
    root.dataset.feedTransition = '';
    root.style.setProperty('--feed-transition-duration', `${readMotionTime(scopeElement, next === 'feed' ? '--nd-semantic-motion-page-exit' : '--nd-semantic-motion-page', next === 'feed' ? 260 : 360)}ms`);
    root.style.setProperty('--feed-transition-ease', readMotionValue(scopeElement, next === 'feed' ? '--nd-semantic-motion-ease-in' : '--nd-semantic-motion-ease-out', 'ease'));
    if (old && origin?.messageId) old.style.viewTransitionName = 'feed-share';
    let incoming: HTMLElement | null = null;
    let proxyHost: HTMLElement | null = null;
    const update = () => {
      if (request !== feedNavigationId.current) return;
      if (old) old.style.viewTransitionName = '';
      flushSync(apply);
      if (!old || !origin?.messageId) return;
      if (next === 'feed') incoming = feedCard();
      else if (preview) {
        const pane = document.querySelector<HTMLElement>('.dialogue-pane');
        proxyHost = pane ?? document.querySelector<HTMLElement>('.dialogue-host');
        if (proxyHost) {
          incoming = document.createElement('div');
          incoming.className = `dialogue-bubble feed-transition-proxy${pane ? '' : ' feed-transition-proxy-fallback'}`;
          incoming.setAttribute('aria-hidden', 'true');
          incoming.textContent = preview;
          if (!pane) proxyHost.classList.add('feed-transition-host');
          proxyHost.append(incoming);
        }
      }
      if (incoming) incoming.style.viewTransitionName = 'feed-share';
    };
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (old) old.style.viewTransitionName = '';
      if (incoming?.classList.contains('feed-transition-proxy')) incoming.remove();
      else if (incoming) incoming.style.viewTransitionName = '';
      proxyHost?.classList.remove('feed-transition-host');
    };
    try {
      const transition = document.startViewTransition(update);
      feedTransition.current = { transition, release };
      void transition.ready.then(release, () => {});
      void transition.finished.catch(() => {}).finally(() => {
        release();
        if (feedTransition.current?.transition === transition) {
          feedTransition.current = null;
          delete root.dataset.feedTransition;
        }
      });
    } catch {
      release();
      delete root.dataset.feedTransition;
      apply();
    }
  };
  useEffect(() => {
    if (motion.reduced) {
      pageSwap.current.skipEnter = true;
      pageSwap.current.animations.forEach(animation => animation.cancel());
      entrySwap.current.entering = false;
      cancelEntrySwap();
      feedTransition.current?.transition.skipTransition();
    }
  }, [motion.reduced]);
  useEffect(() => {
    const finishHidden = () => {
      if (!document.hidden) return;
      pageSwap.current.skipEnter = true;
      pageSwap.current.animations.forEach(animation => animation.cancel());
      entrySwap.current.entering = false;
      cancelEntrySwap();
      feedTransition.current?.transition.skipTransition();
    };
    document.addEventListener('visibilitychange', finishHidden);
    return () => {
      document.removeEventListener('visibilitychange', finishHidden);
      cancelFeedNavigation();
      cancelEntrySwap();
      cancelPageSwap();
    };
  }, []);
  // 冷启动先选角（DL-147）；自动化脚本可用 NOWADAYS_SKIP_ROLE_PICKER 直入工作区。
  const [entered, setEntered] = useState(false);
  const [pickingRole, setPickingRole] = useState(false);
  const [workspaceRequest, setWorkspaceRequest] = useState<(WorkspaceRequest & { key: number }) | null>(null);
  const workspaceRequestSeq = useRef(0);
  const issueWorkspaceRequest = useCallback((req: WorkspaceRequest) => {
    setWorkspaceRequest({ ...req, key: ++workspaceRequestSeq.current });
  }, []);
  const handleWorkspaceRequestHandled = useCallback((key: number) => {
    setWorkspaceRequest(prev => (prev?.key === key ? null : prev));
  }, []);
  const [settingsVisited, setSettingsVisited] = useState(false);
  useEffect(() => { if (page === 'settings' || page === 'role-config') setSettingsVisited(true); }, [page]);
  const [hideConversationDock, setHideConversationDock] = useState(() => {
    try { return localStorage.getItem('nowadays-dialogue-hide-dock') === '1'; } catch { return false; }
  });
  const [rolesVisit, setRolesVisit] = useState(0);
  const [roles, setRoles] = useState<RoleListItem[]>();
  const shares = useShareNotices(roles ?? [], page === 'conversation' ? visibleWindow : null);
  const extensions = useExtensions();
  const rolesRef = useRef<RoleListItem[]>([]);
  const removedRoles = useRef(new Set<string>());
  const roleListRequest = useRef(0);
  const [roleListError, setRoleListError] = useState('');
  const [retryingRoles, setRetryingRoles] = useState(false);
  const roleRetryToken = useRef(0);
  const [retryingDetail, setRetryingDetail] = useState(false);
  const detailRetry = useRef<string | null>(null);
  const [currentId, setCurrentId] = useState('');
  const currentIdRef = useRef(currentId);
  currentIdRef.current = currentId;
  const [state, setState] = useState<Record<string, unknown>>({});
  const [outfits, setOutfits] = useState<Outfit[]>([]);
  const [detailError, setDetailError] = useState('');
  const error = roleListError || detailError;
  const [revision, setRevision] = useState(0);
  const requestId = useRef(0);
  const stateGate = useRef(createStateVersionGate());
  // 写入成功或 SSE 主题命中时立即补读状态；无当前角色时为空操作。
  const requestStateSync = useRef<() => void>(() => {});
  const applySnapshot = useCallback((roleId: string, result: RoleStateResponse, wardrobe: Outfit[]) => {
    if (!stateGate.current.accept(roleId, result.stateVersion)) return false;
    setState(result.state);
    setOutfits(wardrobe);
    return true;
  }, []);
  const refresh = useCallback(async (preferred?: string) => {
    const request = ++roleListRequest.current;
    try {
      const list = await api<{items: RoleListItem[]}>('/v1/roles');
      if (request !== roleListRequest.current) return;
      const items = list.items.filter(role => !removedRoles.current.has(role.roleId));
      rolesRef.current = items;
      setRoles(items);
      setRoleListError('');
      setCurrentId(previous => items.some(r => r.roleId === (preferred || previous)) ? (preferred || previous) : (items[0]?.roleId || ''));
      setRevision(value => value + 1);
    } catch (e) { if (request === roleListRequest.current) setRoleListError(errorText(e)); }
  }, []);
  const retryRoles = useCallback(async () => {
    const token = ++roleRetryToken.current;
    setRetryingRoles(true);
    try { await refresh(); } finally { if (token === roleRetryToken.current) setRetryingRoles(false); }
  }, [refresh]);
  const retryDetail = useCallback(async () => {
    if (roleListError) { await retryRoles(); return; }
    if (!currentId) return;
    requestId.current += 1;
    detailRetry.current = currentId;
    setRetryingDetail(true);
    setRevision(value => value + 1);
  }, [currentId, roleListError, retryRoles]);
  const removeRoleLocally = useCallback((roleId: string) => {
    visitedMain.current.delete(roleId);
    if (conversationReturn.current?.roleId === roleId) {
      conversationReturn.current.discard?.();
      conversationReturn.current = null;
    }
    memberReturns.current.get(roleId)?.discard?.();
    memberReturns.current.delete(roleId);
    for (const [id, draft] of feedReplies) if (draft.roleId === roleId) feedReplies.delete(id);
    for (const cache of [messageDrafts.current, openingDrafts.current]) {
      for (const key of cache.keys()) if (key.startsWith(roleId + ':')) cache.delete(key);
    }
    forgetRoleActivity(roleId);
    removedRoles.current.add(roleId);
    roleListRequest.current += 1;
    const remaining = rolesRef.current.filter(role => role.roleId !== roleId);
    rolesRef.current = remaining;
    setRoles(remaining);
    setCurrentId(previous => previous === roleId ? (remaining[0]?.roleId || '') : previous);
    // 作废删除前发起的详情请求与轮询结果。
    if (detailRetry.current === roleId) { detailRetry.current = null; setRetryingDetail(false); }
    if (currentIdRef.current === roleId) {
      requestId.current += 1;
      stateGate.current.activate('');
    }
  }, [feedReplies, forgetRoleActivity]);
  useEffect(() => { void refresh(); }, [refresh]);
  const prevRoleId = useRef('');
  const [appearanceRoleId, setAppearanceRoleId] = useState<string | null>(null);
  const appearanceLoading = Boolean(currentId) && appearanceRoleId !== currentId;
  useEffect(() => {
    const request = ++requestId.current;
    const roleChanged = prevRoleId.current !== currentId;
    prevRoleId.current = currentId;
    stateGate.current.activate(currentId);
    if (roleChanged) {
      setAppearanceRoleId(null);
      setState({}); setOutfits([]); setDetailError('');
    }
    if (detailRetry.current && detailRetry.current !== currentId) {
      detailRetry.current = null;
      setRetryingDetail(false);
    }
    if (!currentId) return;
    // 首读、重试和事件补读共用一条串行通道。切角色时用同一个信号取消全部旧请求。
    const controller = new AbortController();
    const { signal } = controller;
    const url = `/v1/roles/${encodeURIComponent(currentId)}`;
    let syncing = false;
    let queued = false;
    const sync = async (initial = false) => {
      if (signal.aborted || request !== requestId.current || (!initial && document.hidden)) return;
      if (syncing) { queued = true; return; }
      syncing = true;
      try {
        const [result, wardrobe] = await Promise.all([
          api<RoleStateResponse>(url + '/state', { signal }),
          api<{items: Outfit[]}>(url + '/appearance/outfits', { signal }),
        ]);
        if (signal.aborted || request !== requestId.current) return;
        if (applySnapshot(currentId, result, wardrobe.items)) setDetailError('');
      } catch (error) {
        // 静默刷新失败保留原画面，首读失败保留用户可操作的重试入口。
        if (initial && !signal.aborted && request === requestId.current) setDetailError(errorText(error));
      } finally {
        syncing = false;
        if (initial && !signal.aborted && request === requestId.current) {
          setAppearanceRoleId(currentId);
          if (detailRetry.current === currentId) { detailRetry.current = null; setRetryingDetail(false); }
        }
        if (queued) { queued = false; void sync(); }
      }
    };
    void sync(true);
    requestStateSync.current = () => { void sync(); };
    let timer: number | undefined;
    const schedule = () => {
      window.clearInterval(timer);
      timer = undefined;
      if (!document.hidden) timer = window.setInterval(() => { void sync(); }, stateRefreshInterval());
    };
    const onReturn = () => {
      schedule();
      if (document.hidden) return;
      void sync();
      void refreshRoleActivities('change');
    };
    schedule();
    window.addEventListener('blur', schedule);
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      controller.abort();
      requestStateSync.current = () => {};
      window.clearInterval(timer);
      window.removeEventListener('blur', schedule);
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [currentId, revision, applySnapshot, refreshRoleActivities]);
  const showRoleEntry = pickingRole || (!skipEntry && needsEntryPick({ loading: !roles && !error, roles, entered, error }));
  const openRoleEntry = () => {
    if (showRoleEntry) return;
    cancelFeedNavigation();
    cancelPageSwap();
    cancelEntrySwap();
    const swap = entrySwap.current;
    swap.entering = false;
    const generation = swap.generation;
    const root = document.documentElement;
    if (motion.reduced || document.hidden || root.hasAttribute('data-theme-transition') || root.hasAttribute('data-switching')) {
      setPickingRole(true);
      return;
    }
    const body = pageBody.current;
    const chrome = [...document.querySelectorAll<HTMLElement>('.studio-footer-scope, .studio-header .ui-theme-switcher')];
    const animations: Animation[] = [];
    if (body) {
      const offset = readMotionPx(body, '--nd-semantic-motion-detail-page-offset', 4);
      animations.push(body.animate([
        { opacity: 1, transform: 'none' },
        { opacity: 0, transform: `translateY(${offset}px)` },
      ], {
        duration: readMotionTime(body, '--nd-semantic-motion-component-exit', 160),
        easing: readMotionValue(body, '--nd-semantic-motion-ease-in', 'ease-in'),
        fill: 'forwards',
      }));
    }
    for (const element of chrome) {
      animations.push(element.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: readMotionTime(element, '--nd-semantic-motion-micro-exit', 90),
        easing: readMotionValue(element, '--nd-semantic-motion-ease-in', 'ease-in'),
        fill: 'forwards',
      }));
    }
    if (!animations.length) {
      setPickingRole(true);
      return;
    }
    swap.animations = animations;
    void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      if (generation !== swap.generation) return;
      flushSync(() => { setPickingRole(true); });
      swap.animations.forEach(animation => animation.cancel());
      swap.animations = [];
    });
  };
  const enterFromRoleEntry = (roleId: string) => {
    cancelEntrySwap();
    entrySwap.current.entering = 'primary';
    setCurrentId(roleId);
    setEntered(true);
    setPickingRole(false);
    setPage('home');
  };
  const cancelRoleEntry = () => {
    cancelEntrySwap();
    entrySwap.current.entering = 'switch';
    setPickingRole(false);
    setPage('home');
  };
  useLayoutEffect(() => {
    if (showRoleEntry || !entrySwap.current.entering) return;
    const target = entrySwap.current.entering === 'switch' ? '.home-switch-role' : '.home-letter-primary';
    entrySwap.current.entering = false;
    const body = pageBody.current;
    // 焦点跟随返回动作，不等待入场动画，减少动效时也要还焦。
    (body?.querySelector<HTMLButtonElement>(target) ?? body?.querySelector<HTMLButtonElement>('.home-letter-primary'))?.focus({ preventScroll: true });
    if (motion.reduced || document.hidden) return;
    const swap = entrySwap.current;
    const generation = swap.generation;
    const chrome = [...document.querySelectorAll<HTMLElement>('.studio-footer-scope, .studio-header .ui-theme-switcher')];
    const animations: Animation[] = [];
    for (const element of chrome) {
      animations.push(element.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: readMotionTime(element, '--nd-semantic-motion-component', 220),
        easing: readMotionValue(element, '--nd-semantic-motion-ease-out', 'ease-out'),
      }));
    }
    if (body) {
      animations.push(body.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: readMotionTime(body, '--nd-semantic-motion-page', 360),
        easing: readMotionValue(body, '--nd-semantic-motion-ease-out', 'ease-out'),
      }));
    }
    swap.animations = animations;
    void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      if (generation === swap.generation) swap.animations = [];
    });
  }, [showRoleEntry, motion.reduced]);
  // 动态和当前角色使用同一条流，切页不丢弃尚未交付的变更。
  const [feedChanges, setFeedChanges] = useState<{ changes: FeedChanges | null }>();
  useFeedEvents(!pickingRole && (entered || skipEntry), changes => {
    if (!changes || changes.has('role_activity')) void refreshRoleActivities('change');
    if (page === 'feed') setFeedChanges({ changes });
    if (!changes || [...changes].some(([topic, ids]) =>
      isStateRefreshTopic(topic) && [...ids].some(id => appliesToCurrentRole(id, currentId)))) {
      requestStateSync.current();
    }
  });
  const handleRoleStateChanged = useCallback(() => {
    void refresh();
  }, [refresh]);
  const currentOutfit = displayOutfit(outfits, state.outfitId);
  // 从配置等页面也可以直达对话。同一底图跨页复用，空闲时只预备一张，不创建会话或订阅。
  const warmDay = page === 'conversation' ? preset === 'nightwave' : preset === 'daylight';
  useEffect(() => {
    if (showRoleEntry || !currentId || document.hidden) return;
    const warm = new Image();
    warm.fetchPriority = 'low';
    const idle = window.requestIdleCallback(() => {
      if (document.hidden) return;
      warm.src = warmDay ? dialogueDay : dialogueNight;
      void warm.decode().catch(() => {});
    });
    return () => { window.cancelIdleCallback(idle); warm.removeAttribute('src'); };
  }, [showRoleEntry, currentId, warmDay]);
  const outfitHomeUrl = currentOutfit?.home ? appearanceAssetUrl(currentId, currentOutfit.home.assetId) : null;
  const faceImage = currentId === appearanceRoleId && currentOutfit?.roleId === currentId
    ? roleFaceImage(currentId, currentOutfit.home) : undefined;
  // 演出状态仍绑定实际服饰，舞台的基础图可预览尚未选装角色的第一套主页立绘。
  const conversationOutfit = currentId === appearanceRoleId && currentOutfit?.roleId === currentId
    && currentOutfit.outfitId === state.outfitId ? currentOutfit : null;
  const conversationOutfitHomeUrl = faceImage?.url ?? null;
  const seat = roles?.find(role => role.isBuiltin && role.status === 'ready');
  const openShare = (target: { roleId: string; windowId: string; messageId: string }, dismiss?: () => void) => {
    const open = () => {
      setEntered(true);
      setPickingRole(false);
      setDeskBookmark(page === 'extensions' ? deskPosition.current : undefined);
      discardConversationReturn();
      setRooms(false);
      setCurrentId(target.roleId);
      setConversationTarget(target);
      setConversationFromFeed(false);
      dismiss?.();
    };
    if (page === 'conversation') open();
    else navigate('conversation', open);
  };
  const onNativeShare = useEffectEvent((target: DeskShareTarget) => openShare(target));
  useEffect(() => window.nowadaysDesk?.onOpenShare(target => onNativeShare(target)), []);

  const dockHidden = page === 'conversation' && hideConversationDock;
  useEffect(() => {
    if (!peekDock || !dockHidden) { setPeekDock(false); return; }
    const close = (event: PointerEvent) => {
      if (!(event.target instanceof Element && event.target.closest('.ui-page-dock'))) setPeekDock(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !document.querySelector('.ui-page-dock [role="menu"]')) setPeekDock(false);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', escape); };
  }, [peekDock, dockHidden]);
  function chooseDialogue(mode: ConversationMode) {
    setPeekDock(false);
    if (page === 'conversation') return switchConversation(mode === 'group');
    navigate('conversation', () => {
      dialogue.choose(mode);
      setRooms(mode === 'group');
    });
  }
  function switchConversation(group: boolean, roleId = currentId) {
    dialogue.choose(group ? 'group' : 'single');
    if (group === rooms && (group || roleId === currentId)) return;
    if (!rooms) {
      // 离开单聊或切换角色时，按角色保留草稿与阅读位置。
      captureDirect.current?.();
      setConversationTarget(null);
    }
    if (!group && roleId !== currentId) {
      const saved = conversationReturn.current;
      if (saved) memberReturns.current.set(saved.roleId, saved);
      conversationReturn.current = memberReturns.current.get(roleId) ?? null;
      memberReturns.current.delete(roleId);
      setDeskBookmark(undefined);
      setConversationFromFeed(false);
      setCurrentId(roleId);
    }
    setRooms(group);
  }
  const setConversationDockHidden = (hidden: boolean) => {
    setHideConversationDock(hidden);
    try { localStorage.setItem('nowadays-dialogue-hide-dock', hidden ? '1' : '0'); } catch { /* 本地偏好不可写时仅保留本次设置。 */ }
  };
  const configureChat = (action?: 'create' | 'bind' | 'enable', resourceId?: string) => {
    const fromConversation = page === 'conversation';
    if (action === 'enable' && resourceId) {
      navigate('settings', () => issueWorkspaceRequest({ kind: 'settings', section: 'model', modelKind: 'model', resourceId, fromConversation }));
    } else {
      navigate('role-config', () => issueWorkspaceRequest({ kind: 'section', roleId: currentId, section: 'models', editor: 'chat', fromConversation }));
    }
  };
  const openChat = (roleId: string) => navigate('conversation', () => {
    dialogue.choose('single');
    discardConversationReturn();
    setConversationFromFeed(false);
    setDeskBookmark(undefined);
    setCurrentId(roleId);
  });
  if (showRoleEntry) {
    return <RoleEntry
      roles={roles || []}
      loading={!roles && !error}
      error={error}
      errorSource={roleListError ? 'list' : 'details'}
      retrying={retryingRoles || retryingDetail} onRetry={() => void retryDetail()}
      onEnter={enterFromRoleEntry}
      onCreate={() => { issueWorkspaceRequest({ kind: 'create' }); setEntered(true); setPickingRole(false); setPage('role-config'); }}
      activities={entryActivities}
      primaryPortrait={currentId && !detailError ? { roleId: currentId, assetId: faceImage ? currentOutfit?.home?.assetId ?? null : null } : undefined}
      initialSelectedId={pickingRole ? currentId : undefined}
      returnMode={pickingRole}
      onCancel={pickingRole ? cancelRoleEntry : undefined}
    />;
  }
  const readingStory = storyMode && page === 'extensions';
  return <>
    {storyMode && <Activity mode={readingStory ? 'visible' : 'hidden'}>
      <Suspense fallback={<p role="status">正在打开书架…</p>}>
        <Stories night={preset === 'nightwave'} exit={() => { setReturnPosition(deskPosition.current); showStories(false); }}
          configure={() => navigate('settings', () => issueWorkspaceRequest({ kind: 'settings', section: 'model',
            modelKind: 'model', fromExtensions: true, fromStory: true }))}/>
      </Suspense>
    </Activity>}
    {!readingStory && <div className="studio-shell" data-ui-palette="xiacheng" data-ui-preset={preset} data-page={page} data-dialogue-dock-hidden={dockHidden || undefined}>
    <UiThemeScope theme="xiacheng" className="studio-header-scope"><header className="studio-header">
      <StudioBrand showBack={dockHidden} onHome={() => navigate('home')}/>
      <ThemeSwitcher/>
    </header></UiThemeScope>
    <main className="studio-content" tabIndex={-1} aria-label="当前页面内容"><UiThemeProvider theme="xiacheng">
      <div ref={pageBody} className={page === 'home' ? 'studio-home-content' : page === 'roles' ? 'studio-relations-content' : page === 'conversation' ? 'studio-conversation-content' : page === 'feed' ? 'studio-feed-content' : 'studio-legacy-page'}>
        {page === 'home' && <UiThemeScope theme="xiacheng"><HomePage
          appearanceLoading={appearanceLoading} roles={roles} currentId={currentId} outfitHomeUrl={outfitHomeUrl}
          loading={!roles && !error} error={error} retrying={retryingRoles || retryingDetail} onRetry={retryDetail}
          onGoWorkbench={() => navigate('roles')}
          onCreateRole={() => navigate('role-config', () => issueWorkspaceRequest({ kind: 'create' }))}
          onOpenModelSettings={id => configureChat('enable', id)}
          onOpenRooms={() => navigate('conversation', () => { dialogue.choose('group'); dialogue.directory(); setRooms(true); })}
          onOpenStatus={() => navigate('settings', () => issueWorkspaceRequest({ kind: 'settings', section: 'roles', roleId: currentId }))}
          onConfigureRoleModel={() => configureChat()}
          onConfigureAppearance={() => navigate('role-config', () => issueWorkspaceRequest({ kind: 'section', roleId: currentId, section: 'look' }))}
          onStartConversation={() => openChat(currentId)} onSwitchRole={openRoleEntry}
        /></UiThemeScope>}
        {page === 'extensions' && <ExtensionsPage state={extensions} roles={roles ?? []} seat={seat} image={faceImage} onStories={() => showStories(true)}
          initial={returnPosition} onPosition={rememberDesk} seatActivity={seat && entryActivities[seat.roleId]}
          onOpenStatus={roleId => navigate('settings', () => issueWorkspaceRequest({ kind: 'settings', section: 'roles', roleId, fromExtensions: true }))}
          onSetupChat={roleId => navigate('role-config', () => issueWorkspaceRequest({ kind: 'section', roleId, section: 'models', editor: 'chat', fromExtensions: true }))}
          onIdea={() => navigate('conversation', () => {
            if (!seat) return;
            discardConversationReturn();
            setCurrentId(seat.roleId);
            setDeskBookmark(deskPosition.current);
            if (seat.defaultWindowId) {
              const key = seat.roleId + ':' + seat.defaultWindowId;
              if (!messageDrafts.current.get(key)) messageDrafts.current.set(key, '请帮我做一个倒计时挂件。');
            }
          })}
          onOpenEngineering={() => navigate('settings', () => issueWorkspaceRequest({ kind: 'settings', section: 'engineering', fromExtensions: true }))}
          onOpenWindow={target => navigate('conversation', () => { setDeskBookmark(deskPosition.current); discardConversationReturn(); setCurrentId(target.roleId); setConversationTarget(target); })}/>}
        {page === 'roles' && <Suspense fallback={<LoadingNote label="正在打开关系…"/>}>
          <Relations roles={roles || []} loading={!roles && !error} retrying={retryingRoles} onRetry={retryRoles} error={error} currentId={currentId} visit={rolesVisit} onSelect={setCurrentId} activities={entryActivities}/>
        </Suspense>}
        {page === 'conversation' && <Suspense fallback={<LoadingNote label="正在打开对话…"/>}>
          <ConversationPage firstVisit={!!currentId && !conversationFromFeed && !visitedMain.current.has(currentId)} messageDrafts={messageDrafts.current} openingDrafts={openingDrafts.current} roles={roles || []} retrying={retryingRoles} onRetry={retryRoles} currentId={currentId} currentOutfit={conversationOutfit} outfits={outfits} outfitHomeUrl={conversationOutfitHomeUrl} appearanceLoading={appearanceLoading} loading={!roles && !error} error={error} hideDock={hideConversationDock} onHideDockChange={setConversationDockHidden}
          dialogueMenu={dialogueMenu} navigation={dialogue} rooms={rooms} roomDrafts={roomDrafts} onExitRooms={() => navigate('home')} returnMemory={conversationReturn}
          captureDirect={captureDirect} onDirect={roleId => switchConversation(false, roleId)} onResumeRoom={() => switchConversation(true)}
          onOpenRelations={() => navigate('roles')} onConfigureModel={configureChat}
          onConfigureAppearance={() => navigate('role-config', () => issueWorkspaceRequest({ kind: 'section', roleId: currentId, section: 'look', fromConversation: true }))}
          onConfigureImage={serviceId => serviceId
            ? navigate('settings', () => issueWorkspaceRequest({ kind: 'settings', section: 'model', modelKind: 'image', resourceId: serviceId, fromConversation: true }))
            : navigate('role-config', () => issueWorkspaceRequest({ kind: 'section', roleId: currentId, section: 'models', editor: 'image', fromConversation: true }))}
          onConfigureDialoguePreset={scene => navigate('role-config', () => issueWorkspaceRequest({ kind: 'section', roleId: currentId, section: 'presets', scene, fromConversation: true }))}
          onCreateRole={() => navigate('role-config', () => issueWorkspaceRequest({ kind: 'create' }))} onRoleStateChanged={handleRoleStateChanged} initialTarget={conversationTarget} onVisitMain={markMainVisited} onVisibleWindow={setVisibleWindow} onTargetHandled={handleConversationTarget} onReturnDesk={deskBookmark ? () => navigate('extensions', () => setReturnPosition(deskBookmark)) : undefined} onReturnFeed={conversationFromFeed ? () => navigateFeedChat('feed') : undefined}/>
        </Suspense>}
        {(page === 'feed' || feedVisited) && <div className="feed-mounted" hidden={page !== 'feed'}>
          <Suspense fallback={<LoadingNote label="正在打开动态…"/>}><FeedPage replies={feedReplies} update={feedChanges} active={page === 'feed'} roles={roles || []} rolesLoading={!roles && !roleListError} roleError={roleListError} retryingRoles={retryingRoles} onRetryRoles={() => void retryRoles()} onOpenChat={target => navigateFeedChat('conversation', target)}/></Suspense>
        </div>}
        {(settingsVisited || page === 'settings' || page === 'role-config') && <Suspense fallback={<LoadingNote label="正在打开配置…"/>}>
          <SettingsWorkspace page={page} onOpenChat={openChat} roles={roles || []} currentId={currentId} roleListError={roleListError} retryingRoles={retryingRoles} onRetryRoles={() => void retryRoles()} onRoleDeleted={removeRoleLocally} onRefresh={refresh} onNavigate={applyPage} navigationGuard={configGuard} footerLeft={configFooterLeft} footerRight={configFooterRight} workspaceRequest={workspaceRequest} onConfigureResource={(roleId, resourceId) => navigate('role-config', () => issueWorkspaceRequest({ kind: 'section', section: 'role-mcp', roleId, resourceId }))} onWorkspaceRequestHandled={handleWorkspaceRequestHandled}/>
        </Suspense>}
      </div>
    </UiThemeProvider></main>
    <div className="studio-floating-column">
      {seat && <EngineeringCapsule/>}
      <ExtensionOverlays state={extensions} roles={roles ?? []} image={faceImage}/>
    </div>
    {shares.notice && shares.sender && <ShareSlip key={shares.notice.messageId} sender={shares.sender} notice={shares.notice} onDismiss={shares.dismiss}
      onOpen={openShare}/>}
    {dockHidden && !peekDock && <ControlButton className="studio-dock-handle" aria-label="临时显示底部导航栏"
      title="显示底部导航栏" onClick={() => { setPeekDock(true); requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.ui-page-dock [aria-current="page"]')?.focus({ preventScroll: true })); }}/>}
    {(!dockHidden || peekDock) && <UiThemeScope theme="xiacheng" className="studio-footer-scope"><footer className="studio-footer">
      <div className="studio-footer-info"><BackendConnection/>
        {page === 'role-config' ? <div ref={setConfigFooterLeft} id="config-footer-left" className="config-footer-left"/> : <span className="studio-runtime">{roles ? `${roles.length} 位角色` : error ? '资料暂时无法更新' : '正在读取角色…'}</span>}
      </div>
      <PageDock page={page} dialogue={page === 'conversation' ? rooms ? 'group' : 'single' : dialogue.mode} onDialogue={chooseDialogue} onChooser={setDialogueMenu} onNavigate={next => navigate(next, () => { if (next === 'roles') setRolesVisit(value => value + 1); })}/>{page === 'role-config' || page === 'settings' ? <div ref={setConfigFooterRight} id="config-footer-right" className="config-footer-right"/> : page === 'feed' || window.nowadaysDesk?.isPackaged ? <span/> : <span className="studio-edition">开发版</span>}
    </footer></UiThemeScope>}
  </div>}
  </>;
}
