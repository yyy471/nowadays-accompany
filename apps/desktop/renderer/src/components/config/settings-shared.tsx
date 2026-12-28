import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button, ControlButton, Disclosure, Field, Icon, Input, Select } from '../../ui';
import { useSheet } from './sheet/sheet-context';
import { useWrite } from './write-runner';
import { ServiceSheet, ServiceSheetActions } from './ServiceParts';
import { T29, T30, T31, T38 } from './config-texts';
import {
  defaultModelBaseUrl,
  hasVertexSafety,
  MODEL_ADAPTER_OPTIONS,
  parseVertexLocation,
  vertexLocationAddress,
  vertexSafetyOf,
  type ModelVisionSupport,
  type VertexLocation,
  type VertexSafetyLevel,
} from '../model/model-picker';
import { isEmbeddingCompatibleProtocol } from './memory-embedding';
import { modelConnectionFields } from '../model/model-picker';
import type { RoleListItem } from '../../types';

export type Resource = { resourceId: string; adminSeatOnly?: boolean; officialSkill?: boolean; kind: 'model' | 'mcp' | 'skill'; name: string; enabled: boolean; config: Record<string, unknown>; textModels?: string[]; credential?: { status: string; reference?: string | null; resolvable: boolean }; lastTest?: { ok: boolean; replyComplete?: boolean; stale: boolean; modelName: string; vision?: ModelVisionSupport } | null };

export function savedModelNameOf(resource: Resource): string {
  if (typeof resource.config.modelName === 'string' && resource.config.modelName.trim()) {
    return resource.config.modelName.trim();
  }
  return resource.lastTest?.modelName ?? '';
}
export type Binding = { capability: string; resourceId: string; modelName: string | null; enabled: boolean };
export type Activity = { roleId: string; state: 'active' | 'stopping' | 'stopped'; running: boolean; initStatus: string };
export type CapabilityTarget = 'chat' | 'memory' | 'voice' | 'image';
export type EditorRequest = { roleId: string; target: CapabilityTarget; returned?: boolean; createdServiceId?: string; binding?: { resourceId: string; modelName: string } };
export type OpenSettingsOptions = {
  editor?: CapabilityTarget;
  newModel?: boolean;
  modelKind?: 'model' | 'voice' | 'image';
  resourceId?: string;
  newImageService?: boolean;
  newVoiceService?: boolean;
};
export type Draft = { name: string; definition: string; revision: number; payload: Record<string, unknown>; isBuiltin: boolean; bio: string };
export const roleSections = [
  { id: 'profile', title: '设定', icon: 'person', hint: '显示名、人设和你的身份' },
  { id: 'look', title: '外观', icon: 'image', hint: '立绘、服饰和表情' },
  { id: 'models', title: '模型', icon: 'slots', hint: '对话、记忆、语音和生图' },
  { id: 'worldbooks', title: '世界书', icon: 'books', hint: '角色知道的背景设定' },
  { id: 'presets', title: '预设', icon: 'tune', hint: '对话方式与预设条目' },
  { id: 'role-mcp', title: 'MCP', icon: 'package', hint: '为这个角色添加或移除工具' },
  { id: 'role-skill', title: 'Skill', icon: 'book', hint: '为这个角色添加或移除技能' },
  { id: 'quota', title: '额度', icon: 'clock', hint: '自主活动的每日额度' },
  { id: 'done', title: '配置检查', icon: 'check', hint: '检查设定、模型绑定和角色状态' },
] as const;
export type RoleSection = typeof roleSections[number]['id'];

export const settingSections = [
  { id: 'model', title: '模型服务', icon: 'slots', hint: '对话、语音、生图、记忆搜索', group: '角色与服务' },
  { id: 'mcp', title: '工具与技能', icon: 'package', hint: 'MCP、技能和共用浏览器程序' },
  { id: 'roles', title: '角色管理', icon: 'accounts', hint: '新建、导入或管理角色的活动状态' },
  { id: 'user-profile', title: '我的资料', icon: 'user', hint: '各角色默认使用的称呼和身份', group: '个人与设备' },
  { id: 'mobile', title: '手机连接', icon: 'phone', hint: 'Android、安卓、移动设备、配对、授权、通话和外出直连' },
  { id: 'local', title: '本机', icon: 'settings', hint: '外观、动效、通知、网络代理和版本' },
  { id: 'engineering', title: '工程', icon: 'terminal', hint: '工程模型与任务调度，Claude Code、Codex CLI 和 Pi', group: '工程与用量' },
  { id: 'usage', title: '用量', icon: 'activity', hint: '模型调用、价格和 Token 消耗' },
] as const;
export type SettingsSection = typeof settingSections[number]['id'] | 'skill' | 'embedding';

