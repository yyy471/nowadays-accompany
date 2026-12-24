import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import { modelSetup } from '../home/onboarding-steps';
import { RolePortrait } from '../RolePortrait';
import { Button, ControlButton, fileDropProps, Field, Input, StatusDot, Textarea } from '../../ui';
import { useSheet } from './sheet/sheet-context';
import { useWrite } from './write-runner';
import { Sheet } from './sheet/Sheet';
import { RoleTransferModal } from './RoleTransferModal';
import { RoleModuleImportModal } from './RoleModuleImportModal';
import { RoleExportModal } from './RoleExportModal';
import { RoleSourceButton, useRoleImport } from './RoleImportSource';
import { RoleCardImportModal } from './RoleCardImportModal';
import { PublishedWorksModal } from './PublishedWorksModal';
import { SettingsRefresh, roleDisplayName, type Activity, type Resource, type Binding } from './settings-shared';
import { T8, T19, T20, T21, T29, T32, T37 } from './config-texts';
import type { RoleDetail, RoleListItem } from '../../types';
import type { VoiceServiceItem } from '../../voice-config';
import type { ImageService } from '../image/ImageServiceEditor';

function RoleFooterIdentity({ role, activity, error, englishName }: { role?: RoleListItem; activity?: Activity; error: boolean; englishName?: unknown }) {
  const write = useWrite();
  const resuming = role && write.resuming && write.pausedRoleIds.includes(role.roleId);
  const stopping = role && activity?.state !== 'stopped' && write.pendingPauseIds.includes(role.roleId);
  const state = resuming ? 'resuming' : stopping ? 'stopping' : activity?.state;
  const label = error ? '状态获取失败' : state ? T19[state] : '正在读取状态';
  const subtitle = typeof englishName === 'string' && englishName.trim() ? englishName.trim() : '';
  return <div className="config-footer-ident sr-only" role="status" aria-atomic="true"><strong title={role?.displayName}>{role?.displayName || '角色配置'}</strong>
    <span data-activity={state}><StatusDot status={error ? 'error' : state === 'active' ? 'ok' : 'off'} label={label}/></span>
    {subtitle && <small title={subtitle}>{subtitle}</small>}
  </div>;
}

