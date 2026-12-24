import { version as desktopVersion } from '../../../package.json';
import { describeCapabilities } from '../components/model/model-catalog';
import { errorText } from '../lib/error-text';
import { ExtensionCreate } from '../components/config/ExtensionImport';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { api } from '../api';
import type { RoleDetail, RoleListItem } from '../types';
import { readShareNotifications, saveShareNotifications } from '../conversation/share-notice';
import { Button, Switch, ControlButton, Field, Icon, type IconName, Input, LiveAnnouncer, Select, StatusDot, readMotionTime, readMotionValue, useMotionPolicy } from '../ui';
import { readMotionPx, type MotionPreference } from '../ui/motion';
import { wardrobeCover } from '../outfit-display';
import { RolePortrait } from '../components/RolePortrait';
import { SheetProvider, type SheetContextValue } from '../components/config/sheet/sheet-context';
import { WriteProvider, WriteResultNotice, useWrite } from '../components/config/write-runner';
import { useRoleActivity } from '../activity/role-activity';
import { MediaGroup } from '../components/config/MediaSheet';
import {
  ServiceIndex,
  ServiceIndexState,
  serviceHost,
  serviceProbeNotice,
  serviceStatus,
  type ServiceIndexEntry,
  type ServiceKind,
} from '../components/config/ServiceParts';
import { sweepSavedElement } from '../components/config/sheet/save-feedback';
import { T6, T7, T10, T16, T26, T32 } from '../components/config/config-texts';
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
import { TokenUsageSection } from '../components/config/TokenUsageSection';
import { TransferContext } from '../components/config/RoleTransferModal';
import { useRoleDirectory } from '../components/config/use-role-directory';
import { UserProfileSettings } from '../components/config/UserProfileSettings';
import { EngineeringSection } from '../components/config/EngineeringSection';
import { useSettingsDrafts } from '../components/config/use-settings-drafts';
import { canRestoreConfigFocus } from '../components/config/restore-focus';
import { NetworkProxyGroup } from '../components/config/NetworkProxyGroup';
import { MemoryEmbeddingGroup } from '../components/config/MemoryEmbeddingGroup';
import { BrowserSettings } from '../components/config/BrowserSettings';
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
  wideSection,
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

const settingsIcons: Record<SettingsSection, IconName> = {
  model: 'slots', mcp: 'package', skill: 'notebook', roles: 'accounts',
  usage: 'activity', local: 'settings', engineering: 'terminal', 'user-profile': 'user',
};

type Props = { onOpenChat: (roleId: string) => void; page: string; roles: RoleListItem[]; currentId: string; roleListError: string; retryingRoles: boolean; onRetryRoles: () => void; onRoleDeleted: (id: string) => void; onRefresh: () => Promise<void>; onNavigate: (page: string) => void; navigationGuard?: MutableRefObject<ConfigNavigationGuard | null>; footerLeft?: HTMLElement | null; footerRight?: HTMLElement | null; workspaceRequest?: (WorkspaceRequest & { key: number }) | null; onConfigureResource: (roleId: string, resourceId: string) => void; onWorkspaceRequestHandled?: (key: number) => void };

