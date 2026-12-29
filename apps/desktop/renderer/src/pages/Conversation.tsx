import { ArchivedMessages } from '../conversation/ArchivedMessages';
import { resolveDirectWindow } from '../conversation/window-memory';
import type { DialogueNavigation } from '../conversation/dialogue-navigation';
import { portraitMetrics } from '../components/BustPortrait';
import { PaperSkeleton } from '../components/PaperSkeleton';
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { api } from '../api';
import { errorText } from '../lib/error-text';
import type { NowadaysStageCardSet, Outfit, RoleDetail, RoleListItem } from '../types';
import { useConversationEntrance } from '../conversation/use-conversation-entrance';
import { useStudyAmbience } from '../conversation/StudyAmbience';
import { RoomPage } from '../conversation/RoomPage';
import type { RoomDrafts } from '../conversation/room-drafts';
import { appearanceAssetUrl } from '../types';
import { Button, CancelButton, Switch, ControlButton, Field, Icon, IconButton, Modal, Select, SettingRow, Textarea, UiThemeScope, readMotionTime, readMotionValue, useMotionPolicy } from '../ui';
import { useThemePreset } from '../ui/presets';
import type { PerfScene } from '../conversation/performance';
import type { PerfRow } from '../conversation/history';
import { dayKey, dateLabel } from '../conversation/history';
import { useWindowSession, type ConversationSnapshot, type SessionEvent } from '../conversation/use-window-session';
import { awaitingReplyIdsForWindow, type TaskReplyProjection } from '../conversation/session-types';
import { replyTargetLoss } from '../conversation/latest-turn';
import type { MessageReferenceInput, SegmentBackground, WindowSceneState, WindowSettingsInput } from '../conversation/api-types';
import { useSegmentVoice } from '../conversation/use-segment-voice';
import { canAutoSpeak, voicePrefetchSignature } from '../conversation/segment-voice-key';
import { sceneFeedback, sceneForEachReply } from '../conversation/window-model';
import { useWindowDraft } from '../conversation/use-window-draft';
import { chooseInitialSceneAction, type SceneImageOptionsView } from '../conversation/scene-options';
import { shouldAdvanceFromGlobalKey } from '../conversation/advance';
import { DialoguePresetSettings } from '../conversation/DialoguePresetSettings';
import { SceneStateModal } from '../conversation/SceneStateModal';
import { pickCancelableTask, taskCancelLabel, taskCancelNotice, taskCancelTitle, type CancelableTask } from '../conversation/task-actions';
import { ConversationStage, type StageSources } from '../conversation/ConversationStage';
import { StageFrameGate, stageFrameTargets, useStageFrame } from '../conversation/stage-frame';
import { selectStageBackground, stageBackgroundTargets, type FrozenStageBackground } from '../conversation/stage-background';
import { ReplyContent } from '../conversation/ReplyContent';
import { modelSetup, type OnboardingBinding, type OnboardingResource } from '../components/home/onboarding-steps';
import type { SessionState } from '../conversation/session-types';
import type { ImageSettingsViewPayload } from '../image-config';
import { storyWaitText } from '../conversation/story-continue';
import { PhoneChat, type PhoneMemory } from '../conversation/PhoneChat';
import { usePhoneRead } from '../conversation/use-phone-read';
import { ChatPane, type ComposerMemory, type DialogueLocation } from '../conversation/ChatPane';
import { HistoryPanel } from '../conversation/HistoryPanel';
import scene from '../assets/themes/study/dialogue-day.webp';
import nightScene from '../assets/themes/study/dialogue-night.webp';
import indoorScene from '../assets/scene-backgrounds/indoor.webp';
import streetScene from '../assets/scene-backgrounds/street.webp';
import outdoorScene from '../assets/scene-backgrounds/outdoor.webp';
import cafeScene from '../assets/scene-backgrounds/cafe.webp';
import neutralScene from '../assets/scene-backgrounds/neutral.webp';

const categoryScenes: Record<SegmentBackground['category'], string> = {
  indoor: indoorScene, street: streetScene, outdoor: outdoorScene, cafe: cafeScene, neutral: neutralScene,
};

import {readPreference, savePreference} from '../conversation/dialogue-preference';

type RoleTaskItem = CancelableTask & TaskReplyProjection;

export interface ConversationReturn {
  roleId: string;
  windowId: string;
  messageId?: string;
  segmentId?: string;
  phone?: PhoneMemory;
  phoneOpen?: boolean;
  composer?: ComposerMemory;
  replyTarget?: string | null;
  replySettled?: boolean;
  waiting: SessionState['wait'];
  fromRooms?: boolean;
  discard?: () => void;
}

export function ConversationPage({ rooms, roomDrafts, onExitRooms, onDirect, onResumeRoom, navigation, ...direct }: Omit<React.ComponentProps<typeof DirectConversation>, 'onDirect' | 'onResumeRoom'> & {
  onResumeRoom: () => void;
  rooms: boolean; navigation: DialogueNavigation; roomDrafts: RoomDrafts; onExitRooms: () => void; onDirect: (roleId: string) => void;
}) {
  // 保留建房表单和房间位置。只有正在看的会话可以订阅事件、播放或确认已读。
  return <>
    {!rooms && <DirectConversation key={direct.currentId} {...direct} onDirect={onDirect} onResumeRoom={navigation.roomId ? onResumeRoom : undefined}/>}
    <RoomPage active={rooms} navigation={navigation} menuOpen={direct.dialogueMenu} roles={direct.roles} drafts={roomDrafts} onBack={onExitRooms} onDirect={onDirect}/>
  </>;
}