export const LOCAL_ANCHORS: ReadonlyArray<{ id: string; label: string; shortLabel: string }> = [
  { id: 'appearance', label: '外观与动效', shortLabel: '外观' },
  { id: 'notifications', label: '来信通知', shortLabel: '通知' },
  { id: 'network', label: '网络代理', shortLabel: '代理' },
  { id: 'connection', label: '版本与连接', shortLabel: '版本' },
];
export const modelBaseUrlPlaceholder = (adapter: string) => defaultModelBaseUrl(adapter) || 'https://…/v1';
export const modelAdapterLabel = (adapter: string) => MODEL_ADAPTER_OPTIONS.find(option => option.value === adapter)?.label ?? adapter;
export type RoleDirty = { look?: boolean; profile: boolean; models: boolean; voice: boolean; image: boolean; worldbooks: boolean; presets: boolean; quota: boolean };
export type RoleEditorState = { dirty: RoleDirty; busy: boolean; profileCount: number; discardProfile: () => void; discard: () => void };
export type WorkspaceRequest = { kind: 'create' } | { kind: 'section'; section: 'models' | 'presets' | 'look'; roleId: string; fromConversation?: boolean; fromExtensions?: boolean; editor?: CapabilityTarget; scene?: boolean }
  | { kind: 'section'; section: 'role-mcp'; roleId: string; resourceId?: string }
  | { kind: 'settings'; section: SettingsSection; roleId?: string; resourceId?: string; fromConversation?: boolean; fromExtensions?: boolean; fromStory?: boolean; modelKind?: 'model' | 'voice' | 'image' };
export type ConfigNavigationGuard = (next: string, proceed: () => void) => void;

export function useModelAddress(initial: string, initialRouting?: unknown) {
  const [raw, setRaw] = useState(initial);
  const [routing, setRouting] = useState(initialRouting);
  const [edited, setLocation] = useState<VertexLocation>();
  const parsed = parseVertexLocation(raw);
  const location = edited ?? (parsed && !parsed.region && routing === 'manual' ? { ...parsed, region: 'express' } : parsed);
  const { url, error } = edited ? vertexLocationAddress(edited) : { url: raw, error: '' };
  const setAddress = (value: string, mode?: unknown) => { setRaw(value); setRouting(mode); setLocation(undefined); };
  return { url, error, location, manualExpress: location?.region.trim() === 'express', setAddress, setLocation };
}

