import { useEffect, useState } from 'react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import { Button, EditableCombobox, Field, Modal, Select, useConfirm } from '../../ui';
import { modelAdapterLabel } from './settings-shared';
import { matchesModel, type DirectoryEdit, type DirectorySnapshot, type ModelChoice, type ModelUse,
  type ReferenceLimit } from '../../../../../backend/src/domain/model-directory';
import './model-directory.css';

function binding({ endpoint, modelName, resourceId }: ModelChoice) {
  return { endpoint, modelName, resourceId };
}

function modelOptionKey(model: ModelChoice): string {
  return JSON.stringify([model.resourceId, model.endpoint, model.modelName]);
}

const capabilities = ['仅文生图', '最多 1 张', '最多 2 张', '最多 3 张'];

type DirectoryProps = { disabled: boolean } & (
  | { target: 'service'; serviceId: string; models: readonly string[]; changed: () => void }
  | { target: 'companion' }
);

interface EditorProps {
  data: DirectorySnapshot;
  busy: boolean;
  update: (body: DirectoryEdit) => Promise<boolean>;
}

function SharedDirector({ data, busy, update }: EditorProps) {
  const text = data.models.filter(m => m.kind === 'text' && m.enabled);
  const selected = text.find(m => matchesModel(m, data.director));
  const stale = !!data.director && !selected;
  const value = selected ? modelOptionKey(selected) : stale ? '__stale__' : '';
  return <Field label="共用画面导演" hint="选择后立即生效，影响使用共用导演的角色和沿用旧设置的故事。">
    <Select truncateLabel value={value} disabled={busy}
      onChange={e => {
        const nextKey = e.target.value;
        const target = nextKey ? text.find(row => modelOptionKey(row) === nextKey) : undefined;
        void update({ action: 'director', model: target ? binding(target) : null });
      }}>
      <option value="">跟随各自的对话或执笔模型</option>
      {stale && <option value="__stale__" disabled>{data.director?.modelName} · 暂不可用</option>}
      {text.map(row => {
        const key = modelOptionKey(row);
        return <option key={key} value={key}>{row.name} · {row.modelName}</option>;
      })}
    </Select>
  </Field>;
}

function ServiceModels({ data, busy, update, serviceId, models }: EditorProps & {
  serviceId: string; models: readonly string[];
}) {
  const [use, setUse] = useState<ModelUse>('text');
  const [name, edit] = useState('');
  const confirm = useConfirm();
  const service = data.services.find(s => s.resourceId === serviceId);
  if (!service) return <p role="alert">服务已移除，请刷新服务目录。</p>;
  const kind = service.uses.includes(use) ? use : service.uses[0]!;
  const rows = data.models.filter(m => m.resourceId === serviceId);
  const saved = new Set(rows.filter(row => row.kind === kind).map(row => row.modelName));
  const duplicate = saved.has(name.trim());
  const suggestions = kind === service.uses[0] ? models.filter(model => !saved.has(model)) : [];
  async function add(endpoint: string) {
    if (await update({ action: 'save', kind, model: { resourceId: serviceId, endpoint, modelName: name.trim() },
      referenceLimit: 0 })) edit('');
  }
  return <>
    <strong>{service.name} · {modelAdapterLabel(service.protocol)}</strong>
    <small>{service.enabled ? '默认型号自动列出。这里的修改立即保存，供各功能选用。' : '服务已停用，启用后可添加或修改型号。'}</small>
    {rows.map(row => <div className="model-directory-item" key={row.kind + '/' + row.modelName}>
      <div className="model-directory-name"><strong>{row.modelName}</strong><small>{row.kind === 'text' ? '文字' : '生图'}
        {row.origin === 'default' ? ' · 服务默认' : row.origin === 'legacy' ? ' · 旧配置沿用' : ''}
      </small></div>
      <div className="model-directory-actions">
        {row.kind === 'image' && <Field label="参考图">
          <Select aria-label={row.modelName + ' 参考图'} value={row.referenceLimit} disabled={busy || !service.enabled}
            onChange={e => void update({ action: 'save', model: binding(row), kind: row.kind, referenceLimit: Number(e.target.value) as ReferenceLimit })}>
            {capabilities.map((label, i) => <option key={label} value={i}>{label}</option>)}
          </Select>
        </Field>}
        {row.origin !== 'default' && <Button size="sm" variant="ghost" disabled={busy} aria-label={'移除 ' + row.modelName}
          onClick={async () => {
            if (await confirm({ title: '移除这个型号？', description: row.modelName + ' 将从可选型号中移除，已选用它的功能可能需要重新选择。', confirmLabel: '移除' }))
              await update({ action: 'remove', model: binding(row), kind: row.kind });
          }}>移除</Button>}
      </div>
    </div>)}
    {service.enabled && <div className="model-directory-add">
      <Field label="用途">
        <Select value={kind} disabled={busy || service.uses.length < 2} onChange={e => { setUse(e.target.value as ModelUse); edit(''); }}>
          {service.uses.map(value => <option key={value} value={value}>{value === 'text' ? '文字' : '生图'}</option>)}
        </Select>
      </Field>
      <Field label="新型号" error={duplicate ? '该型号已保存' : undefined}>
        <EditableCombobox listLabel="可添加的型号" maxLength={300} value={name} disabled={busy}
          options={suggestions} onChange={edit} />
      </Field>
      <Button disabled={busy || !name.trim() || duplicate} onClick={() => void add(service.endpoint)}>添加型号</Button>
    </div>}
    {service.uses.includes('image') && <small>新生图型号默认仅收文字。开启参考图后按用途授权和画面需要选图，实际张数受工作流限制。</small>}
  </>;
}

/** 每次打开都读取最新目录，编辑服务时只允许操作当前连接的型号。 */
export function ModelDirectory(props: DirectoryProps) {
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<DirectorySnapshot>();
  const [busy, wait] = useState(false);
  const [issue, report] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const close = () => setOpen(false);
  const title = props.target === 'service' ? '管理可选型号' : '指定共用画面导演';
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    report('');
    setSnapshot(undefined);
    void api<DirectorySnapshot>('/v1/model-directory', { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setSnapshot(result);
    }).catch(error => { if (!controller.signal.aborted) report(errorText(error)); });
    return () => controller.abort();
  }, [open, reloadTick]);

  async function update(body: DirectoryEdit) {
    if (busy) return false;
    wait(true);
    report('');
    try {
      setSnapshot(await api<DirectorySnapshot>('/v1/model-directory', { method: 'POST', body }));
      if (props.target === 'service') props.changed();
      return true;
    } catch (error) { report(errorText(error)); return false; }
    finally { wait(false); }
  }
  return <>
    <Button size="sm" disabled={props.disabled} onClick={() => setOpen(true)}>{title}</Button>
    <Modal open={open} title={title} onClose={close} closeDisabled={busy} className="model-directory-dialog">
      <div className="ui-modal-content model-directory-body">
        {issue && <div className="model-directory-error" role="alert">
          <span>{issue}</span>
          {!snapshot && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setReloadTick(v => v + 1)}>重试</Button>}
        </div>}
        {!snapshot && !issue && <p role="status">正在读取已保存的型号…</p>}
        {snapshot && (props.target === 'companion'
          ? <SharedDirector data={snapshot} busy={busy} update={update} />
          : <ServiceModels data={snapshot} busy={busy} update={update} serviceId={props.serviceId} models={props.models} />)}
      </div>
      <footer className="ui-dialog-actions"><Button variant="primary" disabled={busy} onClick={close}>完成</Button></footer>
    </Modal>
  </>;
}
