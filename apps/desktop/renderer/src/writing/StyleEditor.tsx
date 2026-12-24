import { useState } from 'react';
import type { Technique, WritingMode, WritingStyle } from '../../../../backend/src/domain/writing-style';
import { Button, Disclosure, Field, Input, Select, Textarea } from '../ui';
import { Directions } from './Direction';
import { scopeNames } from './text';

function Method({ method, change, remove }: {
  method: Technique; change: (fields: Partial<Technique>) => void; remove: () => void;
}) {
  const [cues, update] = useState(method.cues.join('、'));
  return <Disclosure title={method.when || '新增手法'} defaultOpen={!method.when}>
    <div className="writing-stack">
      <div className="writing-grid">
        <Field label="情境"><Input value={method.when} maxLength={90} onChange={e => change({ when: e.target.value })} /></Field>
        <Field label="适用范围"><Select value={method.scope} onChange={e => change({ scope: e.target.value as Technique['scope'] })}>
          {Object.entries(scopeNames).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </Select></Field>
      </div>
      <Field label="触发词" hint="用顿号隔开，最多 12 个，每个不超过 20 字。">
        <Input value={cues} maxLength={260} onChange={e => {
          update(e.target.value);
          change({ cues: e.target.value.split(/[、,，]/u).map(s => s.trim()).filter(Boolean) });
        }} />
      </Field>
      <Field label="写法"><Textarea rows={2} maxLength={240} value={method.how} onChange={e => change({ how: e.target.value })} /></Field>
      <Field label="示例（选填）"><Textarea rows={2} maxLength={800} value={method.sample} onChange={e => change({ sample: e.target.value })} /></Field>
      <div><Button size="sm" variant="ghost" onClick={remove}>移除这条手法</Button></div>
    </div>
  </Disclosure>;
}
export function StyleEditor({ card, update, initial }: { initial: WritingMode; card: WritingStyle; update: (c: WritingStyle) => void }) {
  const [mode, choose] = useState(initial);
  const [ids, setIds] = useState(() => card.techniques.map(() => crypto.randomUUID()));
  const change = (p: Partial<WritingStyle>) => update({ ...card, ...p });
  const field = (key: 'core' | 'dialogue' | 'narrative' | 'short' | 'avoid' | 'scene' | 'sceneExample' | 'shortExample' | 'storyExample', label: string, rows: number, max: number) =>
    <Field label={label}><Textarea rows={rows} value={card[key] ?? ''} maxLength={max} onChange={e => change({ [key]: e.target.value })} /></Field>;
  return <div className="writing-stack">
    <Field label="名称"><Input value={card.name} maxLength={48} onChange={e => change({ name: e.target.value })} /></Field>
    {field('core', '总则', 3, 1200)}
    <Directions mode={mode} choose={choose} />
    {mode === 'short' && <>
      {field('short', '短对白写法', 2, 120)}
      {field('shortExample', '短对白示例（仅供预览）', 2, 160)}
    </>}
    {mode === 'scene' && <>
      <Field label="情景写法"><Textarea rows={3} maxLength={1200} value={card.scene ?? card.narrative}
        onChange={e => change({ scene: e.target.value })} /></Field>
      {field('sceneExample', '情景示例（可用 *动作与神态* 和“对白”分段）', 7, 800)}
    </>}
    {mode === 'story' && <>
      {field('narrative', '故事写法', 3, 1200)}
      {field('storyExample', '故事示例', 7, 1200)}
    </>}
    {field('dialogue', '情景与故事的对白原则', 2, 900)}
    {field('avoid', '避免', 2, 520)}
    <strong>按情境选用的手法 · {card.techniques.length}/48</strong>
    {card.techniques.map((method, i) => <Method key={ids[i]} method={method}
      change={fields => change({ techniques: card.techniques.map((t, n) => i === n ? { ...t, ...fields } : t) })}
      remove={() => { setIds(ids.filter((_, n) => n !== i)); change({ techniques: card.techniques.filter((_, n) => n !== i) }); }} />)}
    <div><Button icon="plus" disabled={card.techniques.length >= 48} onClick={() => {
      setIds([...ids, crypto.randomUUID()]);
      change({ techniques: [...card.techniques, { when: '', how: '', scope: 'both', cues: [], sample: '' }] });
    }}>添加手法</Button></div>
  </div>;
}
