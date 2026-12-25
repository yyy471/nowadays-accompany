import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { errorText } from '../lib/error-text';
import { Button, ControlButton, EditableCombobox, Field, Icon, Modal, Select, StatusDot, Switch, useConfirm } from '../ui';
import { savedModelNameOf, type Resource } from './config/settings-shared';
import { modelPresets } from './model/model-picker';
import type { SceneAssistantView, SaveSceneAssistant } from '../../../../backend/src/domain/scene-assistant';
import './scene-assistant.css';

interface Props {
  roleId: string;
  resources?: Resource[];
  compact?: boolean;
  applicable?: boolean;
  onManage?: () => void;
}

function describe(view: SceneAssistantView) {
  if (!view.enabled) return '由对话模型记录';
  return view.status === 'unavailable' ? '服务已变更或不可用，需重新确认' : '辅助场记 · ' + view.modelName;
}

/** 两个入口打开同一份角色配置。未保存的选择不能改变实际计费路径。 */
export function SceneAssistantSettings({ roleId, resources, compact, applicable, onManage }: Props) {
  const path = '/v1/roles/' + encodeURIComponent(roleId) + '/scene-assistant';
  const [view, setView] = useState<SceneAssistantView>();
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [open, setOpen] = useState(false);
  const source = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const control = new AbortController();
    setFailed(false);
    void api<SceneAssistantView>(path, { signal: control.signal })
      .then(next => { if (!control.signal.aborted) setView(next); })
      .catch(() => { if (!control.signal.aborted) setFailed(true); });
    return () => control.abort();
  }, [path, reload]);
  const label = failed ? '读取失败，重试' : !view ? '读取中…' :
    applicable === false ? '当前预设不适用辅助场记' : describe(view);
  const click = () => {
    if (failed) { setReload(n => n + 1); return; }
    source.current?.focus({ preventScroll: true });
    setOpen(true);
  };
  const status = view?.status === 'enabled' ? 'ok' : 'off';
  return <>
    {compact ? <ControlButton type="button" className="scene-assist-link" ref={source} onClick={click}
      aria-label={'设置辅助场记，' + label} disabled={!failed && !view}><Icon name="notebook" size={15} /><span>{label}</span><Icon name="chev-right" size={14} /></ControlButton>
      : <div className="config-sum" data-edit="scene-assistant" onClick={e => e.currentTarget.querySelector<HTMLButtonElement>('.config-sum-edit')?.click()}>
        <span className="config-sum-name"><Icon name="notebook" size={20}/><strong>辅助场记</strong></span>
        <span className="config-sum-val"><b>{!failed && view?.status === 'enabled' ? view.modelName : label}</b>
          <span className="config-sum-keys">实验性 · 仅现场对话</span></span>
        <span className="config-sum-end"><StatusDot status={status} label={view?.enabled ? status === 'ok' ? '已开启' : '待确认' : '已关闭'} faint bare/>
          <Button variant="ghost" size="sm" icon="edit" className="config-sum-edit"
            disabled={!failed && !view} aria-label="编辑辅助场记" onClick={e => { e.stopPropagation(); source.current = e.currentTarget; click(); }}>{failed ? '重试' : '编辑'}</Button>
        </span>
      </div>}
    {open && view && <AssistantEditor key={roleId} initial={view} path={path} source={source.current} resources={resources}
      onManage={onManage} close={latest => { if (latest) setView(latest); setOpen(false); }}/>}
  </>;
}

