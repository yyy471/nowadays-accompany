import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import { Button, Disclosure, Field, Input, Select } from '../../ui';
import type { ImageForm, WorkflowKind, WorkflowSlot } from '../../image-config';

type Mapping = WorkflowSlot['mapping'];
type Output = { id: string; type: string; mapping: Mapping; issues: string[]; unchecked: string[] };
type Review = Pick<WorkflowSlot, 'graph' | 'hash' | 'name' | 'source'> & { outputs: Output[] };
const labels = { person: '人物', background: '背景', reference: '参考图' };
const fields = {
  prompt: '正向提示词', negativePrompt: '负向提示词', image: '服饰参考图', width: '宽度', height: '高度',
  seed: '种子', steps: '采样步数', cfg: '提示词引导', modelPath: '模型名称', sampler: '采样器', scheduler: '调度器',
};

function branchChoices(slot: WorkflowSlot) {
  const nodes = slot.graph as Record<string, { class_type: string; inputs: Record<string, unknown> }>;
  const choices: { id: string; type: string; label: string }[] = [];
  const pending = [slot.output], seen = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (seen.has(id) || !Object.hasOwn(nodes, id)) continue;
    seen.add(id);
    const node = nodes[id]!;
    for (const [field, value] of Object.entries(node.inputs)) {
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string') pending.push(value[0]);
      else if (typeof value === 'number' || typeof value === 'string') {
        choices.push({ id: id + '.' + field, type: typeof value, label: id + ' · ' + node.class_type + ' · ' + field });
      }
    }
  }
  return choices;
}