/** 工作区级纸笺：T37 切换角色确认与「＋ 新建角色…」（规范 §7.9）。 */
function WorkspaceSheets({ resources, pendingSwitch, clearPendingSwitch, onSwitch, onCreated }: { resources: Resource[]; pendingSwitch: { roleId: string; to: string; count: number; sections: string[] } | null; clearPendingSwitch: () => void; onSwitch: (roleId: string) => void; onCreated: (role: RoleDetail) => Promise<void> }) {
  const { sheet, requestClose, closeNow, setBusy, setDirty, discardToken, closedId } = useSheet();
  const write = useWrite();
  const [name, setName] = useState('');
  const [definition, setDefinition] = useState('');
  const importing = useRoleImport('create');
  const source = importing.current;
  const [busy, setLocalBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<{ name?: string; definition?: string }>({});
  const nameRef = useRef<HTMLInputElement>(null);
  const definitionRef = useRef<HTMLTextAreaElement>(null);
  const openSwitch = sheet?.id === 'switch-role';
  const openCreate = sheet?.id === 'create-role';
  const count = Number(name.trim().length > 0) + Number(definition.trim().length > 0);
  const invalid = Boolean(fieldErrors.name || fieldErrors.definition);
  // 底栏最多一条汇总提示；字段原因由各自 Field 就地显示。
  const summary = error || (invalid ? '有内容错误或遗漏' : '');
  useEffect(() => { if (openCreate) setDirty(count > 0, count); }, [openCreate, count, setDirty]);
  // 关闭（含「放弃修改」）后清空新建角色的草稿，避免下次打开残留上次输入（R11-2）。
  useEffect(() => {
    if (!discardToken || closedId !== 'create-role') return;
    setName('');
    setDefinition('');
    importing.close();
    setError('');
    setFieldErrors({});
  }, [discardToken, closedId]);
  const create = async () => {
    if (busy) return;
    setError('');
    const next: { name?: string; definition?: string } = {};
    if (!name.trim()) next.name = '请填写名字';
    if (!definition.trim()) next.definition = '请填写角色设定';
    setFieldErrors(next);
    if (next.name || next.definition) {
      // 首次点击空表单也执行校验，并把焦点落到第一个失效字段。
      (next.name ? nameRef : definitionRef).current?.focus({ preventScroll: true });
      return;
    }
    setLocalBusy(true);
    setBusy(true);
    try {
      let role: RoleDetail | undefined;
      const result = await write.runWrite({ verb: '创建角色', announceSuccess: false, commit: async () => {
        role = await api<RoleDetail>('/v1/roles', { method: 'POST', body: { displayName: name.trim(), definition: { text: definition.trim() } } });
      } });
      if (!result.ok) { setError(result.failure.message); return; }
      if (role) { const created = role; closeNow(() => { void onCreated(created); }); }
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); setLocalBusy(false); }
  };
  return <>
    <Sheet idPrefix="switch-role" footer={openSwitch ? <div className="config-sheet-actions">
      <span className="config-sheet-spacer"/>
      <button type="button" data-sheet-focus onClick={() => { clearPendingSwitch(); requestClose(); }}>{T37.cancel}</button>
      <Button variant="danger" onClick={() => { const target = pendingSwitch?.roleId; requestClose(() => { clearPendingSwitch(); if (target) onSwitch(target); }); }}>{T37.confirm}</Button>
    </div> : null}>
      {openSwitch && pendingSwitch && <div className="config-sheet-groups">
        <div className="config-grp" data-sheet-group>
          <div className="config-grp-label"><b>切换</b></div>
          <div><p className="config-sheet-ask">{T37.text(pendingSwitch.count, pendingSwitch.sections.join('、'), pendingSwitch.to)}</p></div>
        </div>
      </div>}
    </Sheet>
    <Sheet idPrefix="create-role" footer={openCreate ? <div className="config-sheet-actions">
      {summary && <p className="config-sheet-error" role="alert">{summary}</p>}
      <span className="config-sheet-spacer">{!summary && (busy ? T29.saving : count ? T8.filled(count) : '')}</span>
      <button type="button" disabled={busy} onClick={() => requestClose()}>{T37.cancel}</button>
      <Button disabled={busy} busy={busy} onClick={() => void create()}>创建角色</Button>
    </div> : null}>
      {openCreate && <div className="config-sheet-groups" {...fileDropProps(files => void importing.chooseSource(files, setError), busy)}>
        <div className="config-grp" data-sheet-group>
          <div className="config-grp-label"><b>新角色</b></div>
          <div className="config-grp-fields">
            <Field label="名字" error={fieldErrors.name}><Input ref={nameRef} data-sheet-focus placeholder="角色名字" value={name} maxLength={200} disabled={busy} onChange={event => { setName(event.target.value); if (fieldErrors.name && event.target.value.trim()) setFieldErrors(previous => ({ ...previous, name: undefined })); }}/></Field>
            <Field label="角色设定" error={fieldErrors.definition}><Textarea ref={definitionRef} rows={6} placeholder="性格、习惯或一段经历" value={definition} disabled={busy} onChange={event => { setDefinition(event.target.value); if (fieldErrors.definition && event.target.value.trim()) setFieldErrors(previous => ({ ...previous, definition: undefined })); }}/></Field>
            <RoleSourceButton label="从角色卡或文件夹导入" disabled={busy} onPick={importing.pick} onError={setError}/>
            <small className="config-sheet-note">也可拖入角色卡或阶段文档。</small>
          </div>
        </div>
      </div>}
    </Sheet>
    {openCreate && source?.kind === 'card' && <RoleCardImportModal source={source.source} onPick={importing.pick}
      mode="create" resources={resources} onClose={importing.close}
      onSuccess={({ role }) => closeNow(() => { void onCreated(role); })}/>}
    {openCreate && source?.kind === 'materials' && <RoleModuleImportModal key={importing.version} entry="create" initialSource={source.path}
      onChooseSource={importing.chooseSource} onPickSource={importing.pick} onStandaloneCard={importing.openCard}
      initialDefinition={{ displayName: name, profile: definition }}
      onClose={importing.close} onImported={async roleId => {
        try {
          const role = await api<RoleDetail>(`/v1/roles/${encodeURIComponent(roleId)}`);
          closeNow(() => { void onCreated(role); });
        } catch (reason) { setError(errorText(reason)); }
      }}/>}
  </>;
}