/** 两页常驻以保留跨页草稿；编辑对象绝不隐式改变当前角色（DL-147）。 */
export function SettingsWorkspace({ onOpenChat, page, roles, currentId, roleListError, retryingRoles, onRetryRoles, onRoleDeleted, onRefresh, onNavigate, navigationGuard, footerLeft, footerRight, workspaceRequest, onConfigureResource, onWorkspaceRequestHandled }: Props) {
  const motion = useMotionPolicy();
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
  const indexRef = useRef<HTMLElement>(null);
  const lastIndexSection = useRef<SettingsSection | null>(null);
  const sectionAnimations = useRef<Animation[]>([]);
  const sectionSequence = useRef(0);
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
  const [selectedResource, setSelectedResource] = useState('');
  const lastCatalogSelection = useRef<Partial<Record<ServiceKind, string>>>({});
  const [visitedResources, setVisitedResources] = useState<string[]>([]);
  const [modelKind, setModelKind] = useState<'model' | 'voice' | 'image'>('model');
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
  const [extensionRole, setExtensionRole] = useState('');
  const [returnTool, setReturnTool] = useState('');
  const [engineeringSource, setEngineeringSource] = useState('');
  const [focusEmbedding, setFocusEmbedding] = useState(false);
  const [pendingPrice, setPendingPrice] = useState('');
  const [returnUsage, setReturnUsage] = useState(false);
  const [requestedService, setRequestedService] = useState('');
  const localVisible = page === 'settings' && settingsSection === 'local';
  const anchorLock = useRef<{ id: string; top: number } | null>(null);
  useEffect(() => {
    if (!localVisible || !window.nowadaysDesk?.desktopInfo) return;
    let active = true;
    setLogsError('');
    void window.nowadaysDesk.desktopInfo().then(info => { if (active) setDesktop(info); })
      .catch(() => { if (active) setDesktop({ version: desktopVersion, canOpenLogs: false }); });
    return () => { active = false; };
  }, [localVisible]);
  const goLocal = (id: string) => {
    const host = contentRef.current;
    const group = document.getElementById('config-local-' + id);
    if (!host || !group) return;
    host.scrollTop = id === 'appearance' ? 0 : host.scrollTop + group.getBoundingClientRect().top - host.getBoundingClientRect().top;
    anchorLock.current = { id, top: host.scrollTop };
    setLocalAnchor(id);
  };
  useLayoutEffect(() => {
    if (!localVisible) return;
    const host = contentRef.current;
    if (!host) return;
    goLocal(localAnchor);
    const sync = () => {
      if (anchorLock.current && Math.abs(anchorLock.current.top - host.scrollTop) < 1) return;
      anchorLock.current = null;
      const line = host.getBoundingClientRect().top + 20;
      const current = [...host.querySelectorAll<HTMLElement>('.config-local-page .config-grp[id]')]
        .filter(group => group.getBoundingClientRect().top <= line).at(-1);
      const bottom = host.scrollTop > 0 && host.scrollTop + host.clientHeight >= host.scrollHeight - 1;
      setLocalAnchor(bottom ? 'connection' : current?.id.replace('config-local-', '') ?? 'appearance');
    };
    host.addEventListener('scroll', sync);
    return () => host.removeEventListener('scroll', sync);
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
      setLocalAnchor('memory-embedding');
      setSettingsSection('local');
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
  const directory = useRoleDirectory(settingsActive && (settingsSection === 'roles' || settingsSection === 'skill'), roles, refreshVersion);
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
      if (workspaceRequest.resourceId) setRequestedService(workspaceRequest.resourceId);
      if (workspaceRequest.modelKind) setModelKind(workspaceRequest.modelKind);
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
  useLayoutEffect(() => {
    const previous = lastIndexSection.current;
    lastIndexSection.current = settingsActive ? settingsSection : null;
    if (!settingsActive || !previous || previous === settingsSection || wideSection(previous) || wideSection(settingsSection)) return;
    const element = indexRef.current;
    if (!element) return;
    const duration = readMotionTime(element, '--nd-semantic-motion-component', 220);
    if (duration <= 0) return;
    const animation = element.animate([{ opacity: 0 }, { opacity: 1 }], { duration, easing: readMotionValue(element, '--nd-semantic-motion-ease-out', 'ease-out') });
    return () => animation.cancel();
  }, [settingsActive, settingsSection, motion.reduced]);
  useEffect(() => {
    if (newModelVisible) return;
    newModelProbe.clearLog();
    setModelError('');
    setShowNewSecret(false);
    setNewModelErrors(false);
  }, [newModelVisible, newModelProbe.clearLog]);
  const openSettings = (section: SettingsSection, options?: OpenSettingsOptions) => {
    serviceSource.current = options?.editor ? {
      source: { roleId: editId, target: options.editor },
      direct: !!(options.newModel || options.newVoiceService || options.newImageService),
    } : null;
    setNewModel(!!options?.newModel);
    setNewExtension(null);
    setNewVoiceService(Boolean(options?.newVoiceService));
    setNewImageService(Boolean(options?.newImageService));
    if (options?.modelKind) {
      setModelKind(options.modelKind);
    }
    if (section === 'roles') setStatusTarget(options?.resourceId ?? editId);
    else if (options?.resourceId) setRequestedService(options.resourceId);
    if (section === 'skill' || section === 'mcp') setExtensionRole(editId);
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
  const chosen = roles.find(role => role.roleId === editId);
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
        const to = roles.find(role => role.roleId === roleId)?.displayName || '该角色';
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
  // 书脊普通切换只过渡正文；设置角色状态改变整本书的列宽，因此连同书脊与底栏一起过渡。
  const changeSection = (id: string, onEntered?: () => void) => {
    if (proxySaving || embeddingSaving) return;
    const apply = (takeFocus = false) => {
      const currentSection = roleActive ? roleSection : settingsSection;
      if (currentSection === id) { cancelWorkspaceMotion(); return; }
      const content = contentRef.current;
      const currentWide = wideSection(currentSection);
      const nextWide = wideSection(id);
      const full = settingsActive && currentWide !== nextWide;
      const targets = () => full ? [...document.querySelectorAll<HTMLElement>('.studio-shell :is(.config-stage,.config-index,.config-leaf,#config-footer-left,#config-footer-right)')].filter(item => item.offsetParent !== null) : content ? [content] : [];
      animateWorkspaceChange(targets, sequence => {
        if (id !== 'model') { setPendingPrice(''); setReturnUsage(false); setRequestedService(''); }
        if (id !== 'local') setFocusEmbedding(false);
        onEntered?.();
        if (roleActive) { setStagePreview(null); setRoleSection(id as RoleSection); }
        else setSettingsSection(id as SettingsSection);
        if (content) content.scrollTop = 0;
        if (takeFocus) focusSectionHeadingSoon(sequence);
      });
    };
    const current = sheetController.current;
    if (current?.sheet) current.requestClose(() => apply(true));
    else if (!current?.closing && !writeController.current?.busy) apply();
  };
  useLayoutEffect(() => { if (motion.reduced) sectionAnimations.current.forEach(animation => animation.cancel()); }, [motion.reduced]);
  const lastPage = useRef(page);
  useLayoutEffect(() => {
    const previous = lastPage.current;
    lastPage.current = page;
    if (page === 'settings') {
      setReturnUsage(false);
      setExtensionRole(previous === 'role-config' ? editId : currentId);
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
  useEffect(() => {
    if (!catalogKind) return;
    const ids = catalogKind === 'voice' ? voiceServices.map(item => item.serviceId) : catalogKind === 'image' ? imageServices.map(item => item.serviceId)
      : resources.filter(item => item.kind === catalogKind).map(item => item.resourceId);
    if (requestedService) {
      if (ids.includes(requestedService)) {
        setSelectedResource(requestedService);
        setRequestedService('');
        return;
      }
      if (!(catalogKind === 'voice' ? catalogReady.voice : catalogKind === 'image' ? catalogReady.image : catalogReady.resources)) return;
      setRequestedService('');
      setPendingPrice('');
    }
    if (ids.includes(selectedResource)) {
      lastCatalogSelection.current[catalogKind] = selectedResource;
      return;
    }
    const previous = lastCatalogSelection.current[catalogKind];
    setSelectedResource(previous && ids.includes(previous) ? previous : ids[0] || '');
  }, [catalogKind, resources, selectedResource, voiceServices, imageServices, requestedService, catalogReady]);
  useEffect(() => { if (resources.some(item => item.resourceId === selectedResource)) setVisitedResources(previous => previous.includes(selectedResource) ? previous : [...previous, selectedResource]); }, [resources, selectedResource]);
  const catalogSource = catalogKind === 'voice' || catalogKind === 'image' ? catalogKind : 'resources';
  const catalogError = catalogSource === 'voice' ? voiceServiceError : catalogSource === 'image' ? imageServiceError : resourceError;
  const catalogLoading = !catalogReady[catalogSource];
  const skillUsers = (resource: Resource) => roles.filter(role =>
    directory.get(role.roleId)?.some(binding => binding.enabled && binding.resourceId === resource.resourceId)
  ).map(role => role.displayName).join('、');
  const indexEntries: ServiceIndexEntry[] = catalogKind === 'voice' ? voiceServices.map(item => ({
    id: item.serviceId, name: item.name, subtitle: `${item.config.defaultEngine || '自动引擎'} · ${serviceHost(item.config.baseUrl)}`, status: serviceStatus(item.enabled, catalogTests[item.serviceId] ?? undefined),
  })) : catalogKind === 'image' ? imageServices.map(item => ({
    id: item.serviceId, name: item.name, subtitle: `${savedImageModelOf(item).replace(/\.safetensors$/, '') || '未设默认模型'} · ${serviceHost(item.config.baseUrl)}`, status: serviceStatus(item.enabled, catalogTests[item.serviceId] ?? null),
  })) : filtered.map(item => ({
    id: item.resourceId, name: item.name,
    subtitle: item.kind === 'model' ? `${savedModelNameOf(item) || '未选模型'} · ${serviceHost(String(item.config.baseUrl ?? ''))}`
      : item.kind === 'mcp' ? item.config.command === 'nowadays-browser' ? '内置受管 MCP' : item.config.transport === 'streamable-http' ? `远程 MCP · ${serviceHost(String(item.config.url ?? ''))}` : '本地 MCP'
      : skillUsers(item) || (item.officialSkill ? '应用内置' : '尚未启用'),
    status: serviceStatus(item.enabled, item.kind === 'model' ? item.resourceId in catalogTests ? catalogTests[item.resourceId] : item.lastTest && !item.lastTest.stale ? item.lastTest.ok : null : undefined),
  }));
  const afterSheetClose = (action: () => void) => {
    const sheet = sheetController.current;
    if (sheet?.sheet) sheet.requestClose(action);
    else if (!sheet?.closing && !writeController.current?.busy) action();
  };
  const changeServiceKind = (kind: typeof modelKind) => {
    if (kind === modelKind) { cancelWorkspaceMotion(); return; }
    afterSheetClose(() => {
      const surfaces = () => [contentRef.current, indexRef.current?.querySelector<HTMLElement>('.config-index-list')]
        .filter((item): item is HTMLElement => Boolean(item));
      animateWorkspaceChange(surfaces, () => {
        setModelKind(kind);
        setNewModel(false);
        setNewVoiceService(false);
        setNewImageService(false);
        for (const element of surfaces()) element.scrollTop = 0;
      });
    });
  };
  const selectAfterChange = (id: string, sweep: boolean) => {
    catalogFocus.current = { id, sweep };
    setSelectedResource(id);
  };
  useEffect(() => {
    const next = catalogFocus.current;
    if (!settingsActive || !next || selectedResource !== next.id) return;
    catalogFocus.current = null;
    requestAnimationFrame(() => {
      const entry = next.id ? document.querySelector<HTMLElement>(`.config-index-item[data-resource-id="${CSS.escape(next.id)}"]`) : document.querySelector<HTMLElement>('.config-leaf-body h2');
      entry?.scrollIntoView({ block: 'nearest' });
      entry?.focus({ preventScroll: true });
      if (next.sweep) {
        sweepSavedElement(entry);
        sweepSavedElement(document.querySelector<HTMLElement>('.config-prose:not([hidden]) .config-service-head'));
      }
    });
  }, [settingsActive, selectedResource]);
  const removeCatalogItem = (id: string) => {
    const index = indexEntries.findIndex(entry => entry.id === id);
    if (index >= 0) writeController.current?.reportResult(`已删除「${indexEntries[index].name}」`);
    const next = indexEntries[index + 1]?.id ?? indexEntries[index - 1]?.id ?? '';
    selectAfterChange(next, false);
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
  const currentRoleName = roles.find(role => role.roleId === currentId)?.displayName;
  const sectionTitle = (roleActive ? roleSections : settingSections).find(item => item[0] === (roleActive ? roleSection : settingsSection))?.[1];
  const dirtyScopes = roleDirty[editId];
  const materialActions = roleActive && ((roleSection === 'worldbooks' && dirtyScopes?.worldbooks) || (roleSection === 'presets' && dirtyScopes?.presets));
  return <WriteProvider roleName={id => roleDisplayName(roles, id)} onActivityChanged={() => setRefreshVersion(v => v + 1)}><SheetProvider controller={sheetController}><TransferContext.Provider value={{ resources, voiceServices, imageServices, onImported: onRefresh, onActivityChanged: readActivities }}><div className="config-workspace" data-ui-theme="xiacheng" data-ui-preset={preset} hidden={!roleActive && !settingsActive}>
    <h1 className="sr-only">{roleActive ? '角色配置' : '设置'}</h1>
    <LiveAnnouncer/>
    <WriteResultNotice/>
    {(roleActive || settingsActive) && <ConfigThemeTransition/>}
    <PausedRolesFooter roles={roles} controller={writeController}/>
    {footerLeft && roleActive && createPortal(<>
      {currentRoleName && currentId !== editId && <span className="config-current-chat" title={currentRoleName}><Icon name="messages" size={16}/>当前对话 · {currentRoleName}</span>}
      <RoleFooterIdentity role={chosen} activity={activities.find(item => item.roleId === editId)} error={!!activityError} englishName={drafts[editId]?.payload.englishName}/></>, footerLeft)}
    {footerRight && roleActive && (!roleListError || roles.length > 0) && createPortal( <div className="config-footer-tools"><span className="config-edit-label">正在编辑</span><Select ref={switchRef as React.RefObject<HTMLSelectElement>} className="config-role-switch" aria-label="正在编辑的角色" value={editId} onChange={event => { const next = event.target.value; event.target.value = editId; switchRole(next); }}>
      {roles.map(role => { const state = activities.find(item => item.roleId === role.roleId)?.state; return <option key={role.roleId} value={role.roleId}>{role.displayName}{state === 'stopped' ? '（已停止）' : state === 'stopping' ? '（收尾中）' : state === 'active' ? '（活动中）' : ''}</option>; })}
      {!roleListError && <option value="__new">＋ 新建角色…</option>}
    </Select></div>, footerRight)}
    <div className="config-book" data-section={roleActive ? roleSection : settingsSection} data-layout={settingsActive && wideSection(settingsSection) ? 'wide' : settingsActive ? 'catalog' : 'role'}>
      <div className="config-book-surface" aria-hidden="true"><div className="config-paper-left"/><div className="config-gutter"/><div className="config-paper-right"/><div className="config-grain"/><div className="config-thread"><i/><i/></div></div>
      {roleActive && <aside className="config-stage"><figure className="config-plate">
        <RolePortrait framing="bust" wardrobe={roleSection === 'look'} key={editId} roleId={editId} version={refreshVersion} randomSection={roleSection === 'look' ? undefined : roleSection}
          previewAssetId={stagePreview?.roleId === editId && roleSection === 'look' ? stagePreview.assetId : undefined} />
      </figure>
        {chosen && <div className="config-byline"><strong title={chosen.displayName}>{chosen.displayName}</strong>
          <span>{activities.find(item => item.roleId === editId)?.state === 'stopped' ? '已停止' : activities.find(item => item.roleId === editId)?.state === 'active' ? '活动中' : ''}</span>
        </div>}
      </aside>}
      <nav className="config-tabs" data-role-tabs={roleActive || undefined} aria-label={roleActive ? '角色配置分区' : '设置分区'} onKeyDown={event => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
        const current = tabs.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + tabs.length) % tabs.length;
        event.preventDefault(); tabs[next]?.focus();
      }}>{(roleActive ? roleSections : settingSections).map(([id, title]) => <ControlButton key={id} aria-current={(roleActive ? roleSection : settingsSection) === id ? 'page' : undefined} aria-label={`${id === 'quota' ? '额度' : title}${(settingsActive && id === 'local' && (proxyDraft || embeddingDraft)) || roleActive && (dirtyScopes?.[id as keyof RoleDirty] || (id === 'models' && (dirtyScopes?.voice || dirtyScopes?.image))) ? '，有未保存的改动' : ''}`} onClick={() => changeSection(id)}>
        {!roleActive && <Icon name={settingsIcons[id as SettingsSection]} size={17}/>}
        <strong>{id === 'quota' ? '额度' : title}</strong>{((settingsActive && id === 'local' && Boolean(proxyDraft || embeddingDraft)) || roleActive && (dirtyScopes?.[id as keyof RoleDirty] || (id === 'models' && (dirtyScopes?.voice || dirtyScopes?.image)))) && <i className="tab-dot" aria-hidden="true"/>}</ControlButton>)}</nav>
      {!roleActive && <aside className="config-index" ref={indexRef}>
        {!wideSection(settingsSection) && <div className="config-index-caption">
          <strong>{settingsSection === 'local' ? '本机选项' : settingsSection === 'skill' ? '技能目录' : settingsSection === 'mcp' ? '工具目录' : '服务目录'}</strong>
          {catalogKind && !catalogLoading && !catalogError && <span>{indexEntries.length} 项</span>}
        </div>}
        {settingsSection === 'model' && <div className="config-index-heading"><div className="config-kind-tabs" role="group" aria-label="模型分类" data-active={modelKind}><i aria-hidden="true"/>{([['model', '对话与通用'], ['voice', '语音'], ['image', '生图']] as const).map(([id, label]) => <ControlButton key={id} aria-pressed={modelKind === id} onClick={() => changeServiceKind(id)}>{label}</ControlButton>)}</div></div>}
        {settingsSection === 'local' ? <div className="config-index-list">{([['appearance','外观与动效'], ['notifications','来信通知'], ['browser','浏览器与登录'], ['network','网络代理'], ['memory-embedding','记忆搜索'], ['connection','版本与连接']] as const).map(([id, label], index) => <ControlButton key={id} className="config-index-item config-local-anchor" data-selected={localAnchor === id} aria-current={localAnchor === id ? 'true' : undefined} onClick={() => goLocal(id)}><small>{String(index + 1).padStart(2, '0')}</small><strong>{label}{(id === 'network' && proxyDraft || id === 'memory-embedding' && embeddingDraft) ? ' · 未保存' : ''}</strong></ControlButton>)}</div>
          : catalogKind && <ServiceIndex kind={catalogKind} entries={indexEntries} selected={selectedResource} loading={catalogLoading} onSelect={id => { if (id !== selectedResource) afterSheetClose(() => setSelectedResource(id)); }} onAdd={addCatalogItem}/>}
      </aside>}
      <section className="config-leaf"><header className="config-leaf-head">{roleActive ? <>
        <div className="config-crumb">角色配置 <i>/</i> <b>{sectionTitle}</b></div>
        {returnTool && roleSection === 'ext' && <ControlButton className="config-return-link" onClick={() => afterSheetClose(() => openSettings('mcp', { resourceId: returnTool }))}><Icon name="chev-left" size={14}/>返回浏览器登录</ControlButton>}
        {roleOrigin && <ControlButton className="config-return-link" onClick={() => navigationGuard?.current?.(roleOrigin, () => onNavigate(roleOrigin))}><Icon name="chev-left" size={14}/>{roleOrigin === 'extensions' ? '返回扩展' : '返回对话'}</ControlButton>}
      </> : <>
        <div className="config-crumb">设置 <i>/</i> <b>{settingSections.find(([id]) => id === settingsSection)?.[2]}</b></div>
        <ControlButton className="config-return-link" onClick={() => afterSheetClose(() => {
          if (returnUsage) { changeSection('usage'); return; }
          if (returnFromSettings === 'conversation') { navigationGuard?.current?.('conversation', () => onNavigate('conversation')); return; }
          if (returnFromSettings === 'extensions' || returnFromSettings === 'story') { navigationGuard?.current?.('extensions', () => onNavigate('extensions')); return; }
          if (!restoreServiceSource()) { onNavigate('role-config'); focusSectionHeadingSoon(); }
        })}><Icon name="chev-left" size={14}/>{returnUsage ? '返回用量' : returnFromSettings === 'conversation' ? '返回对话' : returnFromSettings === 'story' ? '返回故事' : returnFromSettings === 'extensions' ? '返回扩展' : returnFromSettings ? '返回角色配置' : '角色配置'}</ControlButton>
      </>}</header>
        <div className="config-leaf-body" ref={contentRef}>
          {roleListError && <p role="alert" className="config-delete-notice">角色列表同步失败：{roleListError} <button type="button" disabled={retryingRoles} aria-busy={retryingRoles} onClick={onRetryRoles}>重试读取角色列表</button></p>}
          {roleActive && createdId && chosen?.roleId === createdId && roleSection === 'profile' &&
            <div className="config-chat-next"><Button size="sm" icon="messages" onClick={() => configureChat(createdId)}>为{chosen.displayName}配置对话</Button></div>}
          {visited.filter(id => roles.some(role => role.roleId === id)).map(id => <RoleEditor resourcesReady={catalogReady.resources} key={id} roleId={id} onOpenChat={() => onOpenChat(id)} openPresetDetails={roleOrigin === 'conversation' && requestScene && roleSection === 'presets' && editId === id} editorRequest={editorRequest?.roleId === id ? editorRequest : null} onEditorHandled={() => setEditorRequest(null)} roleCount={roles.length} active={roleActive && editId === id} activity={activities.find(item => item.roleId === id)} activityLoading={!activityError && (!activityReady || activityRefreshing)} voiceServiceVersion={voiceServiceVersion} voiceServiceEpochs={voiceServiceEpochs} imageServiceVersion={imageServiceVersion} imageServiceEpochs={imageServiceEpochs} section={roleSection} draft={drafts[id]} setDraft={draft => setDrafts(previous => ({ ...previous, [id]: draft }))} resources={resources} removedResources={removedResources} resourceError={resourceError} onEditorState={updateEditorState} onOpenSettings={openSettings} onPreviewOutfit={outfit => setStagePreview({ roleId: id, assetId: wardrobeCover(outfit)?.assetId ?? null })} onPreviewAsset={assetId => setStagePreview({ roleId: id, assetId })} onClearPreview={() => setStagePreview(previous => previous?.roleId === id ? null : previous)} onChangeSection={changeSection} onDeleted={async (roleId, keepHistory, filesRemoved) => { const removedIndex = roles.findIndex(item => item.roleId === roleId); const nextRole = roles[removedIndex + 1] ?? roles[removedIndex - 1]; if (nextRole) setEditId(nextRole.roleId); onRoleDeleted(roleId); setStagePreview(previous => previous?.roleId === roleId ? null : previous); const message = keepHistory ? '角色已移除，记忆与对话数据保留在本机目录。' : filesRemoved ? '角色及其本机数据已删除。' : '角色已移除，部分文件尚待清理，后端将继续处理。'; writeController.current?.reportResult(message, !keepHistory && !filesRemoved ? 'warning' : 'success'); await onRefresh(); setDrafts(previous => { const next = { ...previous }; delete next[roleId]; return next; }); setRefreshVersion(v => v + 1); focusSectionHeadingSoon(); }} onRefresh={async () => { await onRefresh(); setRefreshVersion(v => v + 1); }} />)}
          {roleActive && !roleListError && !editId && <p>还没有角色，可以从下方新建一位。</p>}
          {visitedResources.map(id => {
            const resource = resources.find(item => item.resourceId === id);
            if (!resource) return null;
            const visible = settingsActive && !catalogError && id === selectedResource && resource.kind === catalogKind;
            return <ResourceDetail key={id} resource={resource}
              targetRole={roles.find(role => role.roleId === extensionRole)?.roleId ?? currentId}
              onSelectRole={setExtensionRole} onConfigure={roleId => onConfigureResource(roleId, id)}
              showPrice={visible && pendingPrice === id} onPriceOpened={() => setPendingPrice('')} roles={roles} activities={activities} active={visible} canWrite={true} testedOverride={catalogTests[id]} onTested={tested => rememberTest(id, tested)}
              onRemoved={resourceId => { removeCatalogItem(resourceId); setResources(previous => previous.filter(item => item.resourceId !== resourceId)); setRemovedResources(previous => previous.includes(resourceId) ? previous : [...previous, resourceId]); }}
              onUpdated={item => { if (item) setResources(previous => previous.map(existing => existing.resourceId === item.resourceId ? item : existing)); setRefreshVersion(v => v + 1); }}/>;
          })}
          {(['mcp', 'skill'] as const).map(kind => <ExtensionCreate key={kind} kind={kind} dropped={droppedSkill.current} active={settingsActive && settingsSection === kind && newExtension === kind} trigger={addTrigger.current}
            onCancel={() => setNewExtension(null)}
            onCreated={(added: Resource[]) => { const resource = added[0]!; setResources(previous => [...previous, ...added]); setRefreshVersion(v => v + 1); if (viewRef.current.settingsActive && viewRef.current.settingsSection === kind && viewRef.current.newExtension === kind) { selectAfterChange(resource.resourceId, true); setNewExtension(null); } }}/>)}
          {settingsActive && catalogKind && (catalogLoading || catalogError || !indexEntries.length) && <ServiceIndexState kind={catalogKind} loading={catalogLoading} error={catalogError} onRetry={() => {
            setCatalogReady(previous => ({ ...previous, [catalogSource]: false }));
            setRefreshVersion(v => v + 1);
          }}/>}
          {settingsActive && catalogKind === 'voice' && !catalogError && voiceServices.some(item => item.serviceId === selectedResource) && <VoiceServiceDetail key={selectedResource} service={voiceServices.find(item => item.serviceId === selectedResource)} activities={activities} roles={roles}
            tested={catalogTests[selectedResource]} onTested={tested => rememberTest(selectedResource, tested)}
            onUpdated={(changedId, updated) => { if (updated) setVoiceServices(previous => previous.map(item => item.serviceId === updated.serviceId ? updated : item)); bumpVoiceServiceEpoch(changedId); setVoiceServiceVersion(v => v + 1); setRefreshVersion(v => v + 1); }}
            onRemoved={removedId => { removeCatalogItem(removedId); bumpVoiceServiceEpoch(removedId); setVoiceServices(previous => previous.filter(item => item.serviceId !== removedId)); setVoiceServiceVersion(v => v + 1); setRefreshVersion(v => v + 1); }}/>}
          {settingsActive && catalogKind === 'image' && !catalogError && imageServices.some(item => item.serviceId === selectedResource) && <ImageServiceDetail key={selectedResource} service={imageServices.find(item => item.serviceId === selectedResource)} activities={activities} roles={roles}
            tested={catalogTests[selectedResource]} onTested={tested => rememberTest(selectedResource, tested)}
            onUpdated={(changedId, updated) => { if (updated) setImageServices(previous => previous.map(item => item.serviceId === updated.serviceId ? updated : item)); bumpImageServiceEpoch(changedId); setImageServiceVersion(v => v + 1); setRefreshVersion(v => v + 1); }}
            onRemoved={removedId => { removeCatalogItem(removedId); bumpImageServiceEpoch(removedId); setImageServices(previous => previous.filter(item => item.serviceId !== removedId)); setImageServiceVersion(v => v + 1); setRefreshVersion(v => v + 1); }}/>}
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
            <TokenUsageSection active={settingsSection === 'usage'} onShowPrice={id => changeSection('model', () => {
              setReturnUsage(true);
              setModelKind('model');
              setRequestedService(id);
              setPendingPrice(id);
            })}/>
          </div>}
          {settingsActive && settingsSection === 'user-profile' && <UserProfileSettings/>}
          {settingsActive && settingsSection === 'engineering' && <EngineeringSection newResourceId={engineeringSource} onResourceHandled={() => setEngineeringSource('')} models={resources.filter(item => item.kind === 'model' && item.enabled)}
            catalogError={resourceError} catalogReady={catalogReady.resources} onAddService={() => changeSection('model', () => {
              serviceSource.current = { source: 'engineering', direct: true };
              setModelKind('model'); setNewModel(true);
            })}/>}
          {settingsActive && settingsSection === 'local' && <div className="config-prose config-local-page"><header className="config-sec-head"><h2 tabIndex={-1}>本机</h2></header>
            <div className="config-grp" id="config-local-appearance"><div className="config-grp-label"><b>外观与动效</b><small>立即生效</small></div><div className="config-grp-fields"><Field label="动效偏好"><Select value={motion.preference} onChange={event => motion.select(event.target.value as MotionPreference)}><option value="system">跟随系统</option><option value="reduced">减少动效</option><option value="full">完整动效</option></Select></Field></div></div>
            <div className="config-grp" id="config-local-notifications">
              <div className="config-grp-label"><b>来信通知</b><small>立即生效</small></div>
              <div className="config-grp-fields">
                <Switch layout="trailing" hideValue label="最小化或隐藏时通知我新来信" checked={shareNotifications}
                  onCheckedChange={enabled => { setShareNotifications(enabled); saveShareNotifications(enabled); }}/>
              </div>
            </div>
            <div className="config-grp" id="config-local-browser">
              <div className="config-grp-label"><b>浏览器与登录</b><small>路径需保存生效</small></div>
              <div className="config-grp-fields">
                {(() => {
                  const browserResource = resources.find(item => item.kind === 'mcp' && item.config.command === 'nowadays-browser');
                  if (!catalogReady.resources) return <p role="status" className="nd-usage-caption">正在检测浏览器服务…</p>;
                  if (!browserResource) return <p className="nd-usage-caption">未检测到内置浏览器服务，可在「MCP」分区查看。</p>;
                  return <BrowserSettings resource={browserResource} active={localVisible}/>;
                })()}
              </div>
            </div>
            <NetworkProxyGroup active={localVisible} initialDraft={proxyDraft} discardToken={draftState.localDiscardToken} onDraftChange={setProxyDraft} onSaving={setProxySaving}/>
            <MemoryEmbeddingGroup active={localVisible} initialDraft={embeddingDraft} discardToken={draftState.localDiscardToken} onDraftChange={setEmbeddingDraft}
              onSaving={setEmbeddingSaving} focusOnReturn={focusEmbedding || (localAnchor === 'memory-embedding' && !!embeddingDraft?.enabled)}
              onAddService={draft => changeSection('model', () => {
                setEmbeddingDraft(draft);
                serviceSource.current = { source: 'embedding', direct: true };
                setModelKind('model'); setNewModel(true);
              })} models={resources.filter(item => item.kind === 'model' && item.enabled).map(item => ({ resourceId: item.resourceId, name: item.name, protocol: typeof item.config?.protocol === 'string' ? item.config.protocol : undefined }))}/>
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
