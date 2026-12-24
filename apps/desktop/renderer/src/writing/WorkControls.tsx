import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { identity, modelOption, type ModelChoice, type ModelIdentity } from '../../../../backend/src/domain/model-directory';
import type { StoryCosts } from '../../../../backend/src/domain/story';
import type { WritingStep } from '../../../../backend/src/domain/writing-workshop';
import { errorText } from '../lib/error-text';
import { Button, Field, Select } from '../ui';

export function useResultTop(finished: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { ref.current?.scrollIntoView({ block: 'start' }); }, [finished]);
  return ref;
}

export function useWritingJob(onBusy: (busy: boolean) => void) {
  const request = useRef<AbortController | null>(null);
  const [progress, set] = useState<WritingStep>();
  const [problem, report] = useState('');
  const stop = () => request.current?.abort();
  useEffect(() => () => request.current?.abort(), []);
  async function run(task: (signal: AbortSignal, update: (value: WritingStep) => void) => Promise<void>) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    onBusy(true);
    report('');
    set({ label: '正在准备', current: 0, total: 0, reused: false });
    try { await task(controller.signal, set); }
    catch (e) { report(controller.signal.aborted ? '已停止，已发出的请求可能仍会计费。' : errorText(e)); }
    finally { request.current = null; set(undefined); onBusy(false); }
  }
  return { run, busy: !!progress, report, status: <>
    {progress && <div className="writing-line writing-progress" role="status">
      <span>{progress.label}{progress.total > 0 && ' · ' + progress.current + '/' + progress.total}{progress.reused && ' · 已恢复'}</span>
      <Button size="sm" onClick={stop}>停止</Button>
    </div>}
    {problem && <p className="writing-problem" role="alert">{problem}</p>}
  </> };
}

export function ModelSelect({ models, model, change, label, disabled }: {
  models: ModelChoice[]; model?: ModelIdentity | null; change: (model: ModelIdentity) => void; label: string; disabled?: boolean;
}) {
  const choices = models.filter(m => m.kind === 'text' && m.enabled);
  const current = modelOption(choices, 'text', model);
  return <Field label={label} hint={!choices.length ? '请先在模型服务里启用文字模型。' : undefined}>
    <Select disabled={disabled} truncateLabel value={current ? String(choices.indexOf(current)) : ''} onChange={e => {
      const row = choices[Number(e.target.value)];
      if (row) change(identity(row));
    }}>
      <option value="" disabled>请选择模型</option>
      {choices.map((row, i) => <option key={i} value={i}>{row.name} · {row.modelName}</option>)}
    </Select>
  </Field>;
}
export function Costs({ value }: { value: StoryCosts }) {
  return <small>已调用 {value.requests} 次 · 输入 {value.input.toLocaleString()} / 输出 {value.output.toLocaleString()} Token
    {value.actualUsd !== null ? ' · 已知费用 $' + value.actualUsd.toFixed(4) : ''}
    {value.unknown > 0 ? ' · ' + value.unknown + ' 次未返回费用' : ''}</small>;
}