function RoleStatusCards({ directory, focusRoleId, onFocused, onConfigureChat, roles, activities, resources, voiceServices, imageServices, loading, error, onRefresh, onRolesChanged, onChanged, onConfigure, onCreate }: {
  directory: Map<string, Binding[]>; focusRoleId: string; onFocused: () => void; onConfigureChat: (roleId: string) => void;
  roles: RoleListItem[]; activities: Activity[]; loading: boolean; error: string;
  resources: Resource[]; voiceServices: VoiceServiceItem[]; imageServices: ImageService[];
  onRefresh: (signal: AbortSignal) => Promise<boolean>; onRolesChanged: () => Promise<void>;
  onChanged: (activity: Activity) => void; onConfigure: (roleId: string) => void; onCreate: () => void;
}) {
  const write = useWrite();
  const [pending, setPending] = useState<Record<string, 'stop' | 'resume'>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const importing = useRoleImport('status');
  useEffect(() => {
    if (!focusRoleId) return;
    // 从配置检查或创建返回时，等列表布局完成再聚焦目标，覆盖前一张纸笺的还焦。
    const frame = requestAnimationFrame(() => {
      const card = document.querySelector<HTMLElement>(`.config-status-poster[data-role="${CSS.escape(focusRoleId)}"]`);
      if (!card) return;
      card.scrollIntoView({ block: 'nearest' });
      card.focus({ preventScroll: true });
      onFocused();
    });
    return () => cancelAnimationFrame(frame);
  }, [focusRoleId, roles, onFocused]);
  const source = importing.current;
  const [exportRole, setExportRole] = useState<RoleListItem | null>(null);
  const [worksOpen, setWorksOpen] = useState(false);
  const refreshActivities = () => { void onRefresh(new AbortController().signal); };
  const afterImport = () => { void onRolesChanged(); refreshActivities(); };
  const confirmRoleCardWrite = async <T,>(roleId: string, action: () => Promise<T>): Promise<T> => {
    let response: { value: T } | undefined;
    let commitError: unknown;
    const result = await write.runWrite({
      roleIds: [roleId], verb: '导入角色卡', announceSuccess: false,
      commit: async () => {
        try { response = { value: await action() }; }
        catch (reason) { commitError = reason; throw reason; }
      },
    });
    if (result.ok && response) return response.value;
    if (commitError) throw commitError;
    throw new Error(result.ok ? '角色卡导入未返回结果。' : result.failure.message || '请等待当前操作完成。');
  };
  const change = async (roleId: string, operation: 'stop' | 'resume') => {
    const finish = write.beginWrite();
    if (!finish) return;
    setPending(previous => ({ ...previous, [roleId]: operation }));
    setErrors(previous => ({ ...previous, [roleId]: '' }));
    try {
      const roleUrl = `/v1/roles/${encodeURIComponent(roleId)}`;
      const retryInit = operation === 'resume' && (activities.find(item => item.roleId === roleId)?.initStatus === 'failed' || roles.find(item => item.roleId === roleId)?.status === 'failed');
      if (retryInit) await api(`${roleUrl}/initialize`, { method: 'POST' });
      const result = await api<{ activity: Activity }>(`${roleUrl}/activity/${operation}`, { method: 'POST' });
      onChanged(result.activity);
      if (retryInit) void onRolesChanged();
      if (result.activity.state === 'active') write.forgetPaused(roleId);
      if (result.activity.state === (operation === 'stop' ? 'stopped' : 'active')) {
        write.reportResult(`${roleDisplayName(roles, roleId)} ${operation === 'stop' ? '已停止' : '已恢复活动'}`);
      }
    } catch (reason) {
      setErrors(previous => ({ ...previous, [roleId]: T32.toggleFail(operation === 'stop' ? '停止活动' : '恢复活动', errorText(reason)) }));
    } finally {
      setPending(previous => { const next = { ...previous }; delete next[roleId]; return next; });
      finish();
    }
  };
  return <div className="config-prose config-status-page" {...fileDropProps(files => void importing.chooseSource(files), write.busy || write.resuming)}><header className="config-sec-head"><div className="config-status-title"><h2 tabIndex={-1}>角色管理</h2>
        <small>可拖入角色卡、阶段文档或文件夹</small></div>
      <Button size="sm" variant="ghost" disabled={write.busy || write.resuming} onClick={() => setWorksOpen(true)}>已发行作品</Button>
      <RoleSourceButton label="导入角色" disabled={write.busy || write.resuming} onPick={importing.pick}/>
      <Button size="sm" disabled={write.busy || write.resuming} onClick={onCreate}>新建角色</Button><SettingsRefresh label="刷新状态" success="状态已刷新" disabled={write.busy || write.resuming} onRefresh={onRefresh}/></header>
    {error && <p role="alert">状态获取失败：{error}</p>}
    <div className="config-status-wall">{roles.map(role => {
      const activity = activities.find(item => item.roleId === role.roleId);
      const action = pending[role.roleId];
      const initFailed = activity ? activity.initStatus === 'failed' : role.status === 'failed';
      const state = action === 'resume' || (write.resuming && write.pausedRoleIds.includes(role.roleId)) ? 'resuming'
        : action === 'stop' || write.pendingPauseIds.includes(role.roleId) ? 'stopping' : initFailed ? 'stopped' : activity?.state;
      const failed = state === 'stopped' && initFailed;
      const moving = state === 'stopping' || state === 'resuming';
      const bindings = directory.get(role.roleId);
      const needsModel = !failed && !!bindings && !modelSetup(resources, bindings).hasChatBinding;
      const status = failed ? 'error' : state === 'active' ? 'ok' : moving ? 'dirty' : 'off';
      const label = failed ? '初始化失败' : state ? T20.state[state] : loading ? '正在读取…' : '状态获取失败';
      const activityLabel = state === 'resuming' ? T20.resuming : state === 'stopping' ? T20.stopping : state === 'stopped' ? T20.resume : T20.stop;
      return <article className="config-status-poster" tabIndex={-1} aria-label={role.displayName + (needsModel ? "，缺对话模型" : "")} data-role={role.roleId} data-state={state} key={role.roleId}>
        <RolePortrait roleId={role.roleId}/><strong className="config-status-name" title={role.displayName}>{role.displayName}</strong>
        <span className="config-status-state"><StatusDot status={status} label={needsModel ? label + ' · 缺对话模型' : label}/></span>
        {needsModel && <Button size="sm" icon="messages" aria-label={'为' + role.displayName + '配置对话'} title="缺对话模型" onClick={() => onConfigureChat(role.roleId)}>配置对话</Button>}
        {failed && <small className="config-status-error">{T21(role.initError || '初始化失败')}</small>}
        <div className="config-status-actions">{(activity || failed) && <Button size="sm" variant={needsModel && state === 'stopped' ? 'ghost' : 'default'} busy={moving} disabled={!moving && (write.busy || write.resuming)} onClick={() => void change(role.roleId, state === 'stopped' ? 'resume' : 'stop')}>{activityLabel}</Button>}
          <Button size="sm" variant="ghost" disabled={write.busy || write.resuming} onClick={() => setExportRole(role)}>导出</Button>
          <ControlButton className="config-status-link" aria-label={`${role.displayName}的角色配置`} onClick={() => onConfigure(role.roleId)}>{T20.configure}</ControlButton></div>
        {errors[role.roleId] && <small className="config-status-error" role="alert">{errors[role.roleId]}</small>}
      </article>;
    })}</div>
    {source?.kind === 'materials' && <RoleModuleImportModal key={importing.version} entry="status" roles={roles}
      initialSource={source.path} onClose={importing.close} onChooseSource={importing.chooseSource}
      onPickSource={importing.pick} onStandaloneCard={importing.openCard}
      confirmRoleCardWrite={confirmRoleCardWrite}
      onImported={() => { write.reportResult('已导入角色材料'); afterImport(); }}/>}
    {source?.kind === 'transfer' && <RoleTransferModal open initialFile={source.path} onPick={importing.pick} onClose={importing.close}
      resources={resources} voiceServices={voiceServices} imageServices={imageServices}
      onImported={afterImport} onActivityChanged={refreshActivities}/>}
    {source?.kind === 'card' && <RoleCardImportModal mode="create" resources={resources} source={source.source}
      onPick={importing.pick} onClose={importing.close} onSuccess={afterImport}/>}
    {exportRole && <RoleExportModal key={exportRole.roleId} role={exportRole} onClose={() => setExportRole(null)}/>}
    {worksOpen && <PublishedWorksModal onClose={() => setWorksOpen(false)}/>}
  </div>;
}

export { RoleFooterIdentity, RoleStatusCards, WorkspaceSheets };
