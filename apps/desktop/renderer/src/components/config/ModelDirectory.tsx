import { useEffect, useState } from 'react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import { Button, EditableCombobox, Field, Modal, Select, useConfirm } from '../../ui';
import { matchesModel, type DirectoryEdit, type DirectorySnapshot, type ModelChoice, type ModelUse,
  type ReferenceLimit } from '../../../../../backend/src/domain/model-directory';
import './model-directory.css';

function binding({ endpoint, modelName, resourceId }: ModelChoice) {
  return { endpoint, modelName, resourceId };
}

const capabilities = ['仅文生图', '最多 1 张', '最多 2 张', '最多 3 张'];

export function ModelDirectory({ open, close, changed }: { open: boolean; close: () => void; changed: () => void }) {
  const [snapshot, setSnapshot] = useState<DirectorySnapshot>();
  const [selected, select] = useState('');
  const [use, setUse] = useState<ModelUse>('text');
  const [name, edit] = useState('');
  const [busy, wait] = useState(false);
  const [issue, report] = useState('');
  const confirm = useConfirm();
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    report('');
    setSnapshot(undefined);
    edit('');
    void api<DirectorySnapshot>('/v1/model-directory', { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setSnapshot(result);
    }).catch(error => { if (!controller.signal.aborted) report(errorText(error)); });
    return () => controller.abort();
  }, [open]);

  const data = snapshot ?? { services: [], models: [], director: null };
  const text = data.models.filter(m => m.kind === 'text' && m.enabled);
  const index = text.findIndex(m => matchesModel(m, data.director));
  const stale = !!data.director && index < 0;
  const service = data.services.find(s => s.resourceId === selected) ?? data.services.find(s => s.enabled) ?? data.services[0];
  const kind = service?.uses.includes(use) ? use : service?.uses[0] ?? 'text';
  const rows = data.models.filter(m => m.resourceId === service?.resourceId);
  const duplicate = rows.some(m => m.kind === kind && m.modelName === name.trim());

  async function update(body: DirectoryEdit) {
    if (busy) return;
    wait(true);
    report('');
    try {
      setSnapshot(await api<DirectorySnapshot>('/v1/model-directory', { method: 'POST', body }));
      if (body.action === 'save' && name.trim() === body.model.modelName) edit('');
      changed();
    } catch (error) { report(errorText(error)); }
    finally { wait(false); }
  }
  return <Modal open={open} title="型号与画面导演" onClose={close} closeDisabled={busy} className="model-directory-dialog">
    <div className="model-directory-body">
      {issue && <p role="alert">{issue}</p>}
      {!snapshot ? !issue && <p role="status">正在读取已保存的型号…</p> : <>
        <Field label="画面导演" hint="角色或故事可分别启用。留空或停用时，使用对话或执笔模型。">
          <Select truncateLabel value={index < 0 ? stale ? 'stale' : '' : String(index)} disabled={busy}
            onChange={e => void update({ action: 'director', model: e.target.value ? binding(text[Number(e.target.value)]) : null })}>
            <option value="">跟随对话或执笔</option>
            {stale && <option value="stale" disabled>{data.director?.modelName} · 暂不可用</option>}
            {text.map((row, i) => <option key={i} value={i}>{row.name} · {row.modelName}</option>)}
          </Select>
        </Field>
        {!service ? <p>请先添加对话或生图服务，再到这里保存型号。</p> : <>
          <Field label="管理服务" hint={service.enabled ? '服务默认型号自动列出。修改在本机保存，不会发起模型请求。' : '请先在服务详情中启用。'}>
            <Select value={service.resourceId} disabled={busy} onChange={e => { select(e.target.value); edit(''); }}>
              {data.services.map(s => <option key={s.resourceId} value={s.resourceId}>{s.name} · {s.protocol}{s.enabled ? '' : '（停用）'}</option>)}
            </Select>
          </Field>
          {rows.map(row => <div className="model-directory-item" key={row.kind + '/' + row.modelName}>
            <div><strong>{row.modelName}</strong><small>{row.kind === 'text' ? '文字' : '生图'}
              {row.origin === 'default' ? ' · 服务默认' : row.origin === 'legacy' ? ' · 旧故事沿用' : ''}
            </small></div>
            {row.kind === 'image' && <Field label="参考图">
              <Select aria-label={row.modelName + ' 参考图'} value={row.referenceLimit} disabled={busy || !service.enabled}
                onChange={e => void update({ action: 'save', model: binding(row), kind: row.kind, referenceLimit: Number(e.target.value) as ReferenceLimit })}>
                {capabilities.map((label, i) => <option key={label} value={i}>{label}</option>)}
              </Select>
            </Field>}
            {row.origin !== 'default' && <Button size="sm" variant="ghost" disabled={busy} aria-label={'移除 ' + row.modelName}
              onClick={async () => {
                if (await confirm({ title: '移除这个型号？', description: row.modelName + ' 将从候选中移除。使用它的故事需要重新选择。', confirmLabel: '移除' }))
                  await update({ action: 'remove', model: binding(row), kind: row.kind });
              }}>移除</Button>}
          </div>)}
          {service.enabled && <div className="model-directory-add">
            <Field label="用途">
              <Select value={kind} disabled={busy || service.uses.length < 2} onChange={e => { setUse(e.target.value as ModelUse); edit(''); }}>
                {service.uses.map(value => <option key={value} value={value}>{value === 'text' ? '文字' : '生图'}</option>)}
              </Select>
            </Field>
            <Field label="新型号" error={duplicate ? '该型号已保存' : undefined}>
              <EditableCombobox listLabel="已保存的型号" maxLength={300} value={name} disabled={busy}
                options={rows.filter(row => row.kind === kind).map(m => m.modelName)} onChange={edit} />
            </Field>
            <Button disabled={busy || !name.trim() || duplicate} onClick={() => void update({ action: 'save', kind,
              model: { resourceId: service.resourceId, endpoint: service.endpoint, modelName: name.trim() }, referenceLimit: 0 })}>添加型号</Button>
          </div>}
          <small>新生图型号默认仅收文字。开启参考图后按用途授权和画面需要选图，实际张数受工作流限制。</small>
        </>}
      </>}
      <footer className="ui-dialog-actions"><Button variant="primary" disabled={busy} onClick={close}>完成</Button></footer>
    </div>
  </Modal>;
}