function AssistantEditor({ initial, path, source, resources, onManage, close }: Pick<Props, 'resources' | 'onManage'> & {
  initial: SceneAssistantView; path: string; source: HTMLElement | null; close: (v?: SceneAssistantView) => void;
}) {
  const [available, setAvailable] = useState<Resource[]>();
  const [resourceError, setResourceError] = useState('');
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [enabled, enable] = useState(initial.enabled);
  const [resourceId, select] = useState(initial.resourceId ?? '');
  const [name, setName] = useState(initial.modelName ?? '');
  const [attempt, retry] = useState(0);
  const confirm = useConfirm();
  const saving = useRef(false);
  const active = useRef(false);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => {
    if (resources || !enabled) return;
    const c = new AbortController();
    setResourceError('');
    void api<{items: Resource[]}>('/v1/resources', { signal: c.signal }).then(r => {
      if (!c.signal.aborted) setAvailable(r.items);
    }).catch(e => { if (!c.signal.aborted) setResourceError(errorText(e)); });
    return () => c.abort();
  }, [resources, enabled, attempt]);
  const services = (resources ?? available ?? []).filter(item => item.kind === 'model' && item.enabled && !item.adminSeatOnly);
  const selected = services.find(item => item.resourceId === resourceId);
  const choices = selected ? [...new Set([savedModelNameOf(selected), ...selected.textModels ?? [],
    ...modelPresets(selected.config.protocol, selected.config.baseUrl) ?? []].filter(Boolean))] : [];
  const dirty = enabled !== initial.enabled || (enabled && (resourceId !== initial.resourceId || name.trim() !== initial.modelName));
  async function dismiss(manage = false) {
    if (saving.current || (dirty && !await confirm({ title: '放弃未保存的场记设置？', description: '已保存的选择不会改变。', confirmLabel: '放弃修改', cancelLabel: '继续编辑' }))) return;
    if (!active.current) return;
    close();
    if (manage) onManage?.();
  }
  async function submit(read = false) {
    if (saving.current) return;
    const body: SaveSceneAssistant = enabled ? { enabled, expectedRevision: initial.revision, resourceId, modelName: name.trim() }
      : { enabled, expectedRevision: initial.revision };
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      const next = await api<SceneAssistantView>(path, read ? {} : { method: 'PUT', body });
      if (active.current) close(next);
    } catch (failure) {
      if (!active.current) return;
      setError(errorText(failure));
      setConflict(conflict || (failure instanceof ApiError && failure.code === 'SCENE_ASSISTANT_CONFLICT'));
    } finally {
      saving.current = false;
      if (active.current) setBusy(false);
    }
  }
  const loading = !resources && !available && !resourceError;
  return <Modal open title="辅助场记" eyebrow="角色模型 · 实验性" className="scene-assist-modal"
    source={source} closeDisabled={busy} onClose={() => void dismiss()}>
    <div className="ui-modal-content scene-assist-options">
      <Switch label="使用辅助模型记录场景" checked={enabled} disabled={busy} hideValue={dirty} onCheckedChange={enable} />
      <p>对这个角色的所有窗口生效。仅限支持场记的现场对话，不含短信和独立故事。</p>
      {enabled ? <>
        <Field label="模型服务">
          <Select aria-label="辅助场记模型服务" disabled={busy || loading} value={selected?.resourceId ?? ''} onChange={event => {
            const id = event.target.value;
            const service = services.find(item => item.resourceId === id);
            select(id);
            setName(service ? savedModelNameOf(service) || service.textModels?.[0] || '' : '');
          }}>
            <option value="">{loading ? '正在读取…' : '选择已启用的文字服务'}</option>
            {services.map(s => <option key={s.resourceId} value={s.resourceId}>{s.name}</option>)}
          </Select>
        </Field>
        {selected && <Field label="模型 ID">
          <EditableCombobox aria-label="辅助场记模型 ID" listLabel="辅助场记模型候选" value={name}
            onChange={setName} options={choices} maxLength={200} disabled={busy} placeholder="选择或输入模型 ID" />
        </Field>}
        {resourceError ? <div role="alert">{resourceError} <Button size="sm" onClick={() => retry(n => n + 1)}>重试</Button></div>
          : !loading && !services.length && <p>请先在「设置 → 模型服务」中启用文字服务。
            {onManage && <Button size="sm" onClick={() => void dismiss(true)}>去配置模型服务</Button>}</p>}
        {initial.status === 'unavailable' && <p role="status">原服务已变更或不可用，当前由对话模型记录。请核对目标后重新保存。</p>}
        <div className="scene-assist-cost"><strong>每次提取额外调用一次模型，可能产生费用</strong>
          <p>将本轮公开输入、角色回复和必要场景信息发送至{selected ? '「' + selected.name + '」' : '所选服务'}，核对时间、物品和双方约定。心理段仅存本机。</p></div>
      </> : <p>由对话模型随回复记录场景，不增加辅助请求。</p>}
      {error && <p role="alert">{error}</p>}
      <div className="scene-assist-actions">
        <Button variant="ghost" disabled={busy} onClick={() => close()}>取消</Button>
        {conflict ? <Button busy={busy} onClick={() => void submit(true)}>放弃草稿并重载</Button>
          : <Button variant="primary" busy={busy} disabled={(!dirty && initial.status !== 'unavailable') || (enabled && (!selected || !name.trim()))}
            onClick={() => void submit()}>{enabled === initial.enabled ? '保存设置' : enabled ? '保存并开启' : '保存并关闭'}</Button>}
      </div>
    </div>
  </Modal>;
}
