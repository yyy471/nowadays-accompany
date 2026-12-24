import { useState } from 'react';
import { identity, modelOption, type ModelChoice, type ModelIdentity } from '../../../../backend/src/domain/model-directory';
import type { WritingMode, WritingSelection, WritingStyle } from '../../../../backend/src/domain/writing-style';
import { trialCalls, type Metered, type TrialResult } from '../../../../backend/src/domain/writing-workshop';
import { Button, Field, Input, Select, Textarea, useConfirm } from '../ui';
import { writing } from './api';
import { SceneExcerpt } from './SceneExcerpt';
import { downloadText } from './text';
import { Costs, ModelSelect, useWritingJob } from './WorkControls';

export const modes = { short: '短句直出', scene: '场景对话', story: '故事扩写' };

export function Trial({ selection, models, initial, cards, defaultMode, roleId, onBusy, back }: {
  onBusy: (busy: boolean) => void;
  back: () => void;
  roleId?: string;
  selection: WritingSelection; models: ModelChoice[]; initial?: ModelIdentity | null; cards: WritingStyle[]; defaultMode: WritingMode;
}) {
  const job = useWritingJob(onBusy);
  const confirm = useConfirm();
  const [mode, choose] = useState(defaultMode);
  const [model, setModel] = useState(() => {
    const first = modelOption(models, 'text', initial) || models.find(m => m.kind === 'text' && m.enabled);
    return first && identity(first);
  });
  const [reference, compare] = useState('base');
  const [character, introduce] = useState('');
  const [text, write] = useState('');
  const [length, target] = useState(600);
  const [next, connect] = useState('');
  const [result, show] = useState<(Metered<TrialResult> & { names: string[] })>();
  const [portrait, remember] = useState<{ text: string; shortened: boolean }>();
  const other = cards.find(c => c.id === reference);
  const choices = reference === 'solo' ? [selection] : [other ? { card: other, extra: selection.extra } : null, selection];
  const count = trialCalls({ length, mode, choices });

  async function loadRole() {
    if (!roleId) return;
    if (character.trim() && !await confirm({ title: '替换试写的人物资料？', description: '会替换当前文本框的内容，角色卡不会变化。', confirmLabel: '替换' })) return;
    await job.run(async signal => {
      const data = await writing.portrait(roleId, mode === 'short' ? 'short' : 'scene', signal);
      introduce(data.text);
      remember(data);
    });
  }

  async function start() {
    if (!model) return;
    show(undefined);
    await job.run(async (signal, update) => {
      const response = await writing.trial({
        model, requestId: crypto.randomUUID(), mode, text, length: mode === 'story' ? length : 600, next: mode === 'story' ? next : '', character, choices,
      }, signal, update);
      show({ ...response, names: choices.map(c => c?.card.name || '不加文风') });
    });
  }
  const leave = <Button size="sm" disabled={job.busy} onClick={back}>返回文风库</Button>;
  if (result) return <>
    <div className="writing-stack writing-scroll" key="results">
      <div className="writing-line">
        <h3>{modes[mode]} · {result.texts.length === 2 ? '同题对照' : '试写结果'}</h3>
        <Button size="sm" onClick={() => show(undefined)}>调整条件</Button>
      </div>
      <Costs value={result.costs} />
      <details><summary>回看本次输入</summary>
        <p className="writing-excerpt">{text}</p>{next && mode === 'story' && <small>下文第一幕 · {next}</small>}
      </details>
      <div className={result.texts.length > 1 ? 'writing-grid writing-results' : 'writing-results'}>
        {result.texts.map((body, i) => <article key={i}>
          <div className="writing-line"><strong>{result.names[i]} · {body.replace(/\s/gu, '').length} 字</strong>
            <Button size="sm" variant="ghost" onClick={() => downloadText('试写-' + result.names[i], body)}>存为 TXT</Button></div>
          {mode === 'scene' ? <SceneExcerpt text={body} /> : <p>{body}</p>}
        </article>)}
      </div>
    </div>
    <div className="writing-foot">{leave}</div>
  </>;
  return <>
    <div className="writing-stack writing-scroll" key="form">
      <div className="writing-grid">
        <Field label="试写模式"><Select value={mode} disabled={job.busy} onChange={e => {
          if (character === portrait?.text) introduce('');
          remember(undefined);
          choose(e.target.value as WritingMode);
        }}>
          {Object.entries(modes).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
        </Select></Field>
        <ModelSelect label="试写模型" model={model} models={models} change={setModel} disabled={job.busy} />
      </div>
      <Field label="对照组"><Select value={reference} onChange={e => compare(e.target.value)} disabled={job.busy}>
        <option value="base">同题，不加文风</option><option value="solo">只试写当前文风</option>
        {cards.filter(c => c.id !== selection.card.id).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </Select></Field>
      {roleId && <div className="writing-line">
        <small>只读取当前阶段的人物资料，核对后再试写。</small>
        <Button size="sm" disabled={job.busy} onClick={loadRole}>填入当前角色资料</Button>
      </div>}
      <Field label="人物与已知事实（选填）" hint={portrait?.shortened ? '仅填入前 8000 字，请检查并精简后试写。' : undefined}>
        <Textarea rows={2} value={character} maxLength={8000} disabled={job.busy} onChange={e => introduce(e.target.value)}
          placeholder="例如，两人是刚认识的同事，互称姓氏。上次见面时他忘了带伞。" />
      </Field>
      <Field label={mode === 'story' ? '大纲或待扩写片段' : '对方说的话与当下情境'}>
        <Textarea rows={mode === 'story' ? 5 : 3} maxLength={12000} value={text} onChange={e => write(e.target.value)}
          disabled={job.busy} placeholder={mode === 'story' ? '写下事件、冲突和希望保留的事实。' : '活动还要半小时。你等我吗？不方便就先走。'} />
      </Field>
      {mode === 'story' && <div className="writing-grid writing-length">
        <Field label="目标字数"><Input type="number" value={length || ''} disabled={job.busy} min={100} max={8000} step={100}
          onChange={e => target(Number(e.target.value))} /></Field>
        <Field label="下文第一幕（选填）"><Textarea value={next} maxLength={1200} rows={2} disabled={job.busy}
          onChange={e => connect(e.target.value)} placeholder="写到这一幕之前停笔，保留下一段的动作。" /></Field>
      </div>}
      <small>仅向所选模型发送本页填写的内容与所选写法，不读取聊天记录，也不写入角色记忆或故事。
        {mode === 'story' && length > 2000 && '长文共用一份分段计划，实际字数会有浮动。'}</small>
    </div>
    <div className="writing-foot">
      {job.status}
      {!job.busy && <div className="writing-line">
        {leave}
        <Button size="sm" variant="primary" onClick={start} disabled={!model || !text.trim() ||
          (mode === 'story' && (!Number.isInteger(length) || length < 100 || length > 8000))}>开始试写 · {count} 次调用</Button>
      </div>}
    </div>
  </>;
}