function DirectConversation({
  onDirect,
  onResumeRoom,
  firstVisit,
  returnMemory,
  captureDirect,
  dialogueMenu,
  onConfigureImage,
  roles,
  currentId,
  currentOutfit,
  outfits,
  outfitHomeUrl,
  appearanceLoading = false,
  loading,
  error,
  retrying,
  onRetry,
  hideDock,
  onHideDockChange,
  onOpenRelations,
  messageDrafts, openingDrafts,
  onConfigureAppearance,
  onConfigureModel,
  onConfigureDialoguePreset,
  onCreateRole,
  onRoleStateChanged,
  initialTarget,
  onVisitMain,
  onTargetHandled,
  onVisibleWindow,
  onReturnFeed,
  onReturnDesk,
}: {
  onDirect: (roleId: string) => void;
  onResumeRoom?: () => void;
  roles: RoleListItem[];
  returnMemory?: React.RefObject<ConversationReturn | null>;
  dialogueMenu: boolean;
  captureDirect: React.RefObject<(() => void) | null>;
  onConfigureImage: (serviceId?: string) => void;
  firstVisit?: boolean;
  currentId: string;
  currentOutfit: Outfit | null;
  outfits: Outfit[];
  outfitHomeUrl: string | null;
  appearanceLoading?: boolean;
  loading: boolean;
  error: string;
  retrying: boolean;
  onRetry: () => void;
  hideDock: boolean;
  onHideDockChange: (hidden: boolean) => void;
  onOpenRelations: () => void;
  messageDrafts: Map<string, string>;
  openingDrafts: Map<string, { text: string; stageId: string }>;
  onConfigureAppearance: () => void;
  onConfigureModel: (action?: 'create'|'bind'|'enable', serviceId?: string) => void;
  onConfigureDialoguePreset?: (scene?: boolean) => void;
  onCreateRole: () => void;
  onRoleStateChanged?: () => void;
  initialTarget?: { roleId: string; windowId: string; messageId?: string } | null;
  onVisitMain?: (roleId: string) => void;
  onTargetHandled?: () => void;
  onVisibleWindow: (id: string | null) => void;
  onReturnDesk?: () => void;
  onReturnFeed?: () => void;
}) {
  const { preset } = useThemePreset();
  const night = preset === 'nightwave';
  const motion = useMotionPolicy();
  const role = roles.find(item => item.roleId === currentId);
  const roleName = role?.displayName?.trim() || '角色';

  const [back] = useState(() => !initialTarget && returnMemory?.current?.roleId === currentId ? returnMemory.current : null);
  const restored = useRef(false);
  const composerCapture = useRef<(() => ComposerMemory) | null>(null);
  const phoneCapture = useRef<(() => PhoneMemory) | null>(null);
  const [binding, setBinding] = useState<{ roleId: string; setup: ReturnType<typeof modelSetup> } | null>(null);
  const setup = binding?.roleId === currentId ? binding.setup : null;
  useEffect(() => {
    if (!currentId) return;
    const request = new AbortController();
    const { signal } = request;
    // 与首页共用绑定判定，读取失败交给实际回执处理。
    void Promise.all([
      api<{ items: OnboardingResource[] }>('/v1/resources', { signal }),
      api<{ items: OnboardingBinding[] }>(`/v1/roles/${encodeURIComponent(currentId)}/bindings`, { signal }),
    ]).then(([resources, bindings]) => {
      if (!signal.aborted) setBinding({ roleId: currentId, setup: modelSetup(resources.items, bindings.items) });
    }).catch(() => { if (!signal.aborted) setBinding(null); });
    return () => request.abort();
  }, [currentId]);
  const [roleActivity, setRoleActivity] = useState<{ state: string } | null>(null);
  const [roleStageCard, setRoleStageCard] = useState<NowadaysStageCardSet | null>(null);
  const [resuming, setResuming] = useState(false);
  const currentRole = useRef<{ id: string; resuming: boolean } | null>(null);
  useLayoutEffect(() => {
    const scope = { id: currentId, resuming: false };
    currentRole.current = scope;
    setResuming(false);
    setRoleActivity(null);
    setRoleStageCard(null);
    if (currentId) void api<RoleDetail>(`/v1/roles/${encodeURIComponent(currentId)}`)
      .then(detail => {
        if (currentRole.current !== scope) return;
        const raw = detail.definition?.payload?.stageCardSet;
        if (raw && typeof raw === 'object' && !Array.isArray(raw) && (raw as Partial<NowadaysStageCardSet>).spec === 'nowadays.stage-card-bundle/v1') {
          setRoleStageCard(raw as NowadaysStageCardSet);
        } else {
          setRoleStageCard(null);
        }
      }).catch(() => { /* 读取失败时保留空阶段卡视图。 */ });
    return () => { currentRole.current = null; };
  }, [currentId, role?.definitionRevision]);

  const [liveRowId, setLiveRowId] = useState<number | null>(null);
  const motionSegment = useRef<string | undefined>(undefined);
  const [follow, setFollow] = useState(true);
  const [hasNew, setHasNew] = useState(false);
  const [historyLock, setHistoryLock] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [location, setLocation] = useState<DialogueLocation | null>(null);
  const [dateNotice, setDateNotice] = useState<string | null>(null);
  const [scenePreview, setScenePreview] = useState<PerfScene | null>(null);
  const [expandedScene, setExpandedScene] = useState<{ roleId: string; windowId: string | null; image: PerfScene } | null>(null);
  const sceneImageTransition = useRef<ViewTransition | null>(null);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const [precheckingScenes, setPrecheckingScenes] = useState<ReadonlySet<string>>(() => new Set());
  const [regenerateModal, setRegenerateModal] = useState<{ scene: PerfScene; prompt: string; negativePrompt: string | undefined } | null>(null);
  const [performanceOpen, setPerformanceOpen] = useState(false);
  const [sceneStateOpen, setSceneStateOpen] = useState(false);
  const [windowSettingsBusy, setWindowSettingsBusy] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  const [theater, setTheater] = useState(() => readPreference('avg'));
  const [documentRow, setDocumentRow] = useState<PerfRow | null>(null);
  const [reading, setReading] = useState<{ id: number; content: string; offset: number } | null>(null);
  const [voiceAuto, setVoiceAuto] = useState(() => readPreference('voice'));
  const [sceneAuto, setSceneAuto] = useState(() => readPreference('scene'));
  const [task, setTask] = useState<CancelableTask | null>(null);
  // DL-208：任务 API 投影的待回复锚点；只用于当前窗口的助手消息提示。
  const [taskReplies, setTaskReplies] = useState<{ key: string; items: TaskReplyProjection[] } | null>(null);
  const [taskRefreshToken, setTaskRefreshToken] = useState(0);
  const [replyTarget, setReplyTarget] = useState<string | null>(null);
  // DL-208：等待锚点被另一处结算时，保留草稿并提示，不能悄悄降级为普通发送。
  const [replySettled, setReplySettled] = useState(false);
  const locallySettledReplies = useRef(new Set<string>());
  // 本次提交是否沿动态答复路径；成功后尽快重读投影，收起已结算的选择。
  const sentReplyTarget = useRef<string | null>(null);
  // 断线重连后补一次可靠快照，避免只靠 SSE 错过动态侧写入的用户消息。
  const connectionRef = useRef<string>('connecting');
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [announce, setAnnounce] = useState('');
  const [toast, setToast] = useState<{ message: string; error: boolean } | null>(null);
  const [cue, setCue] = useState(false);
  // 实时位置直接派生舞台行；离开实时后由 layout effect 冻结，避免 stageRow 二次更新滞后一段。
  const frozenStageRow = useRef<PerfRow | null>(null);

  const prevActive = useRef<string | null>(null);
  const followRef = useRef(follow); followRef.current = follow;
  const historyOpenRef = useRef(historyOpen); historyOpenRef.current = historyOpen;
  const voiceAutoRef = useRef(voiceAuto); voiceAutoRef.current = voiceAuto;
  const reducedRef = useRef(motion.reduced); reducedRef.current = motion.reduced;
  const cueTimer = useRef<number | undefined>(undefined);
  const pageRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLElement>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const noticeTimer = useRef<number | undefined>(undefined);
  const locationSequence = useRef(0);
  const historyButton = useRef<HTMLButtonElement>(null);
  const sceneStateButton = useRef<HTMLButtonElement>(null);
  const frozenScene = useRef<PerfScene | null>(null);

  const restartToastTimer = useCallback(() => {
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3200);
  }, []);
  const showToast = useCallback((message: string, error = true) => {
    if (!message) return;
    setToast({ message, error });
    restartToastTimer();
  }, [restartToastTimer]);
  const cancelRunningTask = useCallback(async () => {
    if (!task || cancelBusy) return;
    setCancelBusy(true);
    try {
      await api(`/v1/roles/${encodeURIComponent(currentId)}/tasks/${encodeURIComponent(task.taskId)}/cancel`, { method: 'POST', body: { reason: 'USER_CANCELLED' } });
      showToast(taskCancelNotice(task), false);
      setCancelOpen(false);
      setTask(null);
      onRoleStateChanged?.();
    } catch (error) {
      showToast(errorText(error));
    } finally {
      setCancelBusy(false);
    }
  }, [task, cancelBusy, currentId, showToast, onRoleStateChanged]);

  const handleEventRef = useRef<(snapshot: ConversationSnapshot, event: SessionEvent) => void>(() => {});
  const cancelPendingVoice = useRef<(messageId?: string) => void>(() => {});
  // DL-206：会话层与舞台共享同一解码门，首句/推进的揭示与差分解码同帧落定。
  const stageGateRef = useRef<StageFrameGate | null>(null);
  if (stageGateRef.current === null) stageGateRef.current = new StageFrameGate();
  const stageGate = stageGateRef.current ?? new StageFrameGate();
  const resolveBackground = useCallback((background: SegmentBackground): string[] => {
    const generic = categoryScenes[background.category] ?? neutralScene;
    if (!background.assetId) return [generic];
    const role = encodeURIComponent(currentId);
    const image = encodeURIComponent(background.assetId);
    return [`/v1/roles/${role}/worldbook-images/${image}`, generic];
  }, [currentId]);
  const session = useWindowSession({
    roleId: currentId,
    preferredWindowId: initialTarget?.roleId === currentId ? initialTarget.windowId
      : back?.roleId === currentId ? back.windowId : null,
    defaultWindowId: role?.defaultWindowId,
    onEvent: (snapshot, event) => handleEventRef.current(snapshot, event),
    stageFrameGate: stageGate,
    cancelPendingVoice: id => cancelPendingVoice.current(id),
    preparePortrait: asset => theater ? portraitMetrics(appearanceAssetUrl(currentId, asset)) : undefined,
    resolveSprite: assetId => appearanceAssetUrl(currentId, assetId),
    resolveBackground
  });
  const snapshot = session.snapshot;
  const stopReceipt = !!(snapshot?.roleRejected || snapshot?.phoneRejected || snapshot?.waitReason === 'ROLE_STOPPED');
  useLayoutEffect(() => {
    if (!currentId) return;
    const request = new AbortController();
    const { signal } = request;
    let timer: number | undefined;
    let retryDelay = 1200;
    // 两类停止回执都可能在收尾期间到达。确认停止后才能恢复，切页即取消复查。
    if (stopReceipt) setRoleActivity({ state: 'checking' });
    async function readActivity() {
      try {
        const { activity } = await api<{ activity: { state: string } }>(
          `/v1/roles/${encodeURIComponent(currentId)}/activity`, { signal });
        if (signal.aborted) return;
        setRoleActivity(activity);
        if (activity.state !== 'stopping') return;
        retryDelay = 1200;
      } catch {
        if (signal.aborted || (!stopReceipt && timer === undefined)) return;
        // 网络故障不能代替停止确认。保留原状态，退避复查直到离页或读到结果。
        timer = window.setTimeout(readActivity, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 15000);
        return;
      }
      timer = window.setTimeout(readActivity, retryDelay);
    }
    void readActivity();
    return () => { request.abort(); window.clearTimeout(timer); };
  }, [currentId, role?.definitionRevision, stopReceipt]);
  const windowDraft = useWindowDraft(currentId, session.windowId, snapshot, messageDrafts, openingDrafts);
  const [phoneOpen, setPhoneOpen] = useState(false);
  // 关闭面板、切换窗口或再次定位时，迟到的原文不能夺走当前阅读位置。
  const pendingLocation = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pendingLocation.current?.abort(), [currentId, session.windowId, historyOpen, phoneOpen]);
  const [phoneTarget, setPhoneTarget] = useState<string | null>(null);
  const phoneRows = snapshot?.phoneMessages ?? [];
  const { phoneUnread, markPhoneRead } = usePhoneRead(currentId, session.windowId, snapshot, phoneOpen);
  const readWindows = useRef(new Set<string>());
  const readRoles = useRef(new Set<string>());
  const readKey = JSON.stringify([currentId, session.windowId]);
  useEffect(() => {
    if (snapshot?.roleId !== currentId) return;
    if (snapshot.windowId || snapshot.loadError) readRoles.current.add(currentId);
    if (snapshot.windowId && !snapshot.loading) readWindows.current.add(JSON.stringify([currentId, snapshot.windowId]));
  }, [currentId, snapshot?.roleId, snapshot?.windowId, snapshot?.loading, snapshot?.loadError]);
  const placeLocation = useCallback((rowId: number) => {
    const fromHistory = historyOpenRef.current;
    if (fromHistory) {
      setHistoryOpen(false);
      session.cancelHistory();
    }
    // 分页读取之后，保持回看位置并把焦点交给找到的消息。
    setFollow(false);
    setHistoryLock(true);
    windowDraft.resetFocus();
    setLocation({ rowId, sequence: ++locationSequence.current, fromHistory });
  }, [session.cancelHistory]);
  const visibleWindow = snapshot?.roleId === currentId ? snapshot.windowId : null;
  useLayoutEffect(() => {
    onVisibleWindow(visibleWindow);
    return () => onVisibleWindow(null);
  }, [onVisibleWindow, visibleWindow]);
  // 只有日常主窗完成首次进入。任务和分享定位的窗口不覆盖普通入口。
  const mainWindow = resolveDirectWindow(snapshot?.windows ?? [], null, role?.defaultWindowId);
  useEffect(() => {
    if (visibleWindow && currentId && visibleWindow === mainWindow) onVisitMain?.(currentId);
  }, [onVisitMain, currentId, visibleWindow, mainWindow]);
  const targetRequest = useRef(false);
  useEffect(() => {
    if (!initialTarget || initialTarget.roleId !== currentId || !snapshot || snapshot.roleId !== currentId || snapshot.loading || snapshot.loadError || targetRequest.current) return;
    if (snapshot.windowId !== initialTarget.windowId) {
      if (snapshot.windows.some(item => item.windowId === initialTarget.windowId)) {
        session.selectWindow(initialTarget.windowId);
        return;
      }
      showToast('暂时无法打开原对话。');
      onTargetHandled?.();
      return;
    }
    if (!initialTarget.messageId) { onTargetHandled?.(); return; }
    targetRequest.current = true;
    let active = true;
    void session.locateMessage(initialTarget.messageId).then(row => {
      if (!active) return;
      if (row === null) showToast('暂时找不到这条分享，请在对话中再试一次。');
      else {
        setPerformanceOpen(false);
        setDocumentRow(null);
        setExpandedScene(null);
        setPhoneOpen(row.channel === 'phone');
        setPhoneTarget(row.channel === 'phone' ? row.messageId : null);
        if (row.channel === 'phone') {
          session.cancelHistory();
          setHistoryOpen(false);
          void session.loadPhoneHistory();
        } else placeLocation(row.id);
      }
      targetRequest.current = false;
      onTargetHandled?.();
    });
    return () => { active = false; targetRequest.current = false; };
  }, [initialTarget, currentId, snapshot?.roleId, snapshot?.windowId, snapshot?.loading, snapshot?.loadError, session.locateMessage, onTargetHandled, showToast, placeLocation]);
  // 办事任务可能在本页之外推进（自主唤醒、续行段），本轮只用 snapshot 判定刷新时机。
  // DL-208：同一请求同时读取任务投影的待回复锚点，按当前窗口筛出真实助手消息。
  useEffect(() => {
    if (!currentId || !session.windowId) { setTask(null); setTaskReplies(null); return; }
    let live = true;
    const load = async () => {
      try {
        const result = await api<{ items: RoleTaskItem[] }>(`/v1/roles/${encodeURIComponent(currentId)}/tasks`);
        if (!live) return;
        setTask(pickCancelableTask(result.items));
        setTaskReplies({ key: readKey, items: result.items });
      } catch {
        // 读取失败时保留上一次结果，不影响对话本身；断线期间提示与答复仍由后端裁决。
      }
    };
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 5000);
    return () => { live = false; window.clearInterval(timer); };
  }, [currentId, snapshot?.activeId, session.windowId, readKey, taskRefreshToken]);
  // 首次读取未完成（包括失败待重试）时不能把原提问当作已结算。
  const currentReplies = taskReplies?.key === readKey ? taskReplies.items : null;
  const awaitingReplyIds = useMemo(
    () => awaitingReplyIdsForWindow(currentReplies, session.windowId),
    [currentReplies, session.windowId]
  );
  // 锚点消失说明动态侧已答或任务已不再等待：补一次可靠快照，幂等收下同一条真实用户消息。
  const priorAwaitingReplyIds = useRef<{ windowId: string | null; ids: ReadonlySet<string> } | null>(null);
  useEffect(() => {
    const prior = priorAwaitingReplyIds.current;
    priorAwaitingReplyIds.current = { windowId: session.windowId, ids: awaitingReplyIds };
    if (!prior || prior.windowId !== session.windowId) return;
    for (const id of prior.ids) {
      if (!awaitingReplyIds.has(id)) {
        void session.refreshMessages();
        break;
      }
    }
  }, [awaitingReplyIds, session.windowId, session.refreshMessages]);
  // 当前选择只对仍在本窗口等待的锚点有效；切窗、断线后重新投影或动态已答都会释放。
  useEffect(() => {
    if (!currentReplies || !replyTarget || awaitingReplyIds.has(replyTarget)) return;
    const loss = replyTargetLoss(replyTarget, awaitingReplyIds, locallySettledReplies.current);
    locallySettledReplies.current.delete(replyTarget);
    setReplyTarget(null);
    if (loss === 'external') {
      // 另一处已结算：保留已输入草稿，明确提示而非静默改走普通发送。
      setReplySettled(true);
      showToast('这条提问已在另一处回复，草稿已保留。', false);
    }
  }, [currentReplies, awaitingReplyIds, replyTarget, showToast]);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  // DL-189 首次生图预检：同一轮在途时不重复读取；换角色/换窗口后旧响应作废。
  const sceneOptionsScope = useRef(0);
  const scenePrecheck = useRef(new Map<string, number>());
  const scenePrecheckSeq = useRef(0);
  const activeScope = useRef<{ roleId: string; windowId: string | null }>({ roleId: currentId, windowId: session.windowId });
  activeScope.current = { roleId: currentId, windowId: session.windowId };
  const resumeRole = async () => {
    const scope = currentRole.current;
    if (!scope || scope.id !== currentId || scope.resuming || roleActivity?.state === 'stopping' || roleActivity?.state === 'checking') return;
    scope.resuming = true;
    setResuming(true);
    try {
      await api(`/v1/roles/${encodeURIComponent(scope.id)}/activity/resume`, { method: 'POST' });
      if (currentRole.current !== scope) return;
      setRoleActivity({ state: 'active' });
      // 未入库的消息保留草稿，已入库等待中的消息沿用原提交标识。
      sessionRef.current.clearRejection();
      sessionRef.current.retryWaiting();
      onRoleStateChanged?.();
    } catch (error) {
      if (currentRole.current === scope) showToast(errorText(error));
    } finally {
      scope.resuming = false;
      if (currentRole.current === scope) setResuming(false);
    }
  };
  const voice = useSegmentVoice({ roleId: currentId, windowId: session.windowId, capture: session.capture,
    outputGeneration: snapshot?.generation ?? 0, onToast: showToast, onStarted: session.audioStarted, onEnded: session.audioEnded });
  cancelPendingVoice.current = id => id ? voice.invalidateMessage(id) : voice.cancelPending();
  const [hidden, setHidden] = useState(() => document.hidden);
  useEffect(() => {
    const visibility = () => setHidden(document.hidden);
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, []);
  const stageLive = !dialogueMenu && follow && !historyLock && !historyOpen && !phoneOpen && !expandedScene && !documentRow && !hidden;
  useLayoutEffect(() => {
    if (!stageLive) voice.cancelPending();
  }, [stageLive, voice.cancelPending]);
  const voiceRows = [...(snapshot?.current ? [snapshot.current] : []), ...(snapshot?.upcoming ?? []).slice(0, 2)];
  const prefetchSignature = voicePrefetchSignature(voiceRows, voice.revision);
  useLayoutEffect(() => {
    if (!snapshot || snapshot.roleId !== currentId || snapshot.windowId !== session.windowId) return;
    if (stageLive && voiceAuto && voice.available) voice.prefetch(voiceRows);
    else voice.sync(voiceRows);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stageLive, voiceAuto, voice.available, currentId, session.windowId, snapshot?.roleId, snapshot?.windowId,
    snapshot?.generation, prefetchSignature, voice.prefetch, voice.sync]);

  // 切换角色或窗口后重置页面阅读与演出状态。
  useEffect(() => {
    prevActive.current = null;
    window.clearTimeout(cueTimer.current);
    setCue(false);
    motionSegment.current = undefined;
    setLiveRowId(null);
    setFollow(true);
    setHasNew(false);
    setHistoryLock(false);
    setHistoryOpen(false);
    setDocumentRow(null);
    setReading(null);
    setPhoneOpen(false);
    setPhoneTarget(null);
    setLocation(null);
    setDateNotice(null);
    setScenePreview(null);
    setExpandedScene(null);
    frozenScene.current = null;
    setDismissed(new Set());
    frozenStageRow.current = null;
    windowDraft.resetFocus();
    const returning = !restored.current && back?.roleId === currentId && back.windowId === session.windowId ? back : null;
    setReplyTarget(returning?.replyTarget ?? null);
    setReplySettled(returning?.replySettled ?? false);
    locallySettledReplies.current.clear();
    sentReplyTarget.current = null;
    connectionRef.current = 'connecting';
    // 换角色/窗口后作废在途预检，并关闭可能残留的重生成弹窗。
    sceneOptionsScope.current += 1;
    scenePrecheck.current.clear();
    setPrecheckingScenes(new Set());
    setRegenerateModal(null);
  }, [currentId, session.windowId, back]);

  // 舞台只跟随实时演出；回看或历史定位期间冻结在离开实时位置时的句段。
  useLayoutEffect(() => {
    if (stageLive) frozenStageRow.current = snapshot?.current ?? null;
  }, [stageLive, snapshot?.current]);
  const stageRow = stageLive ? snapshot?.current ?? null : frozenStageRow.current;

  useEffect(() => () => {
    if (cueTimer.current) window.clearTimeout(cueTimer.current);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    sceneImageTransition.current?.skipTransition();
  }, []);

  useEffect(() => {
    if (!motion.reduced) return;
    sceneImageTransition.current?.skipTransition();
    window.clearTimeout(cueTimer.current);
    setCue(false);
  }, [motion.reduced]);

  function handleEvent(next: ConversationSnapshot, event: SessionEvent): void {
    if (event.channel === "phone") return;
    if (['segment', 'load', 'reset', 'send', 'storyContinue', 'retryReply'].includes(event.reason)) {
      window.clearTimeout(cueTimer.current);
      setCue(false);
    }
    windowDraft.receive(event);
    const wasAdvancing = prevActive.current !== null;
    prevActive.current = next.activeId;
    if (event.reason === 'reset') {
      // 同窗重建保留行号，已开始的声音自然结束，撤销尚未开始的播报和逐字演出。
      voice.cancelPending();
      setReading(null);
      setLiveRowId(null);
      motionSegment.current = undefined;
    } else if (event.reason === 'load') {
      voice.cancelPending();
      setLiveRowId(null);
      setFollow(true);
      setHasNew(false);
      setHistoryLock(false);
      setLocation(null);
      setDateNotice(null);
      setScenePreview(null);
      frozenScene.current = null;
      setDismissed(new Set());
      setAnnounce('对话已打开。');
    } else if (event.reason === 'send' || event.reason === 'retryReply') {
      setLiveRowId(null);
      voice.cancelPending();
      if (!followRef.current) setHasNew(true);
      setAnnounce(event.reason === 'retryReply' ? '正在请求重新回复。' : '正在发送消息。');
    } else if (event.reason === 'storyContinue') {
      setLiveRowId(null);
      voice.cancelPending();
      if (!followRef.current) setHasNew(true);
      setAnnounce('正在续写故事。');
    } else if (event.reason === 'segment') {
      const row = event.row;
      setLiveRowId(row?.id ?? null);
      motionSegment.current = stageLive && !event.skipped ? row?.segmentId : undefined;
      const content = row?.text || row?.action || '';
      setReading(theater && row && !row.format && content && !reducedRef.current
        ? { id: row.id, content, offset: 0 } : null);
      if (row?.action) {
        if (stageLive && !event.skipped && !reducedRef.current) {
          setCue(true);
          cueTimer.current = window.setTimeout(() => setCue(false), readMotionTime(pageRef.current, '--nd-semantic-motion-scene', 900));
        }
      } else if (row && canAutoSpeak(row) && voiceAutoRef.current && followRef.current && stageLive && session.canAutoPlay(row)) {
        voice.play(row, true);
      }
      if (!followRef.current) setHasNew(true);
      setAnnounce(row?.action || row?.text || '');
    } else if (event.reason === 'annotation' && event.messageId) {
      // 历史点播也可能仍在等合成，收到标注即撤销旧候选，不等下一帧重新渲染。
      voice.sync(event.annotatedRows ?? []);
    } else if (event.reason === 'terminal' && next.current?.status === 'interrupted') {
      setAnnounce('本轮回复未说完。');
    } else if (event.reason === 'error') {
      if (event.message) showToast(event.message);
      if (event.draft !== undefined) {
        const previousTarget = sentReplyTarget.current;
        if (previousTarget !== null) locallySettledReplies.current.delete(previousTarget);
        sentReplyTarget.current = null;
        // 答复失败可能因为动态侧已答或任务已不再等待：立即重读投影，收起陈旧提示。
        setTaskRefreshToken(value => value + 1);
      }
    } else if (event.reason === 'connection') {
      if (event.message) showToast(event.message);
      const was = connectionRef.current;
      connectionRef.current = next.connection;
      // 重连后 REST 快照是最可靠的补齐来源；初始连接已由窗口快照覆盖。
      if (next.connection === 'open' && (was === 'retrying' || was === 'closed')) {
        void session.refreshMessages();
        setTaskRefreshToken(value => value + 1);
      }
    } else if (event.reason === 'mutation') {
      // DL-204：别处改写这一轮时只失效被触碰消息的音频、舞台与预览，保留无关草稿。
      const touched = event.messageId;
      if (touched) {
        const rowIds = new Set([...(snapshot?.messages ?? []), ...(snapshot?.upcoming ?? [])]
          .filter(row => row.messageId === touched).map(row => row.id));
        voice.invalidateMessage(touched);
        if (frozenStageRow.current?.messageId === touched) frozenStageRow.current = null;
        setDocumentRow(row => row?.messageId === touched ? null : row);
        if (liveRowId !== null && rowIds.has(liveRowId)) {
          setLiveRowId(null);
          window.clearTimeout(cueTimer.current);
          setReading(null);
          setCue(false);
        }
        if (frozenScene.current?.messageId === touched) frozenScene.current = null;
        setScenePreview(current => current?.messageId === touched ? null : current);
        setExpandedScene(current => current?.image.messageId === touched ? null : current);
      }
      // 提问可能被别处删除/结算：重读任务投影，但不改动用户草稿。
      setTaskRefreshToken(value => value + 1);
      setAnnounce('对话已在另一处更新。');
    }
    if (event.reason === 'ready' && sentReplyTarget.current !== null) {
      sentReplyTarget.current = null;
      setTaskRefreshToken(value => value + 1);
    }
    if (event.reason === 'terminal' || event.reason === 'annotation' || (wasAdvancing && next.activeId === null)) {
      onRoleStateChanged?.();
    }
    if (wasAdvancing && next.activeId === null && !historyOpenRef.current && followRef.current) {
      windowDraft.focus();
    }
  }
  handleEventRef.current = handleEvent;

  const attireScope = JSON.stringify([currentId, session.windowId]);
  const [windowAttire, setWindowAttire] = useState<{
    scope: string; attire: WindowSceneState['roleAttire']; lastMessageId: string | null;
  } | null>(null);
  const { loadSceneState, sceneStateRevision } = session;
  useEffect(() => {
    if (!session.windowId) return;
    let cancelled = false;
    void loadSceneState().then(view => {
      if (!cancelled && view) setWindowAttire({ scope: attireScope, attire: view.state?.roleAttire, lastMessageId: view.lastMessageId });
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [attireScope, session.windowId, loadSceneState, sceneStateRevision, currentOutfit?.outfitId]);
  const attire = windowAttire?.scope === attireScope ? windowAttire.attire : undefined;
  const windowOutfit = outfits.find(outfit => outfit.outfitId === attire?.baseOutfitId);
  const focusedStageRow = stageLive && stageRow
    ? snapshot?.messages.find(row => row.id === stageRow.id) ?? stageRow
    : stageRow;
  const idleOutfit = stageLive && snapshot?.activeId == null && attire?.state === 'intact' &&
    focusedStageRow?.messageId === windowAttire?.lastMessageId &&
    focusedStageRow?.id === snapshot?.messages.at(-1)?.id ? windowOutfit : undefined;
  const visibleStageRow = focusedStageRow && idleOutfit && idleOutfit.outfitId !== focusedStageRow.outfitId
    ? { ...focusedStageRow, outfitId: idleOutfit.outfitId, homeAssetId: idleOutfit.home?.assetId ?? null, sprite: null }
    : focusedStageRow;
  const replyScenes = useMemo(() => sceneForEachReply(snapshot?.scenes ?? []), [snapshot?.scenes]);
  const candidate = visibleStageRow && replyScenes.get(visibleStageRow.messageId);
  const liveScene = stageLive && sceneAuto && visibleStageRow && candidate?.status === 'succeeded'
    && candidate.start <= visibleStageRow.ordinal && visibleStageRow.ordinal <= candidate.end && !dismissed.has(candidate.id) ? candidate : null;
  const expanded = expandedScene?.roleId === currentId && expandedScene.windowId === session.windowId ? expandedScene : null;
  const preview = scenePreview && replyScenes.get(scenePreview.messageId);
  const visibleScene = expanded?.image ?? (scenePreview ? (preview?.status === 'succeeded' ? preview : scenePreview)
    : stageLive ? liveScene : frozenScene.current);
  const sceneState = visibleScene && snapshot ? sceneFeedback(snapshot.scenes, snapshot.sceneRequests, snapshot.sceneRequestErrors, visibleScene.messageId) : null;
  useLayoutEffect(() => {
    if (stageLive) frozenScene.current = visibleScene;
  }, [stageLive, visibleScene]);
  const segmentHomeUrl = visibleStageRow?.role === 'assistant' && visibleStageRow.homeAssetId
    ? appearanceAssetUrl(currentId, visibleStageRow.homeAssetId)
    : null;
  const hasOutfits = outfits.length > 0;
  const stageOutfit = (visibleStageRow?.outfitId
    ? outfits.find(outfit => outfit.outfitId === visibleStageRow.outfitId)
    : undefined) ?? windowOutfit ?? currentOutfit;
  const awaitingInitialOutfit = !appearanceLoading && hasOutfits && stageOutfit === null && !outfitHomeUrl;
  // 外观缺项只贴在舞台上提示；真实换装等待仍由 awaitingInitialOutfit 驱动，两者互斥。
  const appearanceNotice = appearanceLoading || awaitingInitialOutfit || error
    ? null
    : !stageOutfit?.home && !outfitHomeUrl && !segmentHomeUrl
      ? '暂无主页立绘'
      : stageOutfit?.sprites.length === 0 ? '暂无表情' : null;
  const sources: StageSources = useMemo(() => ({
    backgroundUrl: night ? nightScene : scene,
    segmentHomeUrl,
    outfitUrl: windowOutfit?.home ? appearanceAssetUrl(currentId, windowOutfit.home.assetId) : outfitHomeUrl,
    // 无立绘的角色保持空态：只用书房背景，不回退到内置主题人物（DL-153）。
    themeUrl: null,
    resolveSprite: (assetId: string) => appearanceAssetUrl(currentId, assetId)
  }), [currentId, night, segmentHomeUrl, outfitHomeUrl, windowOutfit?.home?.assetId]);
  // DL-206：推进前预解码当前与后续可见句段的差分图；作用域变化后旧解码结果无权换图。
  const stageFramePlan = useMemo(
    () => stageFrameTargets(snapshot?.messages ?? [], visibleStageRow, snapshot?.upcoming ?? [],
      assetId => appearanceAssetUrl(currentId, assetId)),
    [currentId, snapshot?.messages, snapshot?.upcoming, visibleStageRow]
  );
  const stageFrameScope = JSON.stringify([currentId, session.windowId]);
  const stageCharacterFrame = useStageFrame({
    scope: stageFrameScope,
    live: stageLive,
    targets: stageFramePlan,
    gate: stageGate
  });
  const stageWindow = JSON.stringify([currentId, session.windowId]);
  const frozenBackground = useRef<FrozenStageBackground | null>(null);
  const snapshotMatchesWindow = snapshot?.roleId === currentId && snapshot.windowId === session.windowId;
  const windowSettings = snapshot?.windows.find(item => item.windowId === session.windowId);
  const ledgerEnabled = windowSettings?.sceneLedgerEnabled ?? windowSettings?.dialogueMode === 'story';
  const stageBackground = selectStageBackground(stageWindow, stageLive, snapshot?.messages ?? [],
    snapshotMatchesWindow && ledgerEnabled ? visibleStageRow : null, frozenBackground.current);
  useLayoutEffect(() => {
    if (stageLive) frozenBackground.current = { scope: stageWindow, value: stageBackground };
  }, [stageLive, stageWindow, stageBackground]);
  const backgroundTargets = stageBackgroundTargets(stageBackground,
    snapshotMatchesWindow && ledgerEnabled ? snapshot.upcoming ?? [] : [], resolveBackground);
  const backgroundFrame = useStageFrame({
    scope: stageFrameScope,
    live: stageLive,
    targets: backgroundTargets,
    gate: stageGate,
  });
  const primedStage = useRef('');
  const initialPoseUrl = stageFramePlan.find(target => target.current)?.url;
  const waitingInitialPose = primedStage.current !== stageWindow && stageLive && !!initialPoseUrl && !stageCharacterFrame
    && (!stageGate.matchesScope(stageFrameScope) || !stageGate.hasFailed(initialPoseUrl));
  const waitingInitialBackground = primedStage.current !== stageWindow && stageLive && !!stageBackground?.assetId
    && !backgroundFrame && (!stageGate.matchesScope(stageFrameScope) || !stageGate.hasFailed(resolveBackground(stageBackground)[0]));
  const waitingStageFrame = !snapshot || snapshot.loading || waitingInitialPose || waitingInitialBackground;
  useLayoutEffect(() => {
    if (!waitingStageFrame && snapshot?.windowId) primedStage.current = stageWindow;
  }, [snapshot?.windowId, stageWindow, waitingStageFrame]);

  useLayoutEffect(() => {
    const layout = pageRef.current?.querySelector<HTMLElement>('.dialogue-layout');
    if (!theater || !layout) return;
    const toolbar = layout.querySelector<HTMLElement>('.dialogue-pane-toolbar');
    const stage = layout.querySelector<HTMLElement>('.dialogue-stage');
    if (!stage || !toolbar) return;
    const measure = () => {
      const bounds = stage.getBoundingClientRect();
      layout.style.setProperty('--theater-top', Math.max(0, toolbar.getBoundingClientRect().bottom - bounds.top) + 'px');
    };
    const observer = new ResizeObserver(measure);
    for (const node of [toolbar, stage]) observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, [theater, snapshot?.loading, snapshot?.windowId, currentId, snapshot?.loadError]);

  const send = (
    text: string,
    attachmentIds: readonly string[] = [],
    references: readonly MessageReferenceInput[] = [],
  ) => {
    // DL-208：锚点已被另一处结算时，先反馈并保留草稿；下一次发送才明确降级为普通消息。
    if (replySettled) {
      setReplySettled(false);
      showToast('草稿已保留，再发送一次会作为普通消息。', false);
      return false;
    }
    // 核对原提问期间及结算提示生效前都不能转成普通发送。
    if (replyTarget && !awaitingReplyIds.has(replyTarget)) return false;
    const target = replyTarget;
    if (!session.send(text, undefined, target, attachmentIds, references)) return false;
    sentReplyTarget.current = target;
    // 本次答复可能立即在服务端结算等待；记下来避免把锚点消失误判为另一处处理。
    if (target !== null) locallySettledReplies.current.add(target);
    // 选中保持到投影确认该提问已结算；失败时草稿恢复后可直接按原提问重发。
    setHistoryLock(false);
    setFollow(true);
    setHasNew(false);
    return true;
  };

  const chooseReplyTarget = (messageId: string | null) => {
    if (messageId && !awaitingReplyIds.has(messageId)) return;
    setReplySettled(false);
    setReplyTarget(messageId);
    if (messageId) windowDraft.focus();
  };

  /** DL-204：删除或重生成前停掉该轮正在播放/合成的语音与实时演出。 */
  const stopMessageMedia = (messageId: string) => {
    voice.invalidateMessage(messageId);
    if (frozenStageRow.current?.messageId === messageId) frozenStageRow.current = null;
    window.clearTimeout(cueTimer.current);
    setReading(null);
    setLiveRowId(null);
    setCue(false);
    if (frozenScene.current?.messageId === messageId) frozenScene.current = null;
    setScenePreview(current => current?.messageId === messageId ? null : current);
  };

  const editMessage = async (messageId: string, content: string) => {
    const failure = await session.editMessage(messageId, content);
    if (failure) {
      showToast(failure);
      return false;
    }
    return true;
  };

  const deleteMessage = async (messageId: string) => {
    const failure = await session.deleteMessage(messageId);
    if (failure) {
      showToast(failure);
      return false;
    }
    stopMessageMedia(messageId);
    if (replyTarget === messageId) {
      setReplyTarget(null);
      setReplySettled(false);
    }
    return true;
  };

  const regenerateMessage = async (messageId: string) => {
    // 旧回复即将失效：先停掉正在播出的这一轮语音与舞台演示。
    stopMessageMedia(messageId);
    const failure = await session.regenerateMessage(messageId);
    if (failure) {
      showToast(failure);
      return false;
    }
    return true;
  };

  /** 窗口预设或演出设置更新失败时就地展示，保留浮层。 */
  const applyWindowSettings = async (input: WindowSettingsInput) => {
    if (windowSettingsBusy) return;
    setWindowSettingsBusy(true);
    setSettingsError('');
    const failure = await session.updateWindowSettings(input);
    if (failure) setSettingsError(failure);
    setWindowSettingsBusy(false);
  };

  const readingText = snapshot?.current?.text || snapshot?.current?.action || '';
  const revealing = !!reading && reading.id === snapshot?.current?.id && reading.content === readingText
    && reading.offset < readingText.length && !motion.reduced;
  useEffect(() => {
    if (motion.reduced) setReading(null);
    if (!revealing || !stageLive || performanceOpen) return;
    const timer = window.setInterval(() => setReading(value => {
      if (!value || value.offset >= value.content.length) return null;
      const next = value.content.codePointAt(value.offset) ?? 0;
      return { ...value, offset: value.offset + (next > 0xffff ? 2 : 1) };
    }), 24);
    return () => window.clearInterval(timer);
  }, [revealing, stageLive, performanceOpen, motion.reduced]);
  const readRows = useRef(new Map<number, string>());
  useLayoutEffect(() => { readRows.current.clear(); }, [currentId, session.windowId]);
  const readingIndex = theater && location && !follow
    ? snapshot?.messages.findIndex(row => row.id === location.rowId) ?? -1 : -1;
  const readingRow = readingIndex >= 0 ? snapshot?.messages[readingIndex] : snapshot?.current;
  const rowContent = (row: PerfRow) => JSON.stringify([row.messageId, row.segmentId, row.text, row.action, row.attachments?.map(item => item.attachmentId)]);
  useEffect(() => {
    if (readingRow && !historyOpen && !phoneOpen && !expanded && !documentRow &&
      (!revealing || readingRow.id !== reading?.id)) readRows.current.set(readingRow.id, rowContent(readingRow));
  }, [readingRow, revealing, reading?.id, historyOpen, phoneOpen, expanded, documentRow]);
  const nextReadRow = readingIndex >= 0 ? snapshot?.messages[readingIndex + 1] : undefined;
  const moveReading = (row: PerfRow) => setLocation({ rowId: row.id, sequence: ++locationSequence.current, fromHistory: false });
  const skipRead = () => {
    if (!snapshot || readingIndex < 0) return;
    let target = readingIndex;
    for (let i = target + 1; i < snapshot.messages.length; i++) {
      const row = snapshot.messages[i];
      if (readRows.current.get(row.id) !== rowContent(row)) break;
      target = i;
    }
    if (target > readingIndex) moveReading(snapshot.messages[target]);
  };
  const advance = () => {
    if (historyOpen || phoneOpen || expandedScene || documentRow) return;
    if (theater && nextReadRow) { moveReading(nextReadRow); return; }
    if (revealing) { setReading(null); return; }
    setHistoryLock(false);
    setFollow(true);
    setHasNew(false);
    setLocation(null);
    setScenePreview(null);
    if (!theater && snapshot?.canAdvance) savePreference('advanced', true);
    session.advance();
  };

  const advanceAll = () => {
    setHistoryLock(false);
    setFollow(true);
    setHasNew(false);
    setScenePreview(null);
    setReading(null);
    if (!theater && snapshot?.canAdvance) savePreference('advanced', true);
    session.advanceAll();
  };

  const dismissSceneFor = (target: PerfScene | null) => {
    if (target) setDismissed(current => new Set([...current, ...(snapshot?.scenes ?? [target])
      .filter(scene => scene.messageId === target.messageId).map(scene => scene.id)]));
    frozenScene.current = null;
    setScenePreview(null);
  };

  const toggleScene = (sceneView: PerfScene) => {
    const showingSameReply =
      visibleScene !== null &&
      visibleScene.messageId === sceneView.messageId &&
      (visibleScene.id === sceneView.id || visibleScene.assetId === sceneView.assetId);
    if (showingSameReply) {
      dismissSceneFor(sceneView);
      return;
    }
    setDismissed(current => {
      const removed = [...current].filter(id => id !== sceneView.id);
      return removed.length === current.size ? current : new Set(removed);
    });
    setScenePreview(sceneView);
  };

  const resizeScene = (image: PerfScene | null) => {
    if (image && sceneImageTransition.current) return;
    const apply = () => {
      if (!image && expanded) setScenePreview(expanded.image);
      setExpandedScene(image && { roleId: currentId, windowId: session.windowId, image });
    };
    const page = pageRef.current;
    const source = page?.querySelector<HTMLImageElement>('.dialogue-stage img[data-scene-art]');
    const assetUrl = image?.assetUrl ?? expanded?.image.assetUrl;
    const root = document.documentElement;
    if (sceneImageTransition.current || motion.reduced || document.hidden || !document.startViewTransition
      || root.matches('[data-switching], [data-theme-transition], [data-feed-transition]')
      || !source?.complete || !source.naturalWidth || source.getAttribute('src') !== assetUrl) {
      sceneImageTransition.current?.skipTransition();
      apply();
      return;
    }
    root.dataset.dialogueSceneTransition = image ? 'expand' : 'collapse';
    root.style.setProperty('--scene-transition-duration', `${readMotionTime(source, image ? '--nd-semantic-motion-page' : '--nd-semantic-motion-page-exit', image ? 360 : 260)}ms`);
    root.style.setProperty('--scene-transition-ease', readMotionValue(source, image ? '--nd-semantic-motion-ease-out' : '--nd-semantic-motion-ease-in', 'ease'));
    const clearTransition = () => {
      sceneImageTransition.current = null;
      delete root.dataset.dialogueSceneTransition;
      root.style.removeProperty('--scene-transition-duration');
      root.style.removeProperty('--scene-transition-ease');
    };
    try {
      const transition = document.startViewTransition(async () => {
        if (!page?.isConnected) return;
        flushSync(apply);
        // 扩大图已挂载后再采集新画面，避免浏览器截图时图片仍未绘制。
        if (image) await document.querySelector<HTMLImageElement>('.dialogue-scene-expanded-art')?.decode().catch(() => {});
      });
      sceneImageTransition.current = transition;
      void transition.ready.catch(() => {});
      void transition.finished.then(clearTransition, clearTransition);
    } catch {
      clearTransition();
      apply();
    }
  };

  const dismissScene = () => {
    dismissSceneFor(visibleScene);
  };

  const onLatest = () => {
    setFollow(true);
    setHasNew(false);
    setHistoryLock(false);
    setScenePreview(null);
    setLocation(null);
  };

  const locate = (targetId: number) => {
    const row = session.visibleRow(targetId);
    if (!row) {
      showToast('暂时找不到这条消息，请再试一次。');
      return;
    }
    setHasNew(snapshot?.activeId != null);
    placeLocation(targetId);
    const key = dayKey(row.createdAt);
    setDateNotice(key ? dateLabel(key) : '');
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setDateNotice(null), 1650);
  };

  const locateMessage = async (messageId: string, segmentId?: string) => {
    pendingLocation.current?.abort();
    const request = new AbortController();
    pendingLocation.current = request;
    const matches = (item: PerfRow) => item.messageId === messageId && (!segmentId || item.segmentId === segmentId);
    const existing = snapshot?.messages.find(matches)
      ?? snapshot?.historyMessages.find(matches)
      ?? await session.locateMessage(messageId, segmentId, request.signal);
    if (request.signal.aborted) return;
    pendingLocation.current = null;
    if (existing?.channel === 'phone') {
      setPhoneTarget(existing.messageId);
      setPhoneOpen(true);
      void session.loadPhoneHistory();
    } else if (existing) {
      setPhoneOpen(false);
      locate(existing.id);
    } else showToast('暂未载入该引用所属消息，请打开历史消息查找。');
  };

  const toggleHistory = () => {
    if (historyOpen) {
      session.cancelHistory();
      setHistoryOpen(false);
    } else {
      setLocation(null);
      setHistoryOpen(true);
      if (!snapshot?.historyMessages.length && !snapshot?.historyComplete) void session.loadHistory();
      voice.cancelPending();
    }
  };

  const remember = (messageId?: string, segmentId?: string) => {
    if (!returnMemory || !session.windowId) return;
    const phone = phoneCapture.current?.();
    const composer = composerCapture.current?.();
    returnMemory.current = {
      roleId: currentId, windowId: session.windowId, messageId, segmentId, phone, phoneOpen, composer,
      replyTarget: replyTarget && !locallySettledReplies.current.has(replyTarget) ? replyTarget : null, replySettled,
      discard: () => { phone?.discard(); composer?.discard(); }, waiting: session.captureWaiting(),
    };
  };
  useImperativeHandle(captureDirect, () => () => {
    if (back && !restored.current) return;
    const row = !follow && location ? snapshot?.messages.find(item => item.id === location.rowId) : undefined;
    remember(row?.messageId, row?.segmentId);
    if (returnMemory?.current) returnMemory.current.fromRooms = true;
  });
  const configureModel = () => {
    remember();
    onConfigureModel(setup?.disabledServiceId ? 'enable' : setup && !setup.hasEnabledModelService ? 'create' : 'bind', setup?.disabledServiceId);
  };
  const configureAppearance = () => {
    const row = !follow && location ? snapshot?.messages.find(item => item.id === location.rowId) : undefined;
    remember(row?.messageId, row?.segmentId);
    onConfigureAppearance();
  };
  async function configureImage(messageId: string, segmentId?: string) {
    const generation = sceneOptionsScope.current;
    const view = await api<ImageSettingsViewPayload>('/v1/roles/' + encodeURIComponent(currentId) + '/scene-image').catch(() => null);
    if (generation !== sceneOptionsScope.current || !pageRef.current) return;
    remember(messageId, segmentId);
    onConfigureImage(view?.service && !view.service.enabled ? view.service.serviceId : undefined);
  }
  useEffect(() => {
    if (!snapshot || snapshot.loading || snapshot.loadError || snapshot.roleId !== currentId ||
        snapshot.windowId !== session.windowId || !session.windowId) return;
    if (!back || restored.current || back.windowId !== session.windowId || back.roleId !== currentId) return;
    restored.current = true;
    if (returnMemory?.current === back) returnMemory.current = null;
    if (back.phoneOpen && back.phone) {
      setPhoneOpen(true);
      void session.loadPhoneHistory();
      const anchor = back.phone.anchor;
      if (anchor && !back.phone.query) void session.locateMessage(anchor).then(row => {
        if (row?.channel === 'phone') setPhoneTarget(anchor);
      });
    } else if (back.messageId) void locateMessage(back.messageId, back.segmentId);
    session.restoreWaiting(back.waiting);
  }, [back, currentId, session.windowId, snapshot?.windowId, snapshot?.roleId, snapshot?.loading, snapshot?.loadError]);
  // 只续接来自配置前已受理的原始请求，未送达的草稿始终由用户发送。
  const resumed = useRef(false);
  useEffect(() => {
    if (!back?.waiting || back.fromRooms || resumed.current || !restored.current || !setup?.hasChatBinding ||
        roleActivity?.state !== 'active' || back.windowId !== session.windowId ||
        session.captureWaiting() !== back.waiting || back.waiting.reason === 'WINDOW_BLOCKED') return;
    resumed.current = true;
    session.retryWaiting();
  }, [back, setup, roleActivity, snapshot?.waitReason, session.windowId]);

  const keyAdvanceState = useRef({
    canAdvance: false,
    blocked: false,
    advance: () => {},
  });
  keyAdvanceState.current = {
    canAdvance: !!nextReadRow || revealing || Boolean(snapshot?.canAdvance && !snapshot?.awaiting),
    blocked: dialogueMenu || historyOpen || expanded !== null || cancelOpen || performanceOpen || sceneStateOpen || regenerateModal !== null,
    advance,
  };
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      const current = keyAdvanceState.current;
      if (!current.canAdvance) return;
      const modalOpen = current.blocked || Boolean(document.querySelector('[aria-modal="true"], [role="menu"]'));
      if (!shouldAdvanceFromGlobalKey({
        key: event.key,
        target: event.target,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        isComposing: event.isComposing,
        repeat: event.repeat,
        defaultPrevented: event.defaultPrevented,
        blocked: modalOpen,
      })) return;
      event.preventDefault();
      current.advance();
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, []);

  const windowReady = !!snapshot && snapshot.roleId === currentId
    && (session.windowId === null || snapshot.windowId === session.windowId);
  const waitingMessages = snapshot?.loading && snapshot.messages.length === 0;
  const ambience = useStudyAmbience(!!role && windowReady && !waitingMessages && !snapshot?.loadError && stageLive, voice.playingId !== null);
  useConversationEntrance(paneRef, firstVisit, windowReady && !waitingMessages && !snapshot?.loadError);

  const heading = <h1 className="sr-only">{role ? `与 ${roleName} 的对话` : '对话'}</h1>;
  if (loading && !roles.length) {
    return <UiThemeScope theme="xiacheng" className="dialogue-host">{heading}<div className="dialogue-empty"><PaperSkeleton label="正在读取角色资料…"/></div></UiThemeScope>;
  }
  if (!currentId || !role) {
    return <UiThemeScope theme="xiacheng" className="dialogue-host">{heading}<div className="dialogue-empty">
      <p>{error || '还没有可对话的角色。'}</p>
      <div className="dialogue-empty-actions">{error
        ? <Button busy={retrying} onClick={onRetry}>重试</Button>
        : <>{roles.length === 0 && <Button variant="entry" onClick={onCreateRole}>创建角色</Button>}<Button variant="entry" onClick={onOpenRelations}>查看关系</Button></>}</div>
    </div></UiThemeScope>;
  }
  const renderLayout = (children: React.ReactNode) =>
    <div ref={pageRef} className="dialogue-page" data-theme={night ? 'night' : 'day'} data-motion={motion.reduced ? 'reduced' : 'full'}>
      {heading}
      <div className="dialogue-layout" data-layout={theater ? 'avg' : 'split'}>{children}</div>
      <div className="sr-only" aria-live="polite" aria-atomic="true">{announce}</div>
    </div>;
  if (!windowReady) {
    // 先铺好同尺寸的舞台和阅读区，实际窗口就绪前不借用其他窗口的立绘、消息或动作。
    return <UiThemeScope theme="xiacheng" motion={motion.reduced ? 'reduced' : 'full'} className="dialogue-host">
      {renderLayout(<>
        <ConversationStage inert theater={theater} actorKey={stageFrameScope}
          sources={{ backgroundUrl: sources.backgroundUrl }} snapshot={null} current={null} visibleScene={null}
          animateSprite={false} frameLoading live={false} cue={false} regenerating={false} />
        <section className="dialogue-pane" aria-label={`与 ${roleName} 的对话`} aria-busy="true">
          <div className="dialogue-chat-loading">{readRoles.current.has(currentId)
            ? <span role="status">正在打开对话窗口…</span> : <PaperSkeleton label="正在打开对话窗口…"/>}</div>
        </section>
      </>)}
    </UiThemeScope>;
  }
  if (snapshot.loadError) {
    return <UiThemeScope theme="xiacheng" className="dialogue-host">{heading}<div className="dialogue-empty">
      <p>{snapshot.loadError}</p>
      <div className="dialogue-empty-actions">
        <Button onClick={session.retry}>重试</Button>
      </div>
    </div></UiThemeScope>;
  }

  const connectionText = snapshot.connection === 'open'
    ? '已连接'
    : snapshot.connection === 'retrying'
      ? '正在重新连接'
      : snapshot.connection === 'closed'
        ? '连接已断开'
        : '正在连接';
  const recovery = (phone: boolean) => {
    if (snapshot.queueSync) return <div className="dialogue-wait-notice" role="status">
      {snapshot.queueSync === 'loading' ? '正在同步消息…' : <>
        <span>同步失败，草稿已保留。</span>
        <Button size="sm" onClick={session.retry}>重试同步</Button>
      </>}
    </div>;
    const wait = (snapshot.waitChannel === 'phone') === phone ? snapshot.waitReason : null;
    const rejected = phone ? snapshot.phoneRejected : snapshot.roleRejected;
    const stopped = roleActivity?.state === 'stopped' || rejected || wait === 'ROLE_STOPPED';
    const missing = setup?.hasChatBinding === false || wait === 'MODEL_MISSING' && !(stopped && setup?.hasChatBinding);
    if (!missing && (roleActivity?.state === 'stopping' || roleActivity?.state === 'checking')) {
      const status = roleActivity.state === 'stopping' ? '角色正在收尾。' : '正在确认角色状态…';
      return <div className="dialogue-wait-notice" role="status">
        <span>{status}{rejected ? '未发送，草稿已保留。' : wait ? '消息已接收。' : ''}</span>
      </div>;
    }
    if (!missing && !stopped && !wait) return null;
    const reason = wait && snapshot.waitKind === 'story' ? storyWaitText(wait)
      : wait === 'WINDOW_BLOCKED' ? '消息已接收，暂时无法继续。'
      : wait ? (phone ? '短信已收到，' : '消息已接收，') + (missing ? '设置模型后才能回复。' : '恢复活动后继续回复。')
      : rejected ? '未发送，草稿已保留。'
      : missing && setup?.disabledServiceId ? '对话模型服务已停用。'
      : missing && stopped ? '设置模型并恢复活动后，角色才能回复。'
      : missing && roleActivity?.state === 'active' ? '还未配置对话模型，可以先留言。'
      : missing ? '还未配置对话模型。'
      : '角色已停止活动。';
    const label = setup?.disabledServiceId ? '查看停用的服务' : setup?.hasEnabledModelService ? '选择对话模型' : '设置对话模型';
    return <div className="dialogue-wait-notice" role="status">
      <span>{reason}</span>
      {missing ? <Button variant="primary" size="sm" icon="tune" onClick={configureModel}>{label}</Button>
        : stopped ? <Button variant="primary" size="sm" busy={resuming} onClick={resumeRole}>恢复活动</Button>
        : <Button size="sm" onClick={() => session.retryWaiting()}>重试</Button>}
    </div>;
  };
  const currentWindowView = snapshot.windows.find(item => item.windowId === session.windowId);

  const feedback = <div className="dialogue-toast" hidden={!toast} role="status" data-error={toast?.error || undefined}
    onPointerEnter={() => window.clearTimeout(toastTimer.current)} onPointerLeave={restartToastTimer}
    onFocus={() => window.clearTimeout(toastTimer.current)} onBlur={restartToastTimer}>{toast?.message}</div>;
  return <UiThemeScope theme="xiacheng" motion={motion.reduced ? 'reduced' : 'full'} className="dialogue-host">
    {renderLayout(<>
        <ConversationStage inert={historyOpen} theater={theater} snapshot={snapshot} current={visibleStageRow} sources={sources}
          visibleScene={visibleScene} live={stageLive} cue={cue} characterFrame={stageCharacterFrame}
          speaking={session.speaking}
          actorKey={stageFrameScope} animateSprite={liveRowId === visibleStageRow?.id &&
            motionSegment.current === visibleStageRow?.segmentId && !performanceOpen}
          locationBackground={stageBackground ? {
            category: stageBackground.category,
            genericUrl: categoryScenes[stageBackground.category] ?? neutralScene,
            customUrl: stageBackground.assetId ? backgroundFrame?.url : undefined,
          } : undefined}
          backgroundPreloads={backgroundTargets.map(target => target.url)}
          frameLoading={waitingStageFrame}
          waitingOutfit={appearanceLoading || awaitingInitialOutfit}
          waitingText={appearanceLoading ? '正在读取外观…' : `${roleName} 正在换装，即将赶来…`}
          notice={snapshot.submission?.awaitingReceipt ? null : appearanceNotice} onConfigureAppearance={configureAppearance}
          onDismiss={dismissScene} onExpand={resizeScene} sceneExpanded={expanded !== null}
          canAdvance={!historyOpen && !phoneOpen && !expanded && !documentRow && (!!nextReadRow || revealing || Boolean(snapshot.canAdvance && !snapshot.awaiting))} onAdvance={advance}
          regenerating={!!visibleScene && (!!snapshot?.sceneRequests.has(visibleScene.messageId)
            || !!snapshot?.scenes.some(s => s.messageId === visibleScene.messageId && s.status === 'generating'))}
          sceneFailure={sceneState?.error?.reason} />
        <section ref={paneRef} className="dialogue-pane" inert={historyOpen} aria-hidden={historyOpen || undefined} aria-label={`与 ${roleName} 的对话`}>
        <div className="dialogue-pane-toolbar">
          {!theater && <span className="dialogue-kicker">单聊</span>}
          {(onReturnDesk || onReturnFeed || onResumeRoom) && <div className="dialogue-pane-switches">
          {!onReturnFeed && !onReturnDesk && onResumeRoom && <ControlButton className="dialogue-role-button" onClick={onResumeRoom}><Icon name="chev-left" size={15}/>返回群聊</ControlButton>}
          {onReturnDesk && <ControlButton className="dialogue-role-button" onClick={onReturnDesk}><Icon name="chev-left" size={15}/><span>返回扩展</span></ControlButton>}
          {onReturnFeed && <ControlButton className="dialogue-role-button" onClick={onReturnFeed}><Icon name="chev-left" size={15}/><span>返回动态</span></ControlButton>}
          </div>}
          <div className="dialogue-pane-actions">
            {task ? <ControlButton type="button" className="dialogue-task-cancel" aria-label={taskCancelLabel(task)} title={taskCancelTitle(task)} onClick={() => setCancelOpen(true)}>
              <Icon name="close" size={14} /><span>{taskCancelLabel(task)}</span>
            </ControlButton> : null}
            <span className="dialogue-connection" data-state={snapshot.loading ? 'loading' : snapshot.connection} role="status" aria-label={snapshot.loading ? '读取中' : connectionText} title={snapshot.loading ? '读取中' : connectionText}><span className="dialogue-connection-label">{snapshot.loading ? '读取中' : connectionText}</span></span>
            <ControlButton ref={sceneStateButton} className="dialogue-pane-icon" aria-label="场景记录" title="场景记录" onClick={() => setSceneStateOpen(true)}><Icon name="notebook"/><span>场景</span></ControlButton>
            <ControlButton className="dialogue-pane-icon" aria-label="演出设置" title="演出设置" onClick={() => { setSettingsError(''); setPerformanceOpen(true); }}><Icon name="tune"/><span>演出</span></ControlButton>
            {!snapshot.loading && !snapshot.loadError && (snapshot.connection === 'closed' || snapshot.connection === 'retrying') &&
              <IconButton className="dialogue-pane-icon" variant={theater ? 'ghost' : 'default'} icon="refresh" label="重试实时连接" onClick={session.retry} />}
            <span className="dialogue-phone-trigger">
              <ControlButton className="dialogue-pane-icon" title="手机短信" aria-label={phoneUnread ? `手机（${phoneUnread} 条未读）` : '手机'}
                onClick={event => { event.currentTarget.focus(); setPhoneOpen(true); void session.loadPhoneHistory(); }} aria-haspopup="dialog" aria-expanded={phoneOpen}><Icon name="phone"/><span>短信</span></ControlButton>
              {phoneUnread > 0 && <span className="dialogue-phone-unread" aria-hidden="true">{Math.min(phoneUnread, 99)}</span>}
            </span>
            <ControlButton ref={historyButton} className="dialogue-pane-icon dialogue-history-button" title="历史消息" aria-label="历史消息" aria-expanded={historyOpen} onClick={toggleHistory}><Icon name="history"/><span>历史</span></ControlButton>
          </div>
        </div>
          {!historyOpen && feedback}
          <div className="dialogue-chat-wrap">
            {waitingMessages
              ? <div className="dialogue-chat-loading">{readWindows.current.has(readKey)
                  ? <span role="status">正在读取消息…</span> : <PaperSkeleton label="正在读取消息…"/>}</div>
              : <ChatPane key={`${currentId}:${session.windowId}`}
                  facts={{
                    snapshot, recovery: recovery(false), awaitingReplyIds, roleName, openingGreetings: roleStageCard?.greetings, openingStages: roleStageCard?.stages,
                  }}
                  draftInput={windowDraft.input} capture={composerCapture}
                  initial={!restored.current && back?.windowId === session.windowId ? back?.composer : undefined}
                  selection={{ replyTarget, onReplyTarget: chooseReplyTarget, replySettled, onDismissReplySettled: () => setReplySettled(false) }}
                  actions={{
                    onSend: send, onStoryContinue: session.storyContinue, onTyping: session.noteTyping,
                    onConfigureModel: configureModel, onConfigureImage: configureImage,
                    onRetryFailedReply: () => { session.retryFailedReply(); }, onRetryStoryContinue: () => { session.retryStoryContinue(); },
                    onEditMessage: editMessage, onDeleteMessage: deleteMessage, onRegenerateMessage: regenerateMessage,
                    onSwitchOpeningGreeting: session.putOpeningGreeting,
                  }}
                  reading={{
                    liveRowId, location, dateNotice, follow, hasNew, onLatest,
                    onScrollFollow(next, rowId) {
                      setLocation(!next && rowId != null ? { rowId, sequence: ++locationSequence.current, fromHistory: false, scrollAnchor: true } : null);
                      setFollow(next);
                      if (next) { setHasNew(false); setHistoryLock(false); }
                    },
                    onLocateMessage: messageId => void locateMessage(messageId), onLoadOlder: session.loadOlder,
                    onAdvance: advance, onAdvanceAll: advanceAll,
                  }}
                  playback={{
                    theater, theaterRowId: readingRow?.id, onReplayNext: nextReadRow ? advance : undefined,
                    onSkipRead: nextReadRow && readRows.current.get(nextReadRow.id) === rowContent(nextReadRow) ? skipRead : undefined,
                    reveal: revealing ? reading : null, onDocument: row => { voice.cancelPending(); setDocumentRow(row); },
                    pendingVoiceId: voice.pendingId, playingId: voice.playingId, voiceUnavailable: voice.unavailableReason,
                    onSpeaker(row) {
                      if (voice.playingId === row.id) voice.stop();
                      else if (voice.pendingId === row.id) voice.cancelPending();
                      else voice.play(row);
                    },
                    onGenerateScene: beginSceneGeneration, onRetryScene: (messageId, mode) => session.requestScene(messageId, mode),
                    onRegenerateScene: image => setRegenerateModal({
                      scene: image, prompt: image.prompt ?? image.planDescription ?? '', negativePrompt: image.negativePrompt,
                    }),
                    onOpenScene: toggleScene, activeSceneMessageId: visibleScene?.messageId ?? null, precheckingSceneIds: precheckingScenes,
                  }} />}
          </div>
        </section>
        <HistoryPanel roleId={currentId} windowId={session.windowId ?? ''} before={snapshot.historyBefore}
            onLocateRemote={locateMessage} onSpeaker={theater ? row => voice.play(row) : undefined} open={historyOpen} feedback={historyOpen ? feedback : null} messages={snapshot.historyMessages} detachedMessages={snapshot.detachedMessages}
            roleName={roleName} story={snapshot.dialogueMode === 'story'}
            loading={snapshot.historyLoading} complete={snapshot.historyComplete} error={snapshot.historyError}
            openerRef={historyButton}
            sources={<>
              <Button size="sm" variant="ghost" icon="phone" onClick={() => {
                toggleHistory();
                setPhoneOpen(true);
                void session.loadPhoneHistory();
              }}>查找短信</Button>
              <ArchivedMessages key={currentId} roleId={currentId} roleName={roleName}
                items={snapshot.windows.filter(item => item.windowId !== mainWindow)}/>
            </>}
            onLoadEarlier={() => void session.loadHistory()} onLocate={locate}
            onClose={toggleHistory} />
    </>)}

    <PhoneChat windowId={session.windowId ?? ''} before={snapshot.phoneBefore} key={`${currentId}:${session.windowId}`} open={phoneOpen} roleId={currentId} roleName={roleName}
      recovery={recovery(true)} capture={phoneCapture} initial={!restored.current && back?.windowId === session.windowId ? back?.phone : undefined}
      rows={phoneRows} submissionBlocked={snapshot.submissionBlocked} pending={snapshot.phonePending === true} failed={snapshot.phoneFailed === true} liveText={snapshot.phoneLiveText}
      hasOlder={snapshot.phoneHasOlder === true} loadingOlder={snapshot.phoneLoadingOlder === true}
      historyError={snapshot.phoneHistoryError} errorText={snapshot.phoneError ?? undefined}
      targetMessageId={phoneTarget} onTargetHandled={() => setPhoneTarget(null)} onLocate={messageId => void locateMessage(messageId)}
      onTyping={session.noteTyping} onClose={() => { setPhoneTarget(null); setPhoneOpen(false); }} onOlder={() => void session.loadPhoneHistory(true)} onRetry={() => { session.retryFailedReply(); }}
      onRead={markPhoneRead}
      onSend={(text, attachments, references, receipt) => session.send(text, undefined, null, attachments, references, 'phone', undefined, receipt)} />
    <Modal open={expanded !== null} animate={false} title={<span className="sr-only">过场图</span>}
      className="dialogue-scene-expanded" backdropClassName={theater ? "dialogue-scene-overlay dialogue-theater-pure" : "dialogue-scene-overlay"}
      onClose={() => resizeScene(null)}>
      {expanded?.image.assetUrl && <img className="dialogue-scene-expanded-art" onClick={theater ? () => resizeScene(null) : undefined} src={expanded.image.assetUrl} alt="过场图原画" />}
    </Modal>

    <Modal open={documentRow !== null} title="阅读文档" onClose={() => setDocumentRow(null)}>
      {documentRow && <div className="dialogue-document-reader"><ReplyContent row={documentRow} /></div>}
    </Modal>
    <Modal open={cancelOpen} title={taskCancelLabel(task) || '取消任务'} onClose={() => setCancelOpen(false)} description={task ? taskCancelTitle(task) : ''}>
      <div className="dialogue-cancel-task">
        <p>取消会结束当前任务并保留已保存的进度笔记和工具结果，如需继续请重新提出请求。</p>
        <div className="dialogue-cancel-task-actions">
          <Button variant="danger" busy={cancelBusy} onClick={() => void cancelRunningTask()}>确认取消任务</Button>
          <Button onClick={() => setCancelOpen(false)}>继续办理</Button>
        </div>
      </div>
    </Modal>

    <Modal open={performanceOpen} title="演出设置" onClose={() => setPerformanceOpen(false)}>
      <div className="dialogue-settings-options">
        <h3>画面与播放</h3>
        <SettingRow label="现场布局" hint={theater ? '立绘铺满舞台，台词在下方逐句显示。' : '左侧看角色，右侧连续阅读对话。'}><Select aria-label="现场布局" value={theater ? 'avg' : 'split'}
          onChange={event => { const next = event.target.value === 'avg'; setTheater(next); savePreference('avg', next); }}>
          <option value="split">书页对白</option><option value="avg">传统 AVG 剧场</option>
        </Select></SettingRow>
        <div className="dialogue-play-options" role="group" aria-label="显示与播放">
          <Switch layout="trailing" hideValue label="隐藏底部导航栏" checked={hideDock} onCheckedChange={onHideDockChange} />
          <Switch layout="trailing" hideValue label="自动播放新台词" checked={voiceAuto} onCheckedChange={next => {
            setVoiceAuto(next); savePreference('voice', next);
            if (!next) voice.cancelPending();
          }} />
          {snapshot?.sceneImagesAvailable && <Switch layout="trailing" hideValue label="自动展示过场图" checked={sceneAuto} onCheckedChange={next => {
            setSceneAuto(next); savePreference('scene', next);
          }} />}
        </div>
        {ambience}
        <h3>当前对话</h3>
        <SettingRow label="对话角色">
          <Select truncateLabel aria-label="切换对话角色" title={roleName} value={currentId}
            onChange={event => onDirect(event.target.value)}>
            {roles.filter(item => item.status === 'ready' || item.roleId === currentId).map(item =>
              <option key={item.roleId} value={item.roleId}>{item.displayName}</option>)}
          </Select>
        </SettingRow>
        {snapshot && <ArchivedMessages key={currentId} roleId={currentId} roleName={roleName}
          items={snapshot.windows.filter(item => item.windowId !== mainWindow)}/>}
        <DialoguePresetSettings
          open={performanceOpen}
          roleId={currentId}
          windowView={currentWindowView}
          busy={windowSettingsBusy}
          apply={applyWindowSettings}
          onConfigureDialoguePreset={() => {
            setPerformanceOpen(false);
            remember();
            onConfigureDialoguePreset?.();
          }}
        />
        {settingsError ? <p className="dialogue-reply-error" role="status">{settingsError}</p> : null}
      </div>
    </Modal>

    <SceneStateModal
      roleId={role && !role.isBuiltin ? currentId : undefined}
      open={sceneStateOpen}
      onClose={() => setSceneStateOpen(false)}
      source={sceneStateButton.current}
      generating={snapshot.activeId !== null}
      windowId={session.windowId}
      revision={session.sceneStateRevision}
      outfits={outfits}
      loadSceneState={session.loadSceneState}
      saveSceneState={session.saveSceneState}
      resetSceneState={session.resetSceneState}
      saveWindowStage={session.saveWindowStage}
      onConfigureDialoguePreset={onConfigureDialoguePreset ? () => {
        setSceneStateOpen(false);
        remember();
        onConfigureDialoguePreset(true);
      } : undefined}
    />

    <Modal open={regenerateModal !== null} title="重新生成过场图" className="dialogue-regenerate-modal"
      description="可编辑正负向提示词直接重画，也可重新规划正向词。负向词用于本次重画。"
      onClose={() => setRegenerateModal(null)}>
      {regenerateModal ? <div className="ui-modal-content dialogue-regenerate-body">
        {regenerateModal.scene.assetUrl && <img className="dialogue-regenerate-preview" src={regenerateModal.scene.assetUrl} alt="当前过场图" />}
        <Field label="上一次正向提示词" hint="支持直接增删改下方的完整提示词内容"
          error={!regenerateModal.prompt.trim() ? '请先输入正向提示词，或选择重新调用模型生成。' : undefined}>
          <Textarea rows={6} maxLength={64_000} value={regenerateModal.prompt}
            onChange={event => {
              const nextPrompt = event.target.value;
              setRegenerateModal(current => current ? { ...current, prompt: nextPrompt } : null);
            }} />
        </Field>
        <Field label="负向提示词" hint={regenerateModal.scene.negativePromptSource === 'snapshot'
          ? '已载入上次生成使用的负向词，可以清空。'
          : regenerateModal.scene.negativePromptSource === 'role' ? '已载入当前角色配置，可以清空。' : '填写后用于本次重画。'}>
          <Textarea rows={3} maxLength={2000} value={regenerateModal.negativePrompt ?? ''}
            onChange={event => {
              const negativePrompt = event.target.value;
              setRegenerateModal(current => current ? { ...current, negativePrompt } : null);
            }} />
        </Field>
        <div className="dialogue-regenerate-actions">
          <CancelButton onClick={() => setRegenerateModal(null)} />
          <Button onClick={() => submitRegenerate('model')}>重新调用模型生成</Button>
          <Button variant="primary" disabled={!regenerateModal.prompt.trim()} onClick={() => submitRegenerate('prompt')}>使用当前提示词生成</Button>
        </div>
      </div> : null}
    </Modal>
  </UiThemeScope>;

  function submitRegenerate(mode: 'prompt' | 'model') {
    if (!regenerateModal) return;
    const { scene: target, prompt, negativePrompt } = regenerateModal;
    const trimmedPrompt = prompt.trim();
    if (mode === 'prompt' && !trimmedPrompt) return;
    setDismissed(current => {
      const targetIds = new Set(
        (snapshot?.scenes ?? [target])
          .filter(item => item.messageId === target.messageId)
          .map(item => item.id),
      );
      const next = [...current].filter(id => !targetIds.has(id));
      return next.length === current.size ? current : new Set(next);
    });
    setScenePreview(target);
    session.requestScene(
      target.messageId,
      target.mode,
      {
        ...(mode === 'prompt' ? { prompt: trimmedPrompt } : {}),
        ...(negativePrompt === undefined ? {} : { negativePrompt }),
      },
    );
    setRegenerateModal(null);
  }

  /**
   * 首次点击生成图标（DL-228 修订 DL-189）：先读取该轮可用图层，默认直接按「人物与背景」生成，
   * 仅当其不可用时自动回退「只换背景」，无可用图层则就地提示。
   */
  function beginSceneGeneration(messageId: string) {
    if (!messageId) return;
    const targetRole = currentId;
    const targetWindow = session.windowId;
    if (!targetRole || !targetWindow) return;
    if (scenePrecheck.current.has(messageId)) return;
    const token = ++scenePrecheckSeq.current;
    scenePrecheck.current.set(messageId, token);
    setPrecheckingScenes(current => current.has(messageId) ? current : new Set([...current, messageId]));
    const scopeVersion = sceneOptionsScope.current;
    const scope = { roleId: targetRole, windowId: targetWindow };
    const stale = () => scopeVersion !== sceneOptionsScope.current
      || activeScope.current.roleId !== scope.roleId
      || activeScope.current.windowId !== scope.windowId;
    void api<SceneImageOptionsView>(`/v1/roles/${encodeURIComponent(targetRole)}/windows/${encodeURIComponent(targetWindow)}/messages/${encodeURIComponent(messageId)}/scene-image-options`)
      .then(options => {
        if (stale()) return;
        const action = chooseInitialSceneAction(options?.layers);
        if (action.kind === 'none') {
          session.sceneUnavailable(messageId, options?.reason || '还没有可用的生图方式。');
          return;
        }
        session.requestScene(messageId, action.mode);
      })
      .catch(error => {
        if (!stale()) showToast(errorText(error));
      })
      .finally(() => {
        if (scenePrecheck.current.get(messageId) === token) {
          scenePrecheck.current.delete(messageId);
          setPrecheckingScenes(current => {
            if (!current.has(messageId)) return current;
            const next = new Set(current);
            next.delete(messageId);
            return next;
          });
        }
      });
  }
}