function MappingFields({ slot, kind, busy, update }: {
  slot: WorkflowSlot; kind: WorkflowKind; busy: boolean; update: (slot: WorkflowSlot) => void;
}) {
  const choices = branchChoices(slot);
  const field = (key: keyof Mapping) => {
    const value = slot.mapping[key] ?? '';
    const type = ['width', 'height', 'steps', 'cfg', 'seed'].includes(key) ? 'number' : 'string';
    const required = key === 'prompt' || key === 'image' || (key === 'negativePrompt' && slot.negativeMode !== 'keep');
    const missing = !!value && !choices.some(item => item.id === value && item.type === type);
    return <Field key={key} label={fields[key]} error={missing ? '原输入已变更，请重新选择' : required && !value ? '请选择输入' : undefined}>
      <Select disabled={busy} value={value} onChange={event => {
        const mapping = { ...slot.mapping };
        if (event.target.value) mapping[key] = event.target.value;
        else delete mapping[key];
        update({ ...slot, mapping });
      }}>
        <option value="">{required ? '请选择输入' : '沿用工作流'}</option>
        {missing && <option value={value} disabled>{value}（已失效）</option>}
        {choices.filter(item => item.type === type).map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </Select>
    </Field>;
  };
  return <>
    {field('prompt')}
    {kind === 'reference' && field('image')}
    <Disclosure title="高级映射" description="仅覆盖选中的参数，其余沿用工作流">
      <Field label="负向提示词处理"><Select disabled={busy} value={slot.negativeMode}
        onChange={e => {
          const negativeMode = e.target.value as WorkflowSlot['negativeMode'];
          const mapping = { ...slot.mapping };
          if (negativeMode === 'keep') delete mapping.negativePrompt;
          update({ ...slot, mapping, negativeMode });
        }}>
        <option value="keep">沿用工作流</option><option value="append">追加角色负向提示词</option><option value="replace">替换原内容</option>
      </Select></Field>
      {slot.negativeMode !== 'keep' && field('negativePrompt')}
      {(['width', 'height', 'seed', 'steps', 'cfg', 'sampler', 'scheduler', 'modelPath'] as const).map(field)}
    </Disclosure>
  </>;
}

export function WorkflowPicker({ form, busy, onPatch, error }: {
  form: ImageForm; busy: boolean; onPatch: (patch: Partial<ImageForm>) => void; error?: string;
}) {
  const [kind, setKind] = useState<WorkflowKind>(form.modelType === 'img2img' ? 'reference' : 'person');
  const [names, setNames] = useState<string[] | null>(null);
  const [candidate, setCandidate] = useState<Review | null>(null);
  const [outputId, setOutput] = useState('');
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState('');
  const abort = useRef<AbortController | null>(null);
  const root = '/v1/image-services/' + encodeURIComponent(form.serviceId) + '/workflows';
  const current = form.workflows?.[kind];
  const output = candidate?.outputs.find(v => v.id === outputId);
  const disabled = busy || loading;
  const reset = () => { abort.current?.abort(); setLoading(false); setCandidate(null); setMessage(''); };
  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => { reset(); setKind(form.modelType === 'img2img' ? 'reference' : 'person'); }, [form.modelType]);
  const read = async (name?: string, file?: File) => {
    reset();
    const controller = new AbortController();
    abort.current = controller;
    const { signal } = controller;
    setLoading(true);
    try {
      if (!name) {
        const result = await api<{items: string[]}>(root, { signal });
        if (signal.aborted) return;
        setNames(result.items);
        if (!result.items.length) setMessage('目录为空。可直接导入 JSON 文件。');
        return;
      }
      if (file && file.size > 6 * 1024 * 1024) throw new Error('工作流文件需小于 6 MiB');
      const json = file ? JSON.parse(await file.text()) : undefined;
      const result = await api<Review>(root + '/inspect', { method: 'POST', signal, body: { name, json } });
      if (signal.aborted) return;
      setCandidate({ ...result, name, source: file ? 'file' : 'server' });
      setOutput(result.outputs.find(o => o.id === current?.output && name === current.name)?.id ??
        (result.outputs.length === 1 ? result.outputs[0]!.id : ''));
    } catch (reason) {
      if (!signal.aborted) setMessage(errorText(reason) || '无法读取工作流，请导入 API JSON。');
    } finally { if (!signal.aborted) setLoading(false); }
  };
  const change = (next?: WorkflowSlot) => {
    const workflows = { ...form.workflows };
    if (next) workflows[kind] = next;
    else delete workflows[kind];
    onPatch({ workflows: Object.keys(workflows).length ? workflows : null });
  };
  const same = candidate && current && current.name === candidate.name && current.source === candidate.source;
  const apply = () => {
    if (!candidate || !output) return;
    const { graph, hash, name, source } = candidate;
    const preserve = same && current?.output === output.id;
    const mapping = { ...(preserve ? current.mapping : output.mapping) };
    if (!preserve) delete mapping.negativePrompt;
    if (kind !== 'reference') delete mapping.image;
    change({ graph, name, hash, source, output: output.id, mapping, negativeMode: preserve ? current.negativeMode : 'keep' });
    reset();
  };
  return <>
    <Field label="工作流用途" error={error} hint="角色保存一份副本。重新读取后，确认同步才会替换。">
      <Select value={kind} disabled={busy} onChange={event => { reset(); setKind(event.target.value as WorkflowKind); }}>
        {(Object.keys(labels) as WorkflowKind[]).map(key => <option value={key} key={key}>{labels[key]} · {form.workflows?.[key]?.name ?? '未绑定'}</option>)}
      </Select>
    </Field>
    <div className="nd-image-actions">
      <Button size="sm" busy={loading} disabled={busy} onClick={() => void read()}>读取工作流</Button>
      {current?.source === 'server' && <Button size="sm" variant="ghost" disabled={disabled} onClick={() => void read(current.name)}>检查更新</Button>}
    </div>
    {names && names.length > 0 && <Field label="服务端工作流"><Select disabled={disabled} value={candidate?.source === 'server' ? candidate.name : ''} onChange={e => e.target.value ? void read(e.target.value) : reset()}>
      <option value="">选择已保存的工作流</option>{names.map(name => <option key={name} value={name}>{name}</option>)}
    </Select></Field>}
    <Field label="导入工作流 JSON" hint="支持 API 和常规编辑器格式。复杂子图请先导出 API JSON。">
      <Input type="file" accept=".json,application/json" disabled={disabled} onChange={event => {
        const file = event.target.files?.[0]; event.target.value = ''; if (file) void read(file.name, file);
      }}/>
    </Field>
    {message && <p role="status" className="nd-appearance-hint">{message}</p>}
    {candidate && <>
      <Field label="图片输出" hint={same ? current.hash === candidate.hash ? '与已绑定版本一致' : '工作流已变更，请核对输出和原映射' : candidate.name}>
        <Select value={outputId} disabled={disabled} onChange={e => setOutput(e.target.value)}>
          <option value="">请选择输出节点</option>
          {candidate.outputs.map(o => <option key={o.id} value={o.id}>{o.id} · {o.type}</option>)}
        </Select>
      </Field>
      {output && <p role="status" className="nd-appearance-hint">{output.issues.length ? output.issues.join(' · ') : output.unchecked.length ? '节点齐全，部分参数需试画确认' : '节点和参数检查通过，尚未试画'}</p>}
      <div className="nd-image-actions">
        <Button size="sm" disabled={disabled || !output} onClick={apply}>{same ? '同步到草稿' : '绑定' + labels[kind] + '工作流'}</Button>
        <Button size="sm" variant="ghost" onClick={reset}>取消</Button>
      </div>
    </>}
    {current && <>
      <p className="nd-appearance-hint">{current.name} · 输出 {current.output} · {current.hash.slice(0, 8)}</p>
      {current.source === 'server' && names && !names.includes(current.name) && <p role="status">目录里已找不到原文件，将继续使用保存的副本。</p>}
      <MappingFields slot={current} kind={kind} busy={disabled} update={change}/>
      <Button size="sm" variant="ghost" disabled={disabled} onClick={() => { change(); reset(); }}>解除{labels[kind]}绑定</Button>
    </>}
    {!form.workflows && !form.workflow && <p className="nd-appearance-hint">未绑定时，文生图使用内置 MOSS-Image 模板。</p>}
  </>;
}
