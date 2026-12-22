import { useState } from 'react';
import { Button, ControlButton, Field, Input, Switch, Textarea } from '../ui';
import type { Article, Character, StoryWorld } from './story-api';

export const emptyPerson = (): Character => ({
  name: '', identity: '', appearance: '', nature: '', bond: '', evidence: '', condition: '', locked: false, present: true,
});
export const emptyArticle = (): Article => ({ title: '', category: '', text: '', locked: false });

interface Editor<T> {
  initial: T;
  save: (value: T) => Promise<void> | void;
  cancel: () => void;
  existing?: string[];
  immutable?: boolean;
}

function FormActions({ cancel, busy, valid }: { cancel: () => void; busy: boolean; valid: boolean }) {
  return <div className="story-row">
    <Button disabled={busy} onClick={cancel}>取消</Button>
    <Button type="submit" variant="primary" busy={busy} disabled={!valid}>保存并返回</Button>
  </div>;
}

export function PersonForm({ initial, save, cancel, existing, immutable }: Editor<Character>) {
  const [person, setPerson] = useState(initial);
  const [busy, wait] = useState(false);
  const [error, report] = useState('');
  const changed = JSON.stringify({ ...initial, locked: false }) !== JSON.stringify({ ...person, locked: false });
  const duplicate = existing?.includes(person.name.trim());
  function field(key: keyof Omit<Character, 'locked' | 'present'>, label: string, rows?: number) {
    const onChange = (value: string) => setPerson({ ...person, [key]: value });
    return <Field label={label} error={key === 'name' && duplicate ? '已有同名人物，请添加区分称呼。' : undefined}>
      {rows ? <Textarea rows={rows} value={person[key]} maxLength={3000} onChange={e => onChange(e.target.value)} />
        : <Input value={person[key]} readOnly={key === 'name' && immutable} maxLength={key === 'name' ? 160 : 360}
            onChange={e => onChange(e.target.value)} />}
    </Field>;
  }
  return <form className="story-stack" onSubmit={async e => {
    e.preventDefault();
    if (!person.name.trim() || duplicate || busy) return;
    wait(true);
    try { await save({ ...person, name: person.name.trim(), locked: changed || person.locked }); }
    catch (error) { report(error instanceof Error ? error.message : '保存人物失败。'); }
    finally { wait(false); }
  }}>
    <div className="story-pair">{field('name', '人物称呼')}{field('bond', '关系')}</div>
    {field('identity', '身份与来历', 2)}
    {field('appearance', '形象与衣着', 2)}
    {field('nature', '性格与动机', 2)}
    {field('condition', '现状', 2)}
    {field('evidence', '共同经历', 2)}
    <Switch label="当前在场" checked={person.present} onCheckedChange={present => setPerson({ ...person, present })} />
    <Switch label={changed ? '手改后自动保护档案' : '保护人物档案'} disabled={changed} checked={changed || person.locked}
      onCheckedChange={locked => setPerson({ ...person, locked })} />
    {error && <p role="alert">{error}</p>}
    <FormActions busy={busy} valid={!!person.name.trim() && !duplicate} cancel={cancel} />
  </form>;
}

export function ArticleForm({ initial, save, cancel, existing, immutable }: Editor<Article>) {
  const [entry, update] = useState(initial);
  const [busy, wait] = useState(false);
  const [error, report] = useState('');
  const changed = entry.text !== initial.text || entry.title !== initial.title || entry.category !== initial.category;
  const duplicate = existing?.includes(entry.title.trim());
  const valid = !!entry.title.trim() && !!entry.text.trim() && !duplicate;
  return <form className="story-stack" onSubmit={async e => {
    e.preventDefault();
    if (!valid || busy) return;
    wait(true);
    try { await save({ ...entry, title: entry.title.trim(), locked: changed || entry.locked }); }
    catch (error) { report(error instanceof Error ? error.message : '保存设定失败。'); }
    finally { wait(false); }
  }}>
    <div className="story-pair">
      <Field label="条目名" error={duplicate ? '条目名已存在。' : undefined}>
        <Input maxLength={160} readOnly={immutable} value={entry.title} onChange={e => update({ ...entry, title: e.target.value })} />
      </Field>
      <Field label="分类"><Input maxLength={360} value={entry.category} onChange={e => update({ ...entry, category: e.target.value })} /></Field>
    </div>
    <Field label="设定正文"><Textarea rows={7} value={entry.text} maxLength={8000} onChange={e => update({ ...entry, text: e.target.value })} /></Field>
    <Switch label={changed ? '手改后自动保护条目' : '保护条目'} checked={changed || entry.locked} disabled={changed}
      onCheckedChange={locked => update({ ...entry, locked })} />
    {error && <p role="alert">{error}</p>}
    <FormActions busy={busy} valid={valid} cancel={cancel} />
  </form>;
}

export function PlanRecords({ world, save }: { world: StoryWorld; save: (patch: Partial<StoryWorld>) => void }) {
  const [selected, select] = useState<{ type: 'person' | 'lore'; index: number }>();
  const cancel = () => select(undefined);
  const { people, lore } = world;
  if (selected?.type === 'person') return <PersonForm initial={people[selected.index] ?? emptyPerson()} cancel={cancel}
    existing={people.filter((_, i) => i !== selected.index).map(p => p.name)} save={value => {
      const next = [...people]; next[selected.index] = value; save({ people: next }); cancel();
    }} />;
  if (selected?.type === 'lore') return <ArticleForm initial={lore[selected.index] ?? emptyArticle()} cancel={cancel}
    existing={lore.filter((_, i) => i !== selected.index).map(p => p.title)} save={value => {
      const next = [...lore]; next[selected.index] = value; save({ lore: next }); cancel();
    }} />;
  return <div className="story-stack">
    <div className="story-row"><h3>人物</h3><Button size="sm" icon="plus" onClick={() => select({ type: 'person', index: people.length })}>添加人物</Button></div>
    {people.map((p, index) => <ControlButton key={p.name} className="story-index-item" onClick={() => select({ type: 'person', index })}>
      <strong>{p.name}{p.locked ? ' · 已保护' : ''}</strong><span>{p.identity}　{p.bond}</span>
    </ControlButton>)}
    <div className="story-row"><h3>世界书</h3><Button size="sm" icon="plus" onClick={() => select({ type: 'lore', index: lore.length })}>添加设定</Button></div>
    {lore.map((a, index) => <ControlButton key={a.title} className="story-index-item" onClick={() => select({ type: 'lore', index })}>
      <strong>{a.title}{a.locked ? ' · 已保护' : ''}</strong><span>{a.text}</span>
    </ControlButton>)}
  </div>;
}