export function ModelConnectionInputs({ embedding = false, adapter, address, safety, disabled, onAdapter, onAddress, onSafety, errors, showErrors = false }: {
  embedding?: boolean;
  safety: VertexSafetyLevel; onSafety: (value: VertexSafetyLevel) => void;
  adapter: string; address: ReturnType<typeof useModelAddress>; disabled: boolean; onAdapter: (value: string) => void; onAddress: (value: string) => void;
  /** DL-205：显式提交后显示在服务地址输入项内的原因。 */
  errors?: { address?: ReactNode };
  showErrors?: boolean;
}) {
  const regions = useId();
  const location = adapter === 'google-gemini' ? address.location : undefined;
  const regionText = location?.region.trim() ?? '';
  const manualRegion = !!location && regionText !== '' && regionText !== 'express';
  // Vertex 地区或项目无效时，地址由两者生成，错误落在对应字段并展开高级设置。
  const locationError = showErrors && location ? vertexLocationAddress(location).error : '';
  const regionInvalid = manualRegion && (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(regionText) || regionText.length > 52);
  const regionError = locationError && regionInvalid ? locationError : undefined;
  const projectError = locationError && !regionInvalid ? locationError : undefined;
  const addressError = showErrors && !regionError && !projectError ? errors?.address : undefined;
  const [advancedOpen, setAdvancedOpen] = useState(false);
  useEffect(() => {
    if (regionError || projectError) setAdvancedOpen(true);
  }, [regionError, projectError]);
  const addressField = <Field label="服务地址（必填）" error={addressError}><Input aria-label="服务地址" required disabled={disabled} value={address.url} placeholder={address.error ? '填写地区和项目后生成地址' : modelBaseUrlPlaceholder(adapter)}
    onChange={event => onAddress(event.target.value)}/></Field>;
  return <div className="config-connection">
    <Field label="服务商或兼容接口"><Select disabled={disabled} value={adapter} onChange={event => onAdapter(event.target.value)}>
      {MODEL_ADAPTER_OPTIONS.filter(option => !embedding || isEmbeddingCompatibleProtocol(modelConnectionFields(option.value, '').protocol)).map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </Select></Field>
    {location ? <Disclosure title={`高级设置 · ${location.region || '自动选择入口'}`} open={advancedOpen} onOpenChange={setAdvancedOpen}>
      <Field label="地区" error={regionError} hint="留空时，测试连接会为该模型寻找可用入口。指定地区后始终直连。"><Input disabled={disabled} list={regions} value={location.region} placeholder="自动选择"
        onChange={event => address.setLocation({ ...location, region: event.target.value })}/>
        <datalist id={regions}>{['express', 'global', 'us-central1', 'europe-west4', 'asia-northeast1'].map(region => <option key={region} value={region}/>)}</datalist>
      </Field>
      {manualRegion && <Field label="Google Cloud 项目" error={projectError}><Input disabled={disabled} value={location.project} placeholder="项目 ID 或项目编号"
        onChange={event => address.setLocation({ ...location, project: event.target.value })}/></Field>}
      {addressField}
    </Disclosure> : addressField}
    {(location || hasVertexSafety(adapter, address.url)) && <Field label="安全阈值"><Select aria-label="安全阈值" disabled={disabled} value={safety} onChange={event => onSafety(vertexSafetyOf(event.target.value))}>
      <option value="high">高</option><option value="default">默认</option><option value="off">关闭</option>
    </Select></Field>}
  </div>;
}

export function NewModelSheet({ active, trigger, title = '添加模型服务', count, busy, invalid, error, onSave, onCancel, onInvalidSubmit, children }: { active: boolean; trigger: HTMLElement | null; title?: string; count: number; busy: boolean; invalid: string; error: string; onSave: () => void; onCancel: () => void; onInvalidSubmit?: () => void; children: (group?: string) => ReactNode }) {
  const sheet = useSheet();
  useEffect(() => { if (active) sheet.open({ id: 'new-model-service', title, shape: 'full', focusReturn: trigger }); }, [active]);
  return <ServiceSheet id="new-model-service" active={active} count={count} busy={busy} onDiscard={onCancel} footer={<ServiceSheetActions creating count={count} busy={busy} invalid={invalid} error={error} onInvalidSubmit={onInvalidSubmit} onSubmit={onSave}/>}>{children}</ServiceSheet>;
}

export function SettingsRefresh({ label, success, disabled, onRefresh }: { label: string; success: string; disabled?: boolean; onRefresh: (signal: AbortSignal) => Promise<boolean> }) {
  const { reportResult } = useWrite();
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  return <ControlButton className="config-status-refresh" aria-label={label} title={label} busy={busy} disabled={disabled} onClick={async () => {
    if (request.current) return;
    const task = new AbortController();
    request.current = task;
    setBusy(true);
    try {
      if (await onRefresh(task.signal) && !task.signal.aborted) reportResult(success);
    } finally {
      if (!task.signal.aborted) setBusy(false);
      if (request.current === task) request.current = null;
    }
  }}><span><Icon name="refresh" size={15}/></span></ControlButton>;
}

/** 为保存而暂停的角色提供一键恢复（T30），两页页脚右侧共用。 */
export function PausedRolesFooter({ roles, controller }: { roles: RoleListItem[]; controller: React.MutableRefObject<ReturnType<typeof useWrite> | null> }) {
  const write = useWrite();
  useEffect(() => { controller.current = write; return () => { if (controller.current === write) controller.current = null; }; }, [controller, write]);
  const target = document.getElementById('config-leaf-actions');
  if ((!write.pausedRoleIds.length && !write.statusError && !write.pendingPauseIds.length) || !target) return null;
  const names = write.pausedRoleIds.map(id => roleDisplayName(roles, id));
  return createPortal(<div className="config-pause-feedback">
    {write.statusError ? <span className="config-sheet-error config-write-error" role="alert">{write.statusError}</span>
      : write.pendingPauseIds.length > 0 ? <span className="config-write-error">{T29.pausingRoles(write.pendingPauseIds.map(id => roleDisplayName(roles, id)))}</span> : null}
    {names.length > 0 && <div className="config-pause-resume" role="status"><span title={names.join('、')}>{T30.text(names)}</span><Button size="sm" busy={write.resuming} disabled={write.busy} onClick={() => void write.resumePaused()}>{write.resuming ? T30.resuming : T30.resume}</Button></div>}
  </div>, target);
}

/** 设定分区的删除入口：打开删除确认纸笺（§7.7）；实际写入在 RoleSheetHost。 */
export function RoleDeleteEntry({ roleCount, isBuiltin }: { roleCount: number; isBuiltin: boolean }) {
  const { open } = useSheet();
  const reasonId = useId();
  const write = useWrite();
  const reason = isBuiltin ? '常驻主角色会始终保留。' : roleCount < 2 ? T38 : '';
  return <div className="config-ledger"><div className="config-ledger-label"><b>{T31.role.title}</b></div><div className="config-role-delete-entry">
    <Button variant="default" size="sm" className="config-role-delete-button" disabled={Boolean(reason) || write.busy}
      aria-describedby={reason ? reasonId : undefined} onClick={event => open({ id: 'delete-role', title: T31.role.title, shape: 'confirm', anchor: event.currentTarget })}>{T31.role.title}</Button>
    {reason && <small className="config-inline-hint" id={reasonId}>{reason}</small>}
  </div></div>;
}

/** 将角色 ID 解析为用户可读的展示名，缺失时退回 ID。 */
export function roleDisplayName(roles: RoleListItem[], roleId: string): string {
  return roles.find(item => item.roleId === roleId)?.displayName || roleId;
}
