import { version as desktopVersion } from '../../../package.json';
import { describeCapabilities } from '../components/model/model-catalog';
import { errorText } from '../lib/error-text';
import { ExtensionCreate } from '../components/config/ExtensionImport';
import { Activity, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { api } from '../api';
import type { RoleDetail, RoleListItem } from '../types';
import { readShareNotifications, saveShareNotifications } from '../conversation/share-notice';
import { Button, ControlButton, Field, Icon, Input, LiveAnnouncer, LoadingNote, Select, StatusDot, Switch, readMotionTime, readMotionValue, useConfirm, useMotionPolicy } from '../ui';
import { readMotionPx, type MotionPreference } from '../ui/motion';
import { wardrobeCover } from '../outfit-display';
import { RolePortrait } from '../components/RolePortrait';
import { SheetProvider, type SheetContextValue } from '../components/config/sheet/sheet-context';
import { WriteProvider, WriteResultNotice, useWrite } from '../components/config/write-runner';
import { useRoleActivity } from '../activity/role-activity';
import { MediaGroup } from '../components/config/MediaSheet';
import {
  ServiceCatalogList,
  ServiceDetailBar,
  serviceHost,
  serviceMaintenanceOf,
  serviceProbeNotice,
  serviceStatus,
  serviceWriteFailure,
  type ServiceIndexEntry,
  type ServiceKind,
} from '../components/config/ServiceParts';
import { sweepSavedElement } from '../components/config/sheet/save-feedback';
import { T6, T7, T10, T16, T26, T32 } from '../components/config/config-texts';
import { COMMAND_MCP_RISK, isCommandMcp } from '../components/config/extension-import';
import { clearVoiceProbeCache, voiceServiceCacheKey } from '../components/voice/voice-cache';
import { clearImageModelCache, imageServiceCacheKey } from '../components/image/image-cache';
import {
  applyWorkspaceNavigationIntent,
  clearPendingRestore,
  computeActiveLocalAnchor,
  createInitialWorkbenchCatalogState,
  enterSectionList,
  getListSnapshot,
  openServiceDetail,
  pickRestoredRowId,
  removeServiceFromWorkbench,
  resolvePendingServiceTarget,
  returnToList,
  switchServiceInDetail,
  switchServiceKind,
  updateListSearch,
} from '../components/config/settings-workbench-nav';
import { VoiceServiceCreate, VoiceServiceDetail } from '../components/voice/VoiceServiceEditor';
import { ImageServiceCreate, ImageServiceDetail, type ImageService } from '../components/image/ImageServiceEditor';
import { type VoiceServiceItem } from '../voice-config';
import { ModelNamePicker } from '../components/model/ModelNamePicker';
import { SecretInput } from '../components/model/SecretInput';
import { useModelProbe, type ModelProbeTarget } from '../components/model/use-model-probe';
import {
  defaultModelBaseUrl,
  hasVertexSafety,
  modelConnectionFields,
  modelCredentialScope,
  modelPresets,
  resolveModelBaseUrlOnProtocolChange,
  type VertexSafetyLevel,
} from '../components/model/model-picker';
import { providerCacheKey, writeModelCache } from '../components/model/model-cache';
import { savedImageModelOf } from '../image-config';
import { useThemePreset } from '../ui/presets';
import { ConfigThemeTransition } from '../ui/config-theme-transition';
import { TransferContext } from '../components/config/RoleTransferModal';
import { useRoleDirectory } from '../components/config/use-role-directory';
import { UserProfileSettings } from '../components/config/UserProfileSettings';
import { useSettingsDrafts } from '../components/config/use-settings-drafts';
import { canRestoreConfigFocus } from '../components/config/restore-focus';
import { NetworkProxyGroup } from '../components/config/NetworkProxyGroup';
import { MobileDevicesGroup } from '../components/config/MobileDevicesGroup';
import { MemoryEmbeddingGroup } from '../components/config/MemoryEmbeddingGroup';
import { distinguishRoles } from '../components/config/role-labels';
import { SettingsFinder } from '../components/config/SettingsFinder';
import { isOrdinaryResource } from '../components/config/engineering-settings';
import {
  PausedRolesFooter,
  NewModelSheet,
  SettingsRefresh,
  ModelConnectionInputs,
  modelAdapterLabel,
  useModelAddress,
  savedModelNameOf,
  roleDisplayName,
  roleSections,
  settingSections,
  LOCAL_ANCHORS,
  type ConfigNavigationGuard,
  type EditorRequest,
  type OpenSettingsOptions,
  type Resource,
  type RoleDirty,
  type RoleSection,
  type SettingsSection,
  type WorkspaceRequest,
} from '../components/config/settings-shared';
import { RoleEditor } from '../components/config/role/RoleEditor';
import { RoleFooterIdentity, RoleStatusCards, WorkspaceSheets } from '../components/config/RoleStatusSection';
import { ResourceDetail } from '../components/config/ResourceDetailSection';

export type { ConfigNavigationGuard, SettingsSection, WorkspaceRequest };

function suggestedServiceName(adapter: string, address: string): string {
  try {
    const host = new URL(address).host;
    return (address === defaultModelBaseUrl(adapter) ? modelAdapterLabel(adapter) : host).slice(0, 200);
  } catch { return ''; }
}

const TokenUsageSection = lazy(() => import('../components/config/TokenUsageSection').then(m => ({ default: m.TokenUsageSection })));
const EngineeringSection = lazy(() => import('../components/config/EngineeringSection').then(m => ({ default: m.EngineeringSection })));

type Props = { onOpenChat: (roleId: string) => void; page: string; roles: RoleListItem[]; currentId: string; roleListError: string; retryingRoles: boolean; onRetryRoles: () => void; onRoleDeleted: (id: string) => void; onRefresh: () => Promise<void>; onNavigate: (page: string) => void; navigationGuard?: MutableRefObject<ConfigNavigationGuard | null>; footerLeft?: HTMLElement | null; footerRight?: HTMLElement | null; workspaceRequest?: (WorkspaceRequest & { key: number }) | null; onConfigureResource: (roleId: string, resourceId: string) => void; onWorkspaceRequestHandled?: (key: number) => void };

/** 两页常驻以保留跨页草稿；编辑对象绝不隐式改变当前角色（DL-147）。 */
export function SettingsWorkspace({ onOpenChat, page, roles, currentId, roleListError, retryingRoles, onRetryRoles, onRoleDeleted, onRefresh, onNavigate, navigationGuard, footerLeft, footerRight, workspaceRequest, onConfigureResource, onWorkspaceRequestHandled }: Props) {
  const motion = useMotionPolicy();
  const confirm = useConfirm();
  const { preset } = useThemePreset();
  const [editId, setEditId] = useState('');
  const [visited, setVisited] = useState<string[]>([]);
  const [roleSection, setRoleSection] = useState<RoleSection>('profile');
  // 纸笺状态在 Provider 内，页签在工作区层：用控制器引用跨层读取（仅用于切换前的关闭规则）。
  const sheetController = useRef<SheetContextValue | null>(null);
  const [stagePreview, setStagePreview] = useState<{ roleId: string; assetId: string | null } | null>(null);
  // 切换编辑对象时先清空立绘框上方的服饰名，等新角色读取完成再填。
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('model');
  const [allResources, setResources] = useState<Resource[]>([]);
  const resources = useMemo(() => allResources.filter(isOrdinaryResource), [allResources]);
  const [removedResources, setRemovedResources] = useState<string[]>([]);
  const [resourceError, setResourceError] = useState('');
  // 活动快照由 App 层的 RoleActivityProvider 统一维护，本页只订阅与触发刷新。
  const { activities, error: activityError, ready: activityReady, refreshing: activityRefreshing, refresh: refreshActivities, apply: applyActivity } = useRoleActivity();
  const handledWorkspaceKey = useRef<number | null>(null);
  // 「去角色配置启用」需等目标角色与扩展分区提交、资源目录就绪后再开纸笺：
  // 同一副作用里 setEditId/setRoleSection 尚未提交或 resources 还没加载时直接 open 会落空。
  const [pendingExt, setPendingExt] = useState<{ key: number; roleId: string; resourceId?: string } | null>(null);
  const switchRef = useRef<HTMLButtonElement | HTMLSelectElement>(null);
  const roleFocus = useRef<string | null>(null);
  // 新建角色纸笺的入口：设置页创建后留在列表，页脚入口创建后切到角色配置（DL-205）。
  const createOrigin = useRef<'settings' | 'role' | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const localNavRef = useRef<HTMLElement>(null);
  const localPageRef = useRef<HTMLDivElement>(null);
  const sectionAnimations = useRef<Animation[]>([]);
  const sectionSequence = useRef(0);
  const navIntentSeq = useRef(10000);
  // 分区／页面切换后的焦点接管：纸笺关闭（R12-1）与「角色配置 → 设置」跳转共用同一落点，
  // 双帧等目标分区标题渲染完成；标题均带 tabIndex={-1}，可直接接收焦点。
  const focusSectionHeading = () => {
    const content = contentRef.current;
    if (!content) return;
    // 分区用 hidden 切换，只聚焦当前可见的标题。
    const heading = [...content.querySelectorAll<HTMLElement>('h2')].find(item => item.offsetParent !== null);
    heading?.focus({ preventScroll: true });
  };
  const focusSectionHeadingSoon = (sequence?: number) => {
    const previous = document.activeElement;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if ((sequence === undefined || sequence === sectionSequence.current) &&
          !sheetController.current?.sheet && canRestoreConfigFocus(previous)) focusSectionHeading();
    }));
  };
  const [workbenchState, setWorkbenchState] = useState(createInitialWorkbenchCatalogState);
  const [inlineToggleBusyId, setInlineToggleBusyId] = useState<string | null>(null);
  const [modelKind, setModelKind] = useState<'model' | 'voice' | 'image'>('model');
  const selectedResource = workbenchState.mode === 'detail' ? workbenchState.selectedId : '';
  const [voiceServices, setVoiceServices] = useState<VoiceServiceItem[]>([]);
  const [voiceServiceError, setVoiceServiceError] = useState('');
  const [newVoiceService, setNewVoiceService] = useState(false);
  const [catalogReady, setCatalogReady] = useState({ resources: false, voice: false, image: false });
  const [desktop, setDesktop] = useState({ version: desktopVersion, canOpenLogs: false });
  const [logsError, setLogsError] = useState('');
  const [shareNotifications, setShareNotifications] = useState(readShareNotifications);
  const [localAnchor, setLocalAnchor] = useState('appearance');
  const [returnFromSettings, setReturnFromSettings] = useState<'extensions' | 'conversation' | 'role-config' | 'story' | null>(null);
  const [roleOrigin, setRoleOrigin] = useState<'conversation' | 'extensions' | null>(null);
  const [editorRequest, setEditorRequest] = useState<EditorRequest | null>(null);
  const serviceSource = useRef<{ source: EditorRequest | 'engineering' | 'embedding'; direct: boolean } | null>(null);
  const [requestScene, setRequestScene] = useState(false);
  const [statusTarget, setStatusTarget] = useState('');
  const [createdId, setCreatedId] = useState('');
  const [returnTool, setReturnTool] = useState('');
  const [engineeringSource, setEngineeringSource] = useState('');
  const [focusEmbedding, setFocusEmbedding] = useState(false);
  const [pendingPrice, setPendingPrice] = useState('');
  const [returnUsage, setReturnUsage] = useState(false);
  const mobileVisible = page === 'settings' && settingsSection === 'mobile';
  const [mobileVisited, setMobileVisited] = useState(false);
  useEffect(() => { if (mobileVisible) setMobileVisited(true); }, [mobileVisible]);
  const localVisible = page === 'settings' && settingsSection === 'local';
  const anchorLock = useRef<{ top: number; moving: boolean } | null>(null);
  useEffect(() => {
    if (!localVisible || !window.nowadaysDesk?.desktopInfo) return;
    let active = true;
    setLogsError('');
    void window.nowadaysDesk.desktopInfo().then(info => { if (active) setDesktop(info); })
      .catch(() => { if (active) setDesktop({ version: desktopVersion, canOpenLogs: false }); });
    return () => { active = false; };
  }, [localVisible]);
  const localNavHeight = () => Math.ceil(localNavRef.current?.getBoundingClientRect().height ?? 0);
  const goLocal = (id: string, options?: { smooth?: boolean }) => {
    const host = contentRef.current;
    const group = document.getElementById('config-local-' + id);
    if (!host || !group) return;
    const navOffset = localNavHeight();
    const targetTop = id === 'appearance' ? 0 : Math.max(0, host.scrollTop + group.getBoundingClientRect().top - host.getBoundingClientRect().top - navOffset);
    const useSmooth = Boolean(options?.smooth && !motion.reduced && typeof host.scrollTo === 'function');
    // 末尾分组可能无法滚到吸顶栏下。以实际可达位置为准，滚动途中保留刚点击的分组。
    const top = Math.min(targetTop, Math.max(0, host.scrollHeight - host.clientHeight));
    anchorLock.current = { top, moving: useSmooth && Math.abs(host.scrollTop - top) >= 2 };
    if (useSmooth) host.scrollTo({ top, behavior: 'smooth' });
    else host.scrollTop = top;
    setLocalAnchor(id);
    // 只横向滚动吸顶栏，避免按钮的 scrollIntoView 取消正文刚启动的平滑滚动。
    const activeAnchor = localNavRef.current?.querySelector<HTMLElement>(`[data-local-anchor="${id}"]`);
    const reveal = { block: 'nearest', inline: 'nearest', container: 'nearest' } as const;
    activeAnchor?.scrollIntoView(reveal);
  };
  useLayoutEffect(() => {
    if (!localVisible) return;
    const pageEl = localPageRef.current;
    const navEl = localNavRef.current;
    if (!pageEl || !navEl) return;
    const updateOffset = () => {
      pageEl.style.setProperty('--local-nav-offset', `${Math.ceil(navEl.getBoundingClientRect().height) + 12}px`);
    };
    updateOffset();
    const observer = new ResizeObserver(updateOffset);
    observer.observe(navEl);
    return () => observer.disconnect();
  }, [localVisible]);
  useLayoutEffect(() => {
    if (!localVisible) return;
    const host = contentRef.current;
    if (!host) return;
    goLocal(localAnchor);
    const sync = () => {
      if (anchorLock.current) {
        if (Math.abs(anchorLock.current.top - host.scrollTop) < 2) {
          anchorLock.current.moving = false;
          return;
        }
        if (anchorLock.current.moving) return;
      }
      anchorLock.current = null;
      const line = host.getBoundingClientRect().top + localNavHeight() + 24;
      const groups = [...host.querySelectorAll<HTMLElement>('.config-local-page .config-grp[id]')].map(group => ({
        id: group.id.replace('config-local-', ''),
        top: group.getBoundingClientRect().top,
      }));
      setLocalAnchor(computeActiveLocalAnchor(groups, line, { top: host.scrollTop, clientHeight: host.clientHeight, scrollHeight: host.scrollHeight }));
    };
    const release = () => { anchorLock.current = null; };
    const finish = () => { if (anchorLock.current) anchorLock.current.moving = false; };
    const inputs = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
    inputs.forEach(name => host.addEventListener(name, release, { passive: true }));
    host.addEventListener('scrollend', finish);
    host.addEventListener('scroll', sync);
    return () => {
      inputs.forEach(name => host.removeEventListener(name, release));
      host.removeEventListener('scrollend', finish);
      host.removeEventListener('scroll', sync);
    };
  }, [localVisible]);
  const [catalogTests, setCatalogTests] = useState<Record<string, boolean | null>>({});
  const rememberTest = (id: string, next: boolean | null) => setCatalogTests(previous => previous[id] === next ? previous : { ...previous, [id]: next });
  const droppedSkill = useRef<File[] | undefined>(undefined);
  const addTrigger = useRef<HTMLElement | null>(null);
  const catalogFocus = useRef<{ id: string; sweep: boolean } | null>(null);
  const [voiceServiceVersion, setVoiceServiceVersion] = useState(0);
  const [voiceServiceEpochs, setVoiceServiceEpochs] = useState<Record<string, number>>({});
  const bumpVoiceServiceEpoch = (serviceId?: string) => {
    if (!serviceId) return;
    setVoiceServiceEpochs(previous => ({ ...previous, [serviceId]: (previous[serviceId] ?? 0) + 1 }));
  };
  const [imageServices, setImageServices] = useState<ImageService[]>([]);
  const [imageServiceError, setImageServiceError] = useState('');
  const [newModel, setNewModel] = useState(false);
  const [newImageService, setNewImageService] = useState(false);
  const [imageServiceVersion, setImageServiceVersion] = useState(0);
  const [imageServiceEpochs, setImageServiceEpochs] = useState<Record<string, number>>({});
  const bumpImageServiceEpoch = (serviceId?: string) => {
    if (!serviceId) return;
    setImageServiceEpochs(previous => ({ ...previous, [serviceId]: (previous[serviceId] ?? 0) + 1 }));
  };
  const [newExtension, setNewExtension] = useState<'mcp' | 'skill' | null>(null);
  const [manualName, setModelName] = useState<string | null>(null);
  const [newModelName, setNewModelName] = useState('');
  const [modelSafety, setModelSafety] = useState<VertexSafetyLevel>('default');
  const newAddress = useModelAddress('');
  const { url: modelUrl, setAddress: setModelUrl } = newAddress;
  const [modelAdapter, setModelAdapter] = useState('openai-chat');
  // 服务名称随地址预填；手动改过后不再覆盖，包括有意清空的情况。
  const modelName = manualName ?? suggestedServiceName(modelAdapter, modelUrl);
  const [modelSecret, setModelSecret] = useState('');
  const [showNewSecret, setShowNewSecret] = useState(false);
  const [modelBusy, setModelBusy] = useState(false);
  const [modelError, setModelError] = useState('');
  // DL-205：新建模型纸笺显式提交后才在字段内标错。
  const [newModelErrors, setNewModelErrors] = useState(false);
  const [newModelProbePrompt, setNewModelProbePrompt] = useState<ReturnType<typeof serviceProbeNotice>>(null);
  const writeController = useRef<ReturnType<typeof useWrite> | null>(null);
  const draftState = useSettingsDrafts(navigationGuard, sheetController, writeController, focusSectionHeadingSoon);
  const {
    drafts, setDrafts, roleDirty, profileCounts, updateEditorState,
    embeddingDraft, setEmbeddingDraft, embeddingSaving, setEmbeddingSaving,
    proxyDraft, setProxyDraft, proxySaving, setProxySaving, pendingSwitch, setPendingSwitch,
  } = draftState;
  const newModelProbe = useModelProbe(`${modelAdapter}|${modelUrl}|${modelSafety}|${newAddress.manualExpress}|${modelSecret}`);
  const changeNewModelAdapter = (next: string) => {
    const url = resolveModelBaseUrlOnProtocolChange(modelUrl, next, modelAdapter);
    if (modelCredentialScope(next, url) !== modelCredentialScope(modelAdapter, modelUrl)) {
      setModelSecret('');
      setShowNewSecret(false);
    }
    setModelAdapter(next);
    setModelUrl(url);
    newModelProbe.reset();
  };
  const restoreServiceSource = (afterCreation = false, binding?: EditorRequest['binding'], createdServiceId?: string) => {
    // 从目录手动新建时仍留在服务详情，仅直接唤起的新增表单自动返回。
    if (afterCreation && !serviceSource.current?.direct) return false;
    const source = serviceSource.current?.source;
    serviceSource.current = null;
    if (!source) return false;
    if (source === 'engineering') {
      setEngineeringSource(binding?.resourceId ?? '');
      setSettingsSection('engineering');
      focusSectionHeadingSoon();
    } else if (source === 'embedding') {
      if (binding) setEmbeddingDraft(previous => previous && ({ ...previous, resourceId: binding.resourceId }));
      setFocusEmbedding(true);
      setSettingsSection('embedding');
    } else if (roles.some(role => role.roleId === source.roleId)) {
      setEditId(source.roleId);
      setRoleSection('models');
      setEditorRequest({ ...source, binding, returned: true, createdServiceId });
      onNavigate('role-config');
    } else return false;
    return true;
  };
  const closeNewModelDraft = () => {
    setNewModel(false);
    setModelName(null);
    setModelAdapter('openai-chat');
    setModelSafety('default');
    setModelUrl('');
    setModelSecret('');
    setShowNewSecret(false);
    setNewModelName('');
    setModelError('');
    setNewModelErrors(false);
    newModelProbe.reset();
  };
  const [refreshVersion, setRefreshVersion] = useState(0);
  const roleActive = page === 'role-config';
  const settingsActive = page === 'settings';
  const directory = useRoleDirectory(settingsActive && settingsSection === 'roles', roles, refreshVersion);
  const newModelVisible = settingsActive && settingsSection === 'model' && modelKind === 'model' && newModel;
  const viewRef = useRef({ roleActive, settingsActive, settingsSection, newModel, newExtension, editId });
  viewRef.current = { roleActive, settingsActive, settingsSection, newModel, newExtension, editId };
  useEffect(() => {
    if (!roles.some(role => role.roleId === editId)) setEditId(roles.find(role => role.roleId === currentId)?.roleId || roles[0]?.roleId || '');
  }, [roles, currentId, editId]);
  useEffect(() => { if (editId) setVisited(previous => previous.includes(editId) ? previous : [...previous, editId]); }, [editId]);
  useEffect(() => {
    if (!workspaceRequest) return;
    if (handledWorkspaceKey.current === workspaceRequest.key) return;
    if (workspaceRequest.kind === 'settings') {
      if (page !== 'settings') return;
      handledWorkspaceKey.current = workspaceRequest.key;
      setNewModel(false);
      setNewExtension(null);
      setNewVoiceService(false);
      setNewImageService(false);
      if (workspaceRequest.fromStory) setReturnFromSettings('story');
      else if (workspaceRequest.fromConversation) setReturnFromSettings('conversation');
      else if (workspaceRequest.fromExtensions) setReturnFromSettings('extensions');
      if (workspaceRequest.section === 'roles') setStatusTarget(workspaceRequest.roleId ?? '');
      const targetKind: ServiceKind | null = workspaceRequest.section === 'model'
        ? (workspaceRequest.modelKind ?? modelKind)
        : workspaceRequest.section === 'mcp' || workspaceRequest.section === 'skill'
          ? workspaceRequest.section
          : null;
      if (workspaceRequest.modelKind) setModelKind(workspaceRequest.modelKind);
      setPendingPrice('');
      setWorkbenchState(prev => applyWorkspaceNavigationIntent(prev, {
        key: workspaceRequest.key,
        kind: targetKind,
        resourceId: workspaceRequest.resourceId,
        isCreate: false,
      }));
      setSettingsSection(workspaceRequest.section);
      focusSectionHeadingSoon();
      onWorkspaceRequestHandled?.(workspaceRequest.key);
      return;
    }
    if (page !== 'role-config') return;
    if (workspaceRequest.kind === 'create') {
      handledWorkspaceKey.current = workspaceRequest.key;
      createOrigin.current = 'role';
      sheetController.current?.open({ id: 'create-role', title: '新建角色', shape: 'full' });
      onWorkspaceRequestHandled?.(workspaceRequest.key);
      return;
    }
    if (!roles.some(role => role.roleId === workspaceRequest.roleId)) return;
    setRoleOrigin('fromConversation' in workspaceRequest && workspaceRequest.fromConversation ? 'conversation' :
      'fromExtensions' in workspaceRequest && workspaceRequest.fromExtensions ? 'extensions' : null);
    setRequestScene('scene' in workspaceRequest && !!workspaceRequest.scene);
    setReturnTool('');
    if (workspaceRequest.section === 'models' && (workspaceRequest.fromConversation || workspaceRequest.fromExtensions || workspaceRequest.editor)) {
      setEditorRequest({ roleId: workspaceRequest.roleId, target: workspaceRequest.editor ?? 'chat' });
    }
    setEditId(workspaceRequest.roleId);
    setRoleSection(workspaceRequest.section);
    if (workspaceRequest.section === 'ext') {
      // 等到角色、分区和资源目录就绪后再打开资源绑定纸笺。
      const { key, roleId, resourceId } = workspaceRequest;
      setReturnTool(resources.some(item => item.resourceId === resourceId && item.config.command === 'nowadays-browser') ? resourceId ?? '' : '');
      setPendingExt(previous => previous?.key === key ? previous : { key, roleId, resourceId });
      return;
    }
    if (contentRef.current) contentRef.current.scrollTop = 0;
    focusSectionHeadingSoon();
    handledWorkspaceKey.current = workspaceRequest.key;
    onWorkspaceRequestHandled?.(workspaceRequest.key);
  }, [workspaceRequest, page, roles, onWorkspaceRequestHandled]);
  useEffect(() => {
    if (!pendingExt) return;
    if (page !== 'role-config' || editId !== pendingExt.roleId || roleSection !== 'ext') return;
    const resource = resources.find(item => item.resourceId === pendingExt.resourceId);
    if (!resource) return;
    if (resource.kind !== 'model') sheetController.current?.open({
      id: 'ext:' + resource.kind, title: resource.kind === 'mcp' ? 'MCP' : '技能',
      shape: 'full', resourceId: resource.resourceId
    });
    handledWorkspaceKey.current = pendingExt.key;
    onWorkspaceRequestHandled?.(pendingExt.key);
    setPendingExt(null);
  }, [pendingExt, page, editId, roleSection, resources, onWorkspaceRequestHandled]);
  const requestedStops = useRef(new Set<string>());
  // 保留 AbortSignal 调用签名；真正的读取与去重由 App 层活动上下文负责。
  const readActivities = useCallback(async (signal?: AbortSignal) => {
    if (signal?.aborted) return false;
    return refreshActivities();
  }, [refreshActivities]);
  useEffect(() => {
    if (!roleActive && !settingsActive) return;
    const request = new AbortController();
    const { signal } = request;
    void readActivities(signal);
    api<{ items: Resource[] }>('/v1/resources', { signal }).then(result => { if (!signal.aborted) { setResources(result.items); setResourceError(''); } }).catch(e => { if (!signal.aborted) setResourceError(errorText(e)); }).finally(() => { if (!signal.aborted) setCatalogReady(previous => ({ ...previous, resources: true })); });
    api<{ items: VoiceServiceItem[] }>('/v1/voice-services', { signal }).then(result => { if (!signal.aborted) { setVoiceServices(result.items); setVoiceServiceError(''); } }).catch(e => { if (!signal.aborted) setVoiceServiceError(errorText(e)); }).finally(() => { if (!signal.aborted) setCatalogReady(previous => ({ ...previous, voice: true })); });
    api<{ items: ImageService[] }>('/v1/image-services', { signal }).then(result => { if (!signal.aborted) { setImageServices(result.items); setImageServiceError(''); } }).catch(e => { if (!signal.aborted) setImageServiceError(errorText(e)); }).finally(() => { if (!signal.aborted) setCatalogReady(previous => ({ ...previous, image: true })); });
    return () => request.abort();
  }, [page, refreshVersion, readActivities]);
  useEffect(() => {
    if (!activities.some(item => item.state === 'stopping') || (requestedStops.current.size === 0 && (!settingsActive || settingsSection !== 'roles'))) return;
    const request = new AbortController();
    const timer = window.setInterval(() => void readActivities(request.signal), 750);
    return () => { window.clearInterval(timer); request.abort(); };
  }, [settingsActive, settingsSection, activities, readActivities]);
  useEffect(() => {
    const confirmed: string[] = [];
    for (const item of activities) {
      if (item.state === 'stopped' && requestedStops.current.delete(item.roleId)) confirmed.push(roleDisplayName(roles, item.roleId));
    }
    if (confirmed.length) writeController.current?.reportResult(`${confirmed.join('、')} 已停止`);
  }, [activities, roles]);
  useEffect(() => {
    if (newModelVisible) return;
    newModelProbe.clearLog();
    setModelError('');
    setShowNewSecret(false);
    setNewModelErrors(false);
  }, [newModelVisible, newModelProbe.clearLog]);
  const openSettings = (section: SettingsSection, options?: OpenSettingsOptions) => {
    const isCreate = Boolean(options?.newModel || options?.newVoiceService || options?.newImageService);
    const targetKind: ServiceKind | null = section === 'model'
      ? (options?.modelKind ?? modelKind)
      : section === 'mcp' || section === 'skill'
        ? section
        : null;
    serviceSource.current = options?.editor ? {
      source: { roleId: editId, target: options.editor },
      direct: isCreate,
    } : null;
    setNewModel(!!options?.newModel);
    setNewExtension(null);
    setNewVoiceService(Boolean(options?.newVoiceService));
    setNewImageService(Boolean(options?.newImageService));
    setPendingPrice('');
    if (options?.modelKind) {
      setModelKind(options.modelKind);
    }
    if (section === 'roles') setStatusTarget(options?.resourceId ?? editId);
    setWorkbenchState(prev => applyWorkspaceNavigationIntent(prev, {
      key: ++navIntentSeq.current,
      kind: targetKind,
      resourceId: options?.resourceId,
      isCreate,
    }));
    setSettingsSection(section);
    onNavigate('settings');
    // 跨页跳转后原按钮随角色页面卸载，焦点会落回 body；交给设置分区的标题（R12-1 同类）。
    focusSectionHeadingSoon();
  };
  useEffect(() => setNewModelProbePrompt(null), [modelUrl, modelAdapter, modelSafety, newAddress.manualExpress, modelSecret, newModelName, newModelVisible]);
  const newModelTarget = (): ModelProbeTarget => ({ kind: 'draft', config: { ...modelConnectionFields(modelAdapter, modelUrl, undefined, modelSafety, newAddress.manualExpress), ...(modelSecret ? { secret: modelSecret } : {}) } });
  const runNewModelProbe = (action: 'test' | 'list') => {
    const required = newAddress.error || (!modelUrl.trim() ? T16.needUrl : action === 'test' && !newModelName.trim() ? T16.needModel : '');
    setNewModelProbePrompt(required ? { source: action, role: 'alert', text: required } : null);
    if (required) { newModelProbe.clearLog(); return; }
    if (action === 'list') void newModelProbe.refresh(newModelTarget());
    else void newModelProbe.test(newModelTarget(), newModelName.trim());
  };
  const newModelNotice = newModelProbePrompt ?? serviceProbeNotice(newModelProbe.notice, newModelProbe.models.length);
  const newModelNameInvalid = !modelName.trim();
  const newModelAddressInvalid = Boolean(newAddress.error) || !modelUrl.trim();
  const newModelFieldInvalid = newModelNameInvalid || newModelAddressInvalid;
  // 修正后即时收起字段原因；重新变为无效时等下一次提交再显示。
  useEffect(() => { if (!newModelFieldInvalid) setNewModelErrors(false); }, [newModelFieldInvalid]);
  const focusNewModelFirstError = () => requestAnimationFrame(() => requestAnimationFrame(() => {
    document.querySelector<HTMLElement>('.config-sheet [aria-invalid="true"]')?.focus({ preventScroll: true });
  }));
  const createModel = async () => {
    if (modelBusy) return;
    if (newModelFieldInvalid) {
      setNewModelErrors(true);
      focusNewModelFirstError();
      return;
    }
    // 保存前的草稿候选与提交配置一致时，转给保存后的资源继续共享。
    const carriedModels = newModelProbe.listLoaded ? [...newModelProbe.models] : [];
    const trimmedModel = newModelName.trim();
    const carriedTestCallId = newModelProbe.testModel === trimmedModel ? newModelProbe.draftTestCallId : undefined;
    const finish = writeController.current?.beginWrite();
    if (!finish) return;
    setModelBusy(true); setModelError('');
    try {
      const config: Record<string, unknown> = {
        ...modelConnectionFields(modelAdapter, modelUrl, undefined, modelSafety, newAddress.manualExpress),
        ...(trimmedModel ? { modelName: trimmedModel } : {}),
      };
      const resource = await api<Resource>('/v1/resources', {
        method: 'POST',
        body: {
          kind: 'model',
          name: modelName.trim(),
          config,
          ...(modelSecret ? { secret: modelSecret } : {}),
          ...(carriedTestCallId ? { draftTestCallId: carriedTestCallId } : {}),
          ...(newModelProbe.draftRouteTestIds.length ? { draftRouteTestIds: newModelProbe.draftRouteTestIds } : {}),
        },
      });
      if (newModelProbe.listLoaded) writeModelCache(providerCacheKey(resource), carriedModels, newModelProbe.capabilities);
      if (newModelProbe.notice?.source === 'test' && newModelProbe.testModel === trimmedModel) rememberTest(resource.resourceId, newModelProbe.notice.role === 'status');
      setResources(previous => [...previous.filter(item => item.resourceId !== resource.resourceId), resource]);
      setRefreshVersion(v => v + 1);
      const message = `${resource.name} 已添加`;
      if (viewRef.current.settingsActive && viewRef.current.settingsSection === 'model' && viewRef.current.newModel) {
        sheetController.current?.closeNow(() => {
          closeNewModelDraft();
          if (!restoreServiceSource(true, { resourceId: resource.resourceId, modelName: trimmedModel })) selectAfterChange(resource.resourceId, true);
        }, message);
      } else writeController.current?.reportResult(message);
    } catch (e) { setModelError(T32.saveFail('添加', errorText(e))); } finally { setModelBusy(false); finish(); }
  };
  const roleNames = useMemo(() => new Map(distinguishRoles(roles.map(({ roleId, displayName }) => ({
    roleId, name: displayName,
  }))).map(role => [role.roleId, role.name])), [roles]);
  const chosen = roles.find(role => role.roleId === editId);
  const chosenName = roleNames.get(editId);
  const applyRole = (roleId: string) => {
    if (roleId === '__new') {
      createOrigin.current = 'role';
      sheetController.current?.open({ id: 'create-role', title: '新建角色', shape: 'full' });
      return;
    }
    if (roleId === editId) return;
    setStagePreview(null);
    if (contentRef.current) contentRef.current.scrollTop = 0;
    setVisited(previous => previous.includes(roleId) ? previous : [...previous, roleId]);
    setEditId(roleId);
  };
  const applyRoleAndFocus = (roleId: string) => {
    if (roleId !== '__new') roleFocus.current = roleId;
    applyRole(roleId);
  };
  useLayoutEffect(() => {
    if (!roleActive || roleFocus.current !== editId) return;
    roleFocus.current = null;
    focusSectionHeading();
  }, [editId, roleActive]);
  const switchRole = (roleId: string) => {
    if (roleId === editId) return;
    const afterClose = () => {
      const sections = draftState.dirtySections(editId);
      const profileChanges = draftState.profileCount(editId);
      const otherChanges = sections.filter(label => label !== '设定').length;
      const count = profileChanges + otherChanges;
      if (roleId !== '__new' && sections.length > 0) {
        const to = roleNames.get(roleId) || '该角色';
        setPendingSwitch({ roleId, to, count, sections });
        sheetController.current?.open({ id: 'switch-role', title: '切换角色', shape: 'confirm', focusReturn: switchRef.current });
      } else applyRoleAndFocus(roleId);
    };
    const controller = sheetController.current;
    if (controller?.sheet) controller.requestClose(afterClose);
    else if (!controller?.closing && !writeController.current?.busy && !draftState.busy(editId)) afterClose();
  };
  const cancelWorkspaceMotion = () => {
    const sequence = ++sectionSequence.current;
    sectionAnimations.current.forEach(animation => animation.cancel());
    sectionAnimations.current = [];
    return sequence;
  };
  const animateWorkspaceChange = (targets: () => HTMLElement[], commit: (sequence: number) => void) => {
    const visible = targets().map(element => ({ element, opacity: getComputedStyle(element).opacity }));
    const sequence = cancelWorkspaceMotion();
    const exit = readMotionTime(contentRef.current, '--nd-semantic-motion-micro-exit', 0);
    if (exit <= 0) { commit(sequence); return; }
    sectionAnimations.current = visible.map(({ element, opacity }) => element.animate([{ opacity }, { opacity: 0 }], {
      duration: exit, easing: readMotionValue(element, '--nd-semantic-motion-ease-in', 'ease-in'), fill: 'forwards',
    }));
    void Promise.allSettled(sectionAnimations.current.map(animation => animation.finished)).then(() => {
      if (sequence !== sectionSequence.current) return;
      flushSync(() => commit(sequence));
      sectionAnimations.current.forEach(animation => animation.cancel());
      sectionAnimations.current = targets().flatMap(element => {
        const duration = readMotionTime(element, '--nd-semantic-motion-component', 220);
        if (duration <= 0) return [];
        const offset = readMotionPx(element, '--nd-semantic-motion-detail-page-offset', 4);
        return [element.animate([{ opacity: 0, transform: `translateY(${offset}px)` }, { opacity: 1, transform: 'none' }], {
          duration, easing: readMotionValue(element, '--nd-semantic-motion-ease-out', 'ease-out'),
        })];
      });
    });
  };
  // 稳态双栏工作台下，设置分区切换只过渡右页内容区域，左栏与外框位置始终不变。
  const changeSection = (id: string, onEntered?: () => void, focusHeading = false) => {
    if (proxySaving || embeddingSaving) return;
    const apply = (takeFocus = false) => {
      const currentSection = roleActive ? roleSection : settingsSection;
      if (currentSection === id) {
        if (settingsActive && catalogKind && workbenchState.mode === 'detail') {
          setPendingPrice('');
          setWorkbenchState(prev => returnToList(prev, catalogKind));
          if (takeFocus) focusSectionHeadingSoon();
          return;
        }
        cancelWorkspaceMotion();
        return;
      }
      const content = contentRef.current;
      const targets = () => content ? [content] : [];
      animateWorkspaceChange(targets, sequence => {
        if (id !== 'model') { setPendingPrice(''); setReturnUsage(false); }
        if (id !== 'embedding') setFocusEmbedding(false);
        if (settingsActive) {
          const nextKind: ServiceKind | null = id === 'model' ? modelKind : id === 'mcp' || id === 'skill' ? id : null;
          setWorkbenchState(prev => nextKind ? enterSectionList(prev, nextKind) : applyWorkspaceNavigationIntent(prev, { key: ++navIntentSeq.current, kind: null }));
        }
        onEntered?.();
        if (roleActive) { setStagePreview(null); setRoleSection(id as RoleSection); }
        else setSettingsSection(id as SettingsSection);
        if (content) content.scrollTop = 0;
        if (takeFocus) focusSectionHeadingSoon(sequence);
      });
    };
    const current = sheetController.current;
    if (current?.sheet) current.requestClose(() => apply(true));
    else if (!current?.closing && !writeController.current?.busy) apply(focusHeading);
  };
  useLayoutEffect(() => { if (motion.reduced) sectionAnimations.current.forEach(animation => animation.cancel()); }, [motion.reduced]);
  const lastPage = useRef(page);
  useLayoutEffect(() => {
    const previous = lastPage.current;
    lastPage.current = page;
    if (page === 'settings') {
      setReturnUsage(false);
      setReturnFromSettings(previous === 'extensions' ? 'extensions' : previous === 'role-config' ? 'role-config' : null);
    } else {
      serviceSource.current = null;
      setPendingPrice('');
      setReturnUsage(false);
      setStatusTarget('');
      if (page !== 'role-config') { setRoleOrigin(null); setEditorRequest(null); }
    }
    cancelWorkspaceMotion();
    if ((roleActive || settingsActive) && (previous === 'role-config' || previous === 'settings') && previous !== page) {
      if (localVisible) goLocal(localAnchor);
      else if (contentRef.current) contentRef.current.scrollTop = 0;
      focusSectionHeading();
    }
  }, [page]);

  // 新建角色纸笺创建成功：刷新列表、建立草稿。设置页入口留在列表（DL-205），
  // 其他入口仍切到新角色的「设定」分区并把焦点交回页脚切换器（此时 switchRef 已挂载）。
  const createFromSheet = async (role: RoleDetail) => {
    const origin = createOrigin.current;
    createOrigin.current = null;
    await onRefresh();
    setRefreshVersion(v => v + 1);
    setDrafts(previous => ({ ...previous, [role.roleId]: { name: role.displayName, definition: role.definition.text, revision: role.definitionRevision, payload: role.definition.payload, isBuiltin: role.isBuiltin === true, bio: role.bio ?? '' } }));
    setCreatedId(role.roleId);
    const current = roles.find(item => item.roleId === currentId);
    writeController.current?.reportResult('已创建' + role.displayName + (current ? '，当前对话仍是' + current.displayName : ''));
    if (origin === 'settings') {
      setStatusTarget(role.roleId);
      return;
    }
    setEditId(role.roleId);
    setRoleSection('profile');
    requestAnimationFrame(() => switchRef.current?.focus({ preventScroll: true }));
  };
  const filtered = resources.filter(item => item.kind === settingsSection);
  const catalogKind: ServiceKind | null = settingsSection === 'model' ? modelKind : settingsSection === 'mcp' || settingsSection === 'skill' ? settingsSection : null;
  const catalogSource = catalogKind === 'voice' || catalogKind === 'image' ? catalogKind : 'resources';
  const catalogError = catalogSource === 'voice' ? voiceServiceError : catalogSource === 'image' ? imageServiceError : resourceError;
  const catalogLoading = !catalogReady[catalogSource];
  const catalogIds = useMemo(() => (
    catalogKind === 'voice' ? voiceServices.map(item => item.serviceId)
      : catalogKind === 'image' ? imageServices.map(item => item.serviceId)
        : catalogKind ? resources.filter(item => item.kind === catalogKind).map(item => item.resourceId)
          : []
  ), [catalogKind, voiceServices, imageServices, resources]);
  useEffect(() => {
    if (!settingsActive || !catalogKind || !workbenchState.pendingTarget) return;
    const ready = catalogKind === 'voice' ? catalogReady.voice : catalogKind === 'image' ? catalogReady.image : catalogReady.resources;
    const resolved = resolvePendingServiceTarget(workbenchState, catalogKind, catalogIds, ready);
    if (resolved.state === workbenchState) return;
    if (resolved.missing) setPendingPrice('');
    setWorkbenchState(resolved.state);
  }, [settingsActive, catalogKind, catalogIds, catalogReady, workbenchState]);
  const indexEntries: ServiceIndexEntry[] = catalogKind === 'voice' ? voiceServices.map(item => ({
    id: item.serviceId,
    name: item.name,
    subtitle: `${item.config.defaultEngine || '自动引擎'} · ${serviceHost(item.config.baseUrl)}`,
    searchText: `${item.config.protocol} ${item.config.baseUrl} ${item.config.speech?.model ?? ''}`,
    enabled: item.enabled,
    status: serviceStatus(item.enabled, catalogTests[item.serviceId] ?? undefined),
  })) : catalogKind === 'image' ? imageServices.map(item => ({
    id: item.serviceId,
    name: item.name,
    subtitle: `${savedImageModelOf(item).replace(/\.safetensors$/, '') || '未设默认模型'} · ${serviceHost(item.config.baseUrl)}`,
    searchText: `${item.config.protocol ?? 'comfyui'} ${item.config.baseUrl} ${savedImageModelOf(item)}`,
    enabled: item.enabled,
    status: serviceStatus(item.enabled, catalogTests[item.serviceId] ?? null),
  })) : filtered.map(item => ({
    id: item.resourceId,
    readOnly: item.officialSkill,
    name: item.name,
    subtitle: item.kind === 'model' ? `${savedModelNameOf(item) || '未选模型'} · ${serviceHost(String(item.config.baseUrl ?? ''))}`
      : item.kind === 'mcp' ? (() => {
        if (item.config.command === 'nowadays-browser') return '内置工具';
        if (item.config.transport === 'streamable-http') {
          const host = serviceHost(String(item.config.url ?? ''));
          return host ? `远程 · ${host}` : '远程 MCP';
        }
        const cmd = String(item.config.command ?? '').trim();
        return cmd ? `本地 · ${cmd}` : '本地 MCP';
      })()
      : item.officialSkill ? '应用内置' : (() => {
        const leaf = String(item.config.sourcePath ?? '').trim().replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) ?? '';
        return leaf ? `本地技能 · ${leaf}` : '本地技能';
      })(),
    searchText: item.kind === 'model'
      ? `${String(item.config.protocol ?? '')} ${String(item.config.provider ?? '')} ${String(item.config.baseUrl ?? '')} ${savedModelNameOf(item)}`
      : item.kind === 'mcp'
        ? `${String(item.config.transport ?? 'stdio')} ${String(item.config.url ?? '')} ${String(item.config.command ?? '')}`
        : `${String(item.config.sourcePath ?? '')} ${String(item.config.description ?? '')}`,
    enabled: item.enabled,
    status: serviceStatus(item.enabled, item.kind === 'model' ? item.resourceId in catalogTests ? catalogTests[item.resourceId] : item.lastTest && !item.lastTest.stale ? item.lastTest.ok : null : undefined),
  }));
  const afterSheetClose = (action: () => void) => {
    const sheet = sheetController.current;
    if (sheet?.sheet) sheet.requestClose(action);
    else if (!sheet?.closing && !writeController.current?.busy) action();
  };
  const changeServiceKind = (kind: typeof modelKind) => {
    if (kind === modelKind && workbenchState.mode === 'list') { cancelWorkspaceMotion(); return; }
    afterSheetClose(() => {
      const surfaces = () => contentRef.current ? [contentRef.current] : [];
      animateWorkspaceChange(surfaces, () => {
        setModelKind(kind);
        setPendingPrice('');
        setNewModel(false);
        setNewVoiceService(false);
        setNewImageService(false);
        setWorkbenchState(prev => switchServiceKind(prev, kind));
        if (contentRef.current) contentRef.current.scrollTop = 0;
      });
    });
  };
  const selectAfterChange = (id: string, sweep: boolean) => {
    catalogFocus.current = { id, sweep };
    if (!catalogKind || !id) {
      if (catalogKind) setWorkbenchState(prev => returnToList(prev, catalogKind));
      return;
    }
    setWorkbenchState(prev => openServiceDetail(prev, catalogKind, id, contentRef.current?.scrollTop ?? 0));
  };
  useEffect(() => {
    const next = catalogFocus.current;
    if (!settingsActive || !next || workbenchState.mode !== 'detail' || selectedResource !== next.id) return;
    catalogFocus.current = null;
    requestAnimationFrame(() => {
      const heading = document.querySelector<HTMLElement>('.config-prose:not([hidden]) .config-service-head h2');
      heading?.scrollIntoView({ block: 'nearest' });
      heading?.focus({ preventScroll: true });
      if (next.sweep) {
        sweepSavedElement(document.querySelector<HTMLElement>('.config-prose:not([hidden]) .config-service-head'));
      }
    });
  }, [settingsActive, selectedResource, workbenchState.mode]);
  // 返回清单时恢复原滚动位置与触发行焦点（若被删除则由 removeServiceFromWorkbench 指向相邻行或回退添加按钮）。
  useEffect(() => {
    const restore = workbenchState.pendingRestore;
    if (!settingsActive || !restore || workbenchState.mode !== 'list' || catalogKind !== restore.kind) return;
    setWorkbenchState(clearPendingRestore);
    requestAnimationFrame(() => {
      if (contentRef.current) contentRef.current.scrollTop = restore.scrollTop;
      const visibleIds = [...document.querySelectorAll<HTMLElement>('.config-service-list-row[data-resource-id]')]
        .map(node => node.dataset.resourceId || '').filter(Boolean);
      const targetId = restore.fallbackToAdd ? '' : pickRestoredRowId(visibleIds, restore.focusId);
      const target = targetId
        ? document.querySelector<HTMLElement>(`.config-service-list-row[data-resource-id="${CSS.escape(targetId)}"] .config-service-row-main`)
        : document.querySelector<HTMLElement>('.config-catalog-add');
      (target ?? contentRef.current?.querySelector<HTMLElement>('h2'))?.focus({ preventScroll: true });
    });
  }, [settingsActive, workbenchState.pendingRestore, workbenchState.mode, catalogKind]);
  const removeCatalogItem = (id: string) => {
    const index = indexEntries.findIndex(entry => entry.id === id);
    if (index >= 0) writeController.current?.reportResult(`已删除「${indexEntries[index].name}」`);
    if (catalogKind) {
      setWorkbenchState(prev => removeServiceFromWorkbench(prev, catalogKind, indexEntries.map(entry => entry.id), id).state);
    }
  };
  const addCatalogItem = (anchor: HTMLElement, dropped?: File[]) => {
    afterSheetClose(() => {
      addTrigger.current = anchor;
      droppedSkill.current = dropped;
      if (catalogKind === 'model') setNewModel(true);
      else if (catalogKind === 'voice') setNewVoiceService(true);
      else if (catalogKind === 'image') setNewImageService(true);
      else if (catalogKind) setNewExtension(catalogKind);
    });
  };
  const handleInlineToggle = async (id: string, nextEnabled: boolean) => {
    if (!catalogKind || inlineToggleBusyId || writeController.current?.busy || writeController.current?.resuming) return;
    const write = writeController.current;
    if (!write) return;
    setInlineToggleBusyId(id);
    try {
      if (catalogKind === 'voice') {
        const service = voiceServices.find(item => item.serviceId === id);
        if (!service) return;
        let activeIds: string[] = [];
        if (!nextEnabled) {
          const readyRoles = roles.filter(role => role.status !== 'initializing' && role.status !== 'failed');
          const matches = await Promise.all(readyRoles.map(async role => {
            const data = await api<{ voice?: { serviceId?: string | null } | null }>(`/v1/roles/${encodeURIComponent(role.roleId)}/voice`);
            return data.voice?.serviceId === id ? role.roleId : null;
          }));
          activeIds = matches.filter((roleId): roleId is string => roleId !== null && activities.find(item => item.roleId === roleId)?.state !== 'stopped');
        }
        const result = await write.runWrite({
          roleIds: activeIds,
          verb: nextEnabled ? '启用' : '停用',
          toggle: true,
          announceSuccess: false,
          commit: async () => {
            const res = await api<{ service: VoiceServiceItem; maintenance?: { pausedRoleIds: string[] } }>(
              `/v1/voice-services/${encodeURIComponent(id)}`, { method: 'PATCH', body: { enabled: nextEnabled } },
            );
            write.recordPaused(res.maintenance?.pausedRoleIds ?? []);
            if (!nextEnabled) {
              clearVoiceProbeCache(voiceServiceCacheKey(service));
              rememberTest(id, null);
            }
            setVoiceServices(prev => prev.map(item => item.serviceId === id ? res.service : item));
            bumpVoiceServiceEpoch(id);
            setVoiceServiceVersion(v => v + 1);
            setRefreshVersion(v => v + 1);
          },
        });
        if (result.ok) write.reportResult(`${service.name} ${nextEnabled ? '已全局启用' : '已全局停用'}`);
        else if (result.failure.message) write.reportFailure(result.failure.message);
      } else if (catalogKind === 'image') {
        const service = imageServices.find(item => item.serviceId === id);
        if (!service) return;
        let activeIds: string[] = [];
        if (!nextEnabled) {
          const readyRoles = roles.filter(role => role.status !== 'initializing' && role.status !== 'failed');
          const matches = await Promise.all(readyRoles.map(async role => {
            const data = await api<{ settings?: { serviceId?: string } | null }>(`/v1/roles/${encodeURIComponent(role.roleId)}/scene-image`);
            return data.settings?.serviceId === id ? role.roleId : null;
          }));
          activeIds = matches.filter((roleId): roleId is string => roleId !== null && activities.find(item => item.roleId === roleId)?.state !== 'stopped');
        }
        const result = await write.runWrite({
          roleIds: activeIds,
          verb: nextEnabled ? '启用' : '停用',
          toggle: true,
          announceSuccess: false,
          commit: async () => {
            const res = await api<{ service: ImageService; maintenance?: { pausedRoleIds: string[] } }>(
              `/v1/image-services/${encodeURIComponent(id)}`, { method: 'PATCH', body: { enabled: nextEnabled } },
            );
            write.recordPaused(res.maintenance?.pausedRoleIds ?? []);
            if (!nextEnabled) {
              clearImageModelCache(imageServiceCacheKey(service));
              rememberTest(id, null);
            }
            setImageServices(prev => prev.map(item => item.serviceId === id ? res.service : item));
            bumpImageServiceEpoch(id);
            setImageServiceVersion(v => v + 1);
            setRefreshVersion(v => v + 1);
          },
        });
        if (result.ok) write.reportResult(`${service.name} ${nextEnabled ? '已全局启用' : '已全局停用'}`);
        else if (result.failure.message) write.reportFailure(result.failure.message);
      } else {
        const resource = resources.find(item => item.resourceId === id);
        if (!resource) return;
        if (nextEnabled && resource.kind === 'mcp' && isCommandMcp(resource.config)) {
          const accepted = await confirm({
            title: '启用本机命令型 MCP？',
            description: `${COMMAND_MCP_RISK}。确定启用「${resource.name}」吗？`,
            confirmLabel: '确认启用',
            cancelLabel: '取消',
            tone: 'danger',
          });
          if (!accepted) return;
        }
        const report = await api<{ references: Array<{ roleId: string | null; reason: string; capability?: string | null; bindingEnabled: boolean | null }>; canDisable: boolean }>(
          `/v1/resources/${encodeURIComponent(id)}/references`,
        );
        if (!nextEnabled && !report.canDisable) {
          write.reportFailure(`「${resource.name}」仍在使用中，请进入详情查看占用情况后再停用。`);
          return;
        }
        let activeRoleIds: string[] = [];
        if (!nextEnabled) {
          if (resource.kind === 'model') {
            const impact = await api<{ roles: Array<{ roleId: string; state: string; usages: Array<'chat' | 'memory' | 'scene_extraction' | 'task'> }> }>(
              `/v1/resources/${encodeURIComponent(id)}/impact`,
            );
            activeRoleIds = impact.roles.filter(item => item.state !== 'stopped' && item.usages.some(u => u !== 'task')).map(item => item.roleId);
          } else {
            activeRoleIds = [...new Set(report.references.flatMap(item => item.roleId && item.reason === 'ROLE_BINDING' && item.bindingEnabled && activities.find(act => act.roleId === item.roleId)?.state !== 'stopped' ? [item.roleId] : []))];
          }
        }
        const result = await write.runWrite({
          roleIds: activeRoleIds,
          verb: nextEnabled ? '启用' : '停用',
          toggle: true,
          announceSuccess: false,
          commit: async () => {
            const updated = await api<Resource>(`/v1/resources/${encodeURIComponent(id)}`, { method: 'PATCH', body: { enabled: nextEnabled } });
            setResources(prev => prev.map(item => item.resourceId === id ? updated : item));
            setRefreshVersion(v => v + 1);
          },
        });
        if (result.ok) write.reportResult(`${resource.name} ${nextEnabled ? '已全局启用' : '已全局停用'}`);
        else if (result.failure.message) write.reportFailure(result.failure.message);
      }
    } catch (reason) {
      write.recordPaused(serviceMaintenanceOf(reason).paused);
      write.reportFailure(serviceWriteFailure(reason, nextEnabled ? '启用' : '停用', errorText(reason), roleId => roleDisplayName(roles, roleId)));
    } finally {
      setInlineToggleBusyId(null);
    }
  };
  const configureChat = (roleId: string) => {
    setEditId(roleId);
    setRoleSection('models');
    setEditorRequest({ roleId, target: 'chat' });
    setCreatedId('');
    setRoleOrigin(null);
    onNavigate('role-config');
  };
  const source = serviceSource.current?.source;
  const newServiceRole = serviceSource.current?.direct && typeof source === 'object' && source.roleId ? roleDisplayName(roles, source.roleId) : '';
  const currentRoleName = currentId && roleNames.get(currentId);
  const sections = roleActive ? roleSections : settingSections;
  const browser = resources.find(item => item.kind === 'mcp' && item.config.command === 'nowadays-browser');
  const activeSection = roleActive ? roleSection : settingsSection === 'skill' ? 'mcp' : settingsSection === 'embedding' ? 'model' : settingsSection;
  const returnLabel = returnUsage ? '返回用量' : returnFromSettings === 'conversation' ? '返回对话'
    : returnFromSettings === 'story' ? '返回故事' : returnFromSettings === 'extensions' ? '返回扩展'
    : source === 'engineering' ? '返回工程' : source === 'embedding' ? '返回记忆搜索'
    : returnFromSettings ? '返回角色配置' : '角色配置';
  const dirtyScopes = roleDirty[editId];
  const materialActions = roleActive && ((roleSection === 'worldbooks' && dirtyScopes?.worldbooks) || (roleSection === 'presets' && dirtyScopes?.presets));
  return <WriteProvider roleName={id => roleNames.get(id) ?? id} onActivityChanged={() => setRefreshVersion(v => v + 1)}><SheetProvider controller={sheetController}><TransferContext.Provider value={{ resources, voiceServices, imageServices, onImported: onRefresh, onActivityChanged: readActivities }}><div className="config-workspace" data-ui-theme="xiacheng" data-ui-preset={preset} hidden={!roleActive && !settingsActive}>
    <LiveAnnouncer/>
    <WriteResultNotice/>
    {(roleActive || settingsActive) && <ConfigThemeTransition/>}
    <PausedRolesFooter roles={roles} controller={writeController}/>
    {footerLeft && roleActive && createPortal(<>
      {currentRoleName && currentId !== editId && <span className="config-current-chat" title={currentRoleName}><Icon name="messages" size={16}/>当前对话 · {currentRoleName}</span>}
      <RoleFooterIdentity role={chosen && { ...chosen, displayName: chosenName ?? chosen.displayName }} activity={activities.find(item => item.roleId === editId)} error={!!activityError} englishName={drafts[editId]?.payload.englishName}/></>, footerLeft)}
    {footerRight && roleActive && (!roleListError || roles.length > 0) && createPortal( <div className="config-footer-tools"><span className="config-edit-label">正在编辑</span><Select ref={switchRef as React.RefObject<HTMLSelectElement>} className="config-role-switch" aria-label="正在编辑的角色" value={editId} onChange={event => { const next = event.target.value; event.target.value = editId; switchRole(next); }}>
      {roles.map(role => { const state = activities.find(item => item.roleId === role.roleId)?.state; return <option key={role.roleId} value={role.roleId}>{roleNames.get(role.roleId)}{state === 'stopped' ? '（已停止）' : state === 'stopping' ? '（收尾中）' : state === 'active' ? '（活动中）' : ''}</option>; })}
      {!roleListError && <option value="__new">＋ 新建角色…</option>}
    </Select></div>, footerRight)}
    <div className="config-book" data-section={roleActive ? roleSection : settingsSection} data-layout={settingsActive ? 'workbench' : 'role'}>
      <div className="config-book-surface" aria-hidden="true"><div className="config-paper-left"/><div className="config-gutter"/><div className="config-paper-right"/><div className="config-grain"/><div className="config-thread"><i/><i/></div></div>
      {roleActive && <aside className="config-stage"><figure className="config-plate">
        <RolePortrait framing="bust" wardrobe={roleSection === 'look'} key={editId} roleId={editId} version={refreshVersion} randomSection={roleSection === 'look' ? undefined : roleSection}
          previewAssetId={stagePreview?.roleId === editId && roleSection === 'look' ? stagePreview.assetId : undefined} />
      </figure>
        {chosen && <div className="config-byline"><strong title={chosenName}>{chosenName}</strong>
          <span>{activities.find(item => item.roleId === editId)?.state === 'stopped' ? '已停止' : activities.find(item => item.roleId === editId)?.state === 'active' ? '活动中' : ''}</span>
        </div>}
      </aside>}
      <nav className="config-tabs" data-role-tabs={roleActive || undefined} aria-label={roleActive ? '角色配置分区' : '设置分区'} onKeyDown={event => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
        const current = tabs.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + tabs.length) % tabs.length;
        event.preventDefault(); tabs[next]?.focus();
      }}>{sections.map(item => {
        const { id, title, hint, icon } = item;
        const group = 'group' in item ? item.group : undefined;
        const dirty = settingsActive && ((id === 'local' && proxyDraft) || (id === 'model' && embeddingDraft))
          || roleActive && (dirtyScopes?.[id as keyof RoleDirty] || (id === 'models' && (dirtyScopes?.voice || dirtyScopes?.image)));
        const groupStart = roleActive ? id === 'worldbooks' || id === 'quota' : !!group && id !== 'model';
        return <ControlButton key={id} data-section-id={id} data-group={group} data-group-start={groupStart ? '' : undefined}
          aria-current={activeSection === id ? 'page' : undefined} title={hint}
          aria-label={dirty ? `${title}，有未保存的改动` : title} onClick={() => changeSection(id)}>
          <Icon name={icon} size={17}/><strong>{title}</strong>
          {dirty && <i className="tab-dot" aria-hidden="true"/>}
        </ControlButton>;
      })}</nav>
      <section className="config-leaf"><header className="config-leaf-head">
        <h1>{roleActive ? '角色配置' : '设置'}</h1>
        {roleActive ? <>
        {chosen && <span className="config-edit-name" title={chosenName}>{chosenName}</span>}
        {chosen && roleSection !== 'look' && <Button className="config-portrait-link" size="sm" variant="ghost" icon="image"
          onClick={() => changeSection('look', undefined, true)}>配置外观<Icon name="chev-right" size={14}/></Button>}
        {returnTool && roleSection === 'ext' && <ControlButton className="config-return-link" onClick={() => afterSheetClose(() => openSettings('mcp', { resourceId: returnTool }))}><Icon name="chev-left" size={14}/>返回浏览器设置</ControlButton>}
        {roleOrigin && <ControlButton className="config-return-link" onClick={() => navigationGuard?.current?.(roleOrigin, () => onNavigate(roleOrigin))}><Icon name="chev-left" size={14}/>{roleOrigin === 'extensions' ? '返回扩展' : '返回对话'}</ControlButton>}
      </> : <>
        <SettingsFinder roleNames={roleNames} browserAvailable={!!browser} onSelect={(id, roleId) => {
          if (id === 'role-browser') {
            if (browser && roleId && roles.some(role => role.roleId === roleId)) onConfigureResource(roleId, browser.resourceId);
          } else if (id === 'browser') {
            afterSheetClose(() => openSettings('mcp', { resourceId: browser?.resourceId }));
          } else changeSection(id, undefined, true);
        }}/>
        <ControlButton className="config-return-link" onClick={() => afterSheetClose(() => {
          if (returnUsage) { changeSection('usage'); return; }
          if (returnFromSettings === 'conversation') { navigationGuard?.current?.('conversation', () => onNavigate('conversation')); return; }
          if (returnFromSettings === 'extensions' || returnFromSettings === 'story') { navigationGuard?.current?.('extensions', () => onNavigate('extensions')); return; }
          if (!restoreServiceSource()) { onNavigate('role-config'); focusSectionHeadingSoon(); }
        })}>{returnLabel === '角色配置' ? <>{returnLabel}<Icon name="chev-right" size={14}/></> : <><Icon name="chev-left" size={14}/>{returnLabel}</>}</ControlButton>
      </>}</header>
        <div className="config-leaf-body" ref={contentRef}>
          {roleListError && <p role="alert" className="config-delete-notice">角色列表同步失败：{roleListError} <button type="button" disabled={retryingRoles} aria-busy={retryingRoles} onClick={onRetryRoles}>重试读取角色列表</button></p>}
          {roleActive && createdId && chosen?.roleId === createdId && roleSection === 'profile' &&
            <div className="config-chat-next"><Button size="sm" icon="messages" onClick={() => configureChat(createdId)}>为{chosenName}配置对话</Button></div>}
          {visited.filter(id => roles.some(role => role.roleId === id)).map(id => <RoleEditor resourcesReady={catalogReady.resources} key={id} roleId={id} onOpenChat={() => onOpenChat(id)} openPresetDetails={roleOrigin === 'conversation' && requestScene && roleSection === 'presets' && editId === id} editorRequest={editorRequest?.roleId === id ? editorRequest : null} onEditorHandled={() => setEditorRequest(null)} roleNames={roleNames} active={roleActive && editId === id} activity={activities.find(item => item.roleId === id)} activityLoading={!activityError && (!activityReady || activityRefreshing)} voiceServiceVersion={voiceServiceVersion} voiceServiceEpochs={voiceServiceEpochs} imageServiceVersion={imageServiceVersion} imageServiceEpochs={imageServiceEpochs} section={roleSection} draft={drafts[id]} setDraft={draft => setDrafts(previous => ({ ...previous, [id]: draft }))} resources={resources} removedResources={removedResources} resourceError={resourceError} onEditorState={updateEditorState} onOpenSettings={openSettings} onPreviewOutfit={outfit => setStagePreview({ roleId: id, assetId: wardrobeCover(outfit)?.assetId ?? null })} onPreviewAsset={assetId => setStagePreview({ roleId: id, assetId })} onClearPreview={() => setStagePreview(previous => previous?.roleId === id ? null : previous)} onChangeSection={changeSection} onDeleted={async (roleId, keepHistory, filesRemoved) => { const removedIndex = roles.findIndex(item => item.roleId === roleId); const nextRole = roles[removedIndex + 1] ?? roles[removedIndex - 1]; if (nextRole) setEditId(nextRole.roleId); onRoleDeleted(roleId); setStagePreview(previous => previous?.roleId === roleId ? null : previous); const message = keepHistory ? '角色已移除，记忆与对话数据保留在本机目录。' : filesRemoved ? '角色及其本机数据已删除。' : '角色已移除，部分文件尚待清理，后端将继续处理。'; writeController.current?.reportResult(message, !keepHistory && !filesRemoved ? 'warning' : 'success'); await onRefresh(); setDrafts(previous => { const next = { ...previous }; delete next[roleId]; return next; }); setRefreshVersion(v => v + 1); focusSectionHeadingSoon(); }} onRefresh={async () => { await onRefresh(); setRefreshVersion(v => v + 1); }} />)}
          {roleActive && !roleListError && !editId && <p>还没有角色，可以从下方新建一位。</p>}
          {settingsActive && catalogKind && workbenchState.mode === 'list' && <ServiceCatalogList
            kind={catalogKind}
            heading={settingsSection === 'model' ? '模型服务' : '工具与技能'}
            entries={indexEntries}
            search={getListSnapshot(workbenchState, catalogKind).search}
            onSearchChange={next => setWorkbenchState(prev => updateListSearch(prev, catalogKind, next))}
            loading={catalogLoading}
            error={catalogError}
            onRetry={() => {
              setCatalogReady(previous => ({ ...previous, [catalogSource]: false }));
              setRefreshVersion(v => v + 1);
            }}
            categoryTabs={settingsSection === 'model' ? <div className="config-service-kinds"><div className="config-kind-tabs" role="group" aria-label="模型分类" data-active={modelKind}><i aria-hidden="true"/>{([['model', '对话与通用'], ['voice', '语音'], ['image', '生图']] as const).map(([id, label]) => <ControlButton key={id} aria-pressed={modelKind === id} onClick={() => changeServiceKind(id)}>{label}</ControlButton>)}</div>
              <Button size="sm" variant="ghost" onClick={() => changeSection('embedding', undefined, true)}>记忆搜索</Button>
            </div> : <div className="config-service-kinds" role="group" aria-label="工具分类">
              {(['mcp', 'skill'] as const).map(kind => <Button key={kind} size="sm" variant={kind === settingsSection ? 'primary' : 'ghost'}
                aria-pressed={kind === settingsSection} onClick={() => changeSection(kind)}>{kind === 'mcp' ? 'MCP' : '技能'}</Button>)}
            </div>}
            missingNotice={workbenchState.missingNotice?.kind === catalogKind ? workbenchState.missingNotice.message : undefined}
            onDismissMissing={() => setWorkbenchState(prev => ({ ...prev, missingNotice: null }))}
            inlineToggleBusyId={inlineToggleBusyId}
            toggleDisabled={Boolean(writeController.current?.busy || writeController.current?.resuming)}
            onSelect={id => afterSheetClose(() => {
              setWorkbenchState(prev => openServiceDetail(prev, catalogKind, id, contentRef.current?.scrollTop ?? 0));
            })}
            onEdit={entry => afterSheetClose(() => {
              const form = catalogKind === 'mcp' || catalogKind === 'skill' ? 'extension' : catalogKind;
              const top = contentRef.current?.scrollTop ?? 0;
              setWorkbenchState(prev => openServiceDetail(prev, catalogKind, entry.id, top));
              sheetController.current?.open({
                id: form + '-form:' + entry.id, title: '编辑「' + entry.name + '」', shape: 'full',
                returnToList: () => setWorkbenchState(prev => returnToList(prev, catalogKind)),
              });
            })}
            onToggleEnabled={(id, nextEnabled) => void handleInlineToggle(id, nextEnabled)}
            onAdd={addCatalogItem}
          />}
          {settingsActive && catalogKind && workbenchState.mode === 'detail' && selectedResource && <ServiceDetailBar
            kind={catalogKind}
            entries={indexEntries}
            selectedId={selectedResource}
            onBack={() => afterSheetClose(() => {
              setPendingPrice('');
              setWorkbenchState(prev => returnToList(prev, catalogKind));
            })}
            onSwitch={id => afterSheetClose(() => {
              setPendingPrice('');
              setWorkbenchState(prev => switchServiceInDetail(prev, catalogKind, id));
            })}
          />}
          {settingsActive && catalogKind && workbenchState.mode === 'detail' && !catalogError && selectedResource && (() => {
            if (catalogKind === 'voice') {
              const service = voiceServices.find(item => item.serviceId === selectedResource);
              if (!service) return null;
              return <VoiceServiceDetail key={selectedResource} service={service} activities={activities} roles={roles}
                tested={catalogTests[selectedResource]} onTested={tested => rememberTest(selectedResource, tested)}
                onUpdated={(changedId, updated) => { if (updated) setVoiceServices(previous => previous.map(item => item.serviceId === updated.serviceId ? updated : item)); bumpVoiceServiceEpoch(changedId); setVoiceServiceVersion(v => v + 1); setRefreshVersion(v => v + 1); }}
                onRemoved={removedId => { removeCatalogItem(removedId); bumpVoiceServiceEpoch(removedId); setVoiceServices(previous => previous.filter(item => item.serviceId !== removedId)); setVoiceServiceVersion(v => v + 1); setRefreshVersion(v => v + 1); }}/>;
            }
            if (catalogKind === 'image') {
              const service = imageServices.find(item => item.serviceId === selectedResource);
              if (!service) return null;
              return <ImageServiceDetail key={selectedResource} service={service} activities={activities} roles={roles}
                tested={catalogTests[selectedResource]} onTested={tested => rememberTest(selectedResource, tested)}
                onUpdated={(changedId, updated) => { if (updated) setImageServices(previous => previous.map(item => item.serviceId === updated.serviceId ? updated : item)); bumpImageServiceEpoch(changedId); setImageServiceVersion(v => v + 1); setRefreshVersion(v => v + 1); }}
                onRemoved={removedId => { removeCatalogItem(removedId); bumpImageServiceEpoch(removedId); setImageServices(previous => previous.filter(item => item.serviceId !== removedId)); setImageServiceVersion(v => v + 1); setRefreshVersion(v => v + 1); }}/>;
            }
            const resource = resources.find(item => item.resourceId === selectedResource && item.kind === catalogKind);
            if (!resource) return null;
            return <ResourceDetail key={resource.resourceId} resource={resource}
              showPrice={pendingPrice === resource.resourceId} onPriceOpened={() => setPendingPrice('')} roles={roles} activities={activities} active canWrite={true} testedOverride={catalogTests[resource.resourceId]} onTested={tested => rememberTest(resource.resourceId, tested)}
              onRemoved={resourceId => { removeCatalogItem(resourceId); setResources(previous => previous.filter(item => item.resourceId !== resourceId)); setRemovedResources(previous => previous.includes(resourceId) ? previous : [...previous, resourceId]); }}
              onUpdated={item => { if (item) setResources(previous => previous.map(existing => existing.resourceId === item.resourceId ? item : existing)); setRefreshVersion(v => v + 1); }}/>;
          })()}
          {(['mcp', 'skill'] as const).map(kind => <ExtensionCreate key={kind} kind={kind} dropped={droppedSkill.current} active={settingsActive && settingsSection === kind && newExtension === kind} trigger={addTrigger.current}
            onCancel={() => setNewExtension(null)}
            onCreated={(added: Resource[]) => { const resource = added[0]!; setResources(previous => [...previous, ...added]); setRefreshVersion(v => v + 1); if (viewRef.current.settingsActive && viewRef.current.settingsSection === kind && viewRef.current.newExtension === kind) { selectAfterChange(resource.resourceId, true); setNewExtension(null); } }}/>)}
          {settingsActive && catalogKind === 'voice' && newVoiceService && <VoiceServiceCreate trigger={addTrigger.current} onCancel={() => { setNewVoiceService(false); restoreServiceSource(true); }} onCreated={(service, tested) => { if (tested !== undefined) rememberTest(service.serviceId, tested); bumpVoiceServiceEpoch(service.serviceId); setVoiceServices(previous => [...previous.filter(item => item.serviceId !== service.serviceId), service]); if (!restoreServiceSource(true, undefined, service.serviceId)) selectAfterChange(service.serviceId, true); setNewVoiceService(false); setVoiceServiceVersion(v => v + 1); setRefreshVersion(v => v + 1); }}/>}
          {settingsActive && catalogKind === 'image' && newImageService && <ImageServiceCreate trigger={addTrigger.current} onCancel={() => { setNewImageService(false); restoreServiceSource(true); }} onCreated={(service, tested) => { if (tested !== undefined) rememberTest(service.serviceId, tested); bumpImageServiceEpoch(service.serviceId); setImageServices(previous => [...previous.filter(item => item.serviceId !== service.serviceId), service]); if (!restoreServiceSource(true, undefined, service.serviceId)) selectAfterChange(service.serviceId, true); setNewImageService(false); setImageServiceVersion(v => v + 1); setRefreshVersion(v => v + 1); }}/>}
          <NewModelSheet active={newModelVisible} title={newServiceRole ? '为' + newServiceRole + '添加模型服务' : source === 'embedding' ? '添加记忆搜索服务' : source === 'engineering' ? '添加工程模型服务' : '添加模型服务'} trigger={addTrigger.current}
            count={[modelName.trim(), modelUrl.trim(), modelSecret, newModelName.trim(), modelAdapter !== 'openai-chat', hasVertexSafety(modelAdapter, modelUrl) && modelSafety !== 'default'].filter(Boolean).length}
            busy={modelBusy} invalid={newModelErrors ? (newModelNameInvalid ? T10.name : newAddress.error || (newModelAddressInvalid ? T10.url : '')) : ''}
            error={modelError} onSave={() => void createModel()} onInvalidSubmit={() => { setNewModelErrors(true); focusNewModelFirstError(); }} onCancel={() => { closeNewModelDraft(); restoreServiceSource(true); }}>
            {group => <>
              <MediaGroup title="连接" group={group}>
                <ModelConnectionInputs embedding={source === 'embedding'} safety={modelSafety} onSafety={setModelSafety} adapter={modelAdapter} address={newAddress} disabled={modelBusy} onAdapter={changeNewModelAdapter}
                  showErrors={newModelErrors} errors={{ address: !modelUrl.trim() ? (newAddress.error || T10.url) : '' }}
                  onAddress={value => { setModelUrl(value); newModelProbe.reset(); }}/>
              </MediaGroup>
              <MediaGroup title="名称" group={group}>
                <div className="config-service-field-one"><Field label="服务名称（必填）" error={newModelErrors && newModelNameInvalid ? T10.name : undefined}><Input disabled={modelBusy} value={modelName} maxLength={200} placeholder="按地址自动填写" aria-label="模型服务名称" required onChange={event => setModelName(event.target.value)}/></Field></div>
              </MediaGroup>
              <MediaGroup title="密钥" group={group}>
                <SecretInput aria-label="模型密钥" placeholder="选填" disabled={modelBusy} value={modelSecret} visible={showNewSecret}
                  onToggleVisible={() => setShowNewSecret(previous => !previous)} onChange={next => { setModelSecret(next); newModelProbe.reset(); }}/>
              </MediaGroup>
              {source !== 'embedding' && <MediaGroup title="默认型号" group={group}>
                <ModelNamePicker settings label="默认型号（选填）" value={newModelName} onChange={value => { setNewModelName(value); newModelProbe.invalidateTest(); }}
                  presets={modelPresets(modelAdapter, modelUrl)} models={newModelProbe.textModels} listBusy={newModelProbe.listBusy} listError={newModelProbe.listError}
                  listLoaded={newModelProbe.listLoaded} testBusy={newModelProbe.testBusy} testNote={newModelProbe.testModel === newModelName ? newModelProbe.testNote : ''}
                  notice={newModelNotice} onRefresh={() => runNewModelProbe('list')} onTest={() => runNewModelProbe('test')} disabled={modelBusy}/>
                {describeCapabilities(newModelProbe.capabilities[newModelName]) && <p className="config-service-form-note">{describeCapabilities(newModelProbe.capabilities[newModelName])}</p>}
              </MediaGroup>}
            </>}
          </NewModelSheet>
          {settingsActive && settingsSection === 'roles' && !roleListError && <RoleStatusCards directory={directory} focusRoleId={statusTarget} onFocused={() => setStatusTarget('')} onConfigureChat={configureChat} roles={roles} activities={activities} resources={resources} voiceServices={voiceServices} imageServices={imageServices} loading={!activityReady || activityRefreshing} error={activityError}
            onRefresh={signal => { setRefreshVersion(value => value + 1); return readActivities(signal); }} onRolesChanged={onRefresh}
            onChanged={item => { if (item.state === 'stopping') requestedStops.current.add(item.roleId); applyActivity(item); }}
            onConfigure={roleId => { setEditId(roleId); setRoleSection('profile'); onNavigate('role-config'); focusSectionHeadingSoon(); }}
            onCreate={() => {
              if (writeController.current?.busy || writeController.current?.resuming) return;
              createOrigin.current = 'settings';
              sheetController.current?.open({ id: 'create-role', title: '新建角色', shape: 'full' });
            }}/>}
          {settingsActive && (settingsSection === 'usage' || returnUsage) && <div hidden={settingsSection !== 'usage'}>
            <Suspense fallback={<LoadingNote label="正在打开用量…"/>}>
              <TokenUsageSection active={settingsSection === 'usage'} onShowPrice={id => changeSection('model', () => {
                setReturnUsage(true);
                setModelKind('model');
                setWorkbenchState(prev => applyWorkspaceNavigationIntent(prev, { key: ++navIntentSeq.current, kind: 'model', resourceId: id }));
                setPendingPrice(id);
              })}/>
            </Suspense>
          </div>}
          {settingsActive && settingsSection === 'user-profile' && <UserProfileSettings/>}
          {settingsActive && settingsSection === 'engineering' && <Suspense fallback={<LoadingNote label="正在打开工程设置…"/>}>
            <EngineeringSection newResourceId={engineeringSource} onResourceHandled={() => setEngineeringSource('')} models={resources.filter(item => item.kind === 'model' && item.enabled)}
              catalogError={resourceError} catalogReady={catalogReady.resources} onAddService={() => changeSection('model', () => {
                serviceSource.current = { source: 'engineering', direct: true };
                setModelKind('model'); setNewModel(true);
              })}/>
          </Suspense>}
          {(mobileVisible || mobileVisited) && <Activity mode={mobileVisible ? 'visible' : 'hidden'}>
          <div className="config-prose config-mobile-page" hidden={!mobileVisible}>
            <header className="config-sec-head"><h2 tabIndex={-1}>手机连接</h2></header>
            <MobileDevicesGroup/>
          </div></Activity>}
          {settingsActive && settingsSection === 'embedding' && <div className="config-prose config-local-page">
            <header className="config-sec-head"><h2 tabIndex={-1}>记忆搜索</h2>
              <Button size="sm" variant="ghost" onClick={() => changeSection('model', undefined, true)}>返回模型服务</Button>
            </header>
            <MemoryEmbeddingGroup active initialDraft={embeddingDraft} discardToken={draftState.localDiscardToken} onDraftChange={setEmbeddingDraft}
              onSaving={setEmbeddingSaving} focusOnReturn={focusEmbedding || !!embeddingDraft?.enabled}
              onAddService={draft => changeSection('model', () => {
                setEmbeddingDraft(draft);
                serviceSource.current = { source: 'embedding', direct: true };
                setModelKind('model'); setNewModel(true);
              })} models={resources.filter(item => item.kind === 'model' && item.enabled).map(item => ({ resourceId: item.resourceId, name: item.name, protocol: typeof item.config?.protocol === 'string' ? item.config.protocol : undefined }))}/>
          </div>}
          {settingsActive && settingsSection === 'local' && <div className="config-prose config-local-page" ref={localPageRef}><header className="config-sec-head"><h2 tabIndex={-1}>本机</h2></header>
            <nav className="config-local-nav" ref={localNavRef} aria-label="本机设置分类">
              {LOCAL_ANCHORS.map(({ id, label, shortLabel }) => {
                const dirty = (id === 'network' && Boolean(proxyDraft));
                return <ControlButton
                  key={id}
                  className="config-local-anchor"
                  data-local-anchor={id}
                  data-selected={localAnchor === id}
                  aria-current={localAnchor === id ? 'true' : undefined}
                  aria-label={`${label}${dirty ? '，有未保存的改动' : ''}`}
                  onClick={() => goLocal(id, { smooth: true })}
                >
                  <span className="config-local-label-full">{label}</span>
                  <span className="config-local-label-short" aria-hidden="true">{shortLabel}</span>
                  {dirty && <i className="config-local-dirty-dot" aria-hidden="true"/>}
                </ControlButton>;
              })}
            </nav>
            <div className="config-grp" id="config-local-appearance"><div className="config-grp-label"><b>外观与动效</b><small>立即生效</small></div><div className="config-grp-fields"><Field label="动效偏好"><Select value={motion.preference} onChange={event => motion.select(event.target.value as MotionPreference)}><option value="system">跟随系统</option><option value="reduced">减少动效</option><option value="full">完整动效</option></Select></Field></div></div>
            <div className="config-grp" id="config-local-notifications">
              <div className="config-grp-label"><b>来信通知</b><small>立即生效</small></div>
              <div className="config-grp-fields">
                <Switch layout="trailing" hideValue label="最小化或隐藏时通知我新来信" checked={shareNotifications}
                  onCheckedChange={enabled => { setShareNotifications(enabled); saveShareNotifications(enabled); }}/>
              </div>
            </div>
            <NetworkProxyGroup active={localVisible} initialDraft={proxyDraft} discardToken={draftState.localDiscardToken} onDraftChange={setProxyDraft} onSaving={setProxySaving}/>
            <div className="config-grp" id="config-local-connection"><div className="config-grp-label"><b>版本与连接</b></div><div className="config-grp-fields config-local-values">
              <div><span>资源读取</span><StatusDot status={resourceError ? 'error' : catalogReady.resources ? 'ok' : 'off'} label={resourceError ? T26.failed : catalogReady.resources ? T26.connected : '正在读取…'}/>{resourceError && <SettingsRefresh label="重试连接" success="资源读取已刷新" disabled={!catalogReady.resources} onRefresh={async signal => {
                setCatalogReady(previous => ({ ...previous, resources: false }));
                try {
                  const response = await api<{ items: Resource[] }>('/v1/resources', { signal });
                  if (signal.aborted) return false;
                  setResources(response.items); setResourceError('');
                  return true;
                } catch (error) { if (!signal.aborted) setResourceError(errorText(error)); return false; }
                finally { setCatalogReady(previous => ({ ...previous, resources: true })); }
              }}/>}
              </div>
              <div><span>版本</span><b>{desktop.version}</b>
                {desktop.canOpenLogs && <Button size="sm" icon="folder" onClick={async () => {
                  try {
                    const result = await window.nowadaysDesk?.openBackendLogs();
                    setLogsError(result?.ok ? '' : result?.message || '无法打开日志目录。');
                  } catch { setLogsError('无法打开日志目录。'); }
                }}>打开日志目录</Button>}
              </div>
              {logsError && <p role="alert">{logsError}</p>}
            </div></div></div>}

        </div>
        <footer className="config-leaf-foot" id="config-leaf-actions" data-empty={!materialActions && (!roleActive || !dirtyScopes?.profile) ? 'true' : undefined}><span className="config-leaf-foot-label" hidden={!!materialActions}>{roleActive && dirtyScopes?.profile ? roleSection === 'profile' ? T6.state(profileCounts[editId] ?? 0) : T7(['设定']) : ''}</span>{roleActive && dirtyScopes?.profile && roleSection !== 'profile' && !materialActions && <button type="button" className="config-sheet-link" onClick={() => changeSection('profile')}>回去保存</button>}</footer>
        {/* 工作区级纸笺（T37／新建角色）挂在右页内：与分区纸笺共用双层压暗、右页承载与外部点击关闭（R11-3）。 */}
        <WorkspaceSheets resources={resources} pendingSwitch={pendingSwitch} clearPendingSwitch={() => setPendingSwitch(null)} onSwitch={roleId => { draftState.discardRole(editId); applyRoleAndFocus(roleId); }} onCreated={createFromSheet}/>
      </section>
    </div>
  </div></TransferContext.Provider></SheetProvider></WriteProvider>;
}
