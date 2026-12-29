import { useState, type ReactNode } from 'react';
import { Button, ControlButton, Field, Input, ListDetailLayout, SearchInput, Select, Switch, Textarea } from '../ui';
import {
  changedCharacterFields, hasCharacterProtection, normalizeLockedFields, revisedArticle,
  type CharacterLockedField,
} from '../../../../backend/src/domain/story';
import { usePendingEdit } from './StoryEdits';
import { ArticleSource } from './StorySources';
import type { Article, Character, SourceDocument, StoryWorld } from './story-api';

const personFieldLabels: Record<CharacterLockedField, string> = {
  identity: '身份与来历',
  appearance: '形象与衣着',
  nature: '性格与动机',
  condition: '现状',
  bond: '关系',
  evidence: '共同经历',
};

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
  const [clearedProtection, setClearedProtection] = useState(false);
  const [busy, wait] = useState(false);
  const [error, report] = useState('');
  const editedFields = changedCharacterFields(initial.name ? initial : undefined, person);
  const baseLockedFields = clearedProtection ? [] : (person.lockedFields ?? []);
  const effectiveLockedFields = normalizeLockedFields([...baseLockedFields, ...editedFields]);
  const duplicate = existing?.includes(person.name.trim());
  function field(key: keyof Omit<Character, 'locked' | 'lockedFields' | 'present'>, label: string, rows?: number) {
    const onChange = (value: string) => setPerson({ ...person, [key]: value });
    return <Field label={label} error={key === 'name' && duplicate ? '已有同名人物，请添加区分称呼。' : undefined}>
      {rows ? <Textarea rows={rows} value={person[key]} maxLength={3000} onChange={e => onChange(e.target.value)} />
        : <Input value={person[key]} readOnly={key === 'name' && immutable} maxLength={key === 'name' ? 160 : 360}
            onChange={e => onChange(e.target.value)} />}
    </Field>;
  }
  const valid = !!person.name.trim() && !duplicate;
  const dirty = clearedProtection || JSON.stringify(person) !== JSON.stringify(initial);
  usePendingEdit(dirty ? { label: '人物档案', valid, busy, save: submit } : null);
  async function submit() {
    if (!valid || busy) return false;
    wait(true);
    try {
      const next: Character = { ...person, name: person.name.trim(), locked: person.locked };
      if (effectiveLockedFields?.length) {
        next.lockedFields = effectiveLockedFields;
      } else if (clearedProtection) {
        // 显式传空数组通知服务端清空已有字段保护，与旧客户端漏传区分。
        next.lockedFields = [];
      } else {
        delete next.lockedFields;
      }
      await save(next);
      return true;
    } catch (error) { report(error instanceof Error ? error.message : '保存人物失败。'); return false; }
    finally { wait(false); }
  }
  return <form className="story-stack" onSubmit={e => { e.preventDefault(); void submit(); }}>
    <div className="story-pair">{field('name', '人物称呼')}{field('bond', '关系')}</div>
    {field('identity', '身份与来历', 2)}
    {field('appearance', '形象与衣着', 2)}
    {field('nature', '性格与动机', 2)}
    {field('condition', '现状', 2)}
    {field('evidence', '共同经历', 2)}
    <Switch label="当前在场" checked={person.present} onCheckedChange={present => setPerson({ ...person, present })} />
    <Switch label="锁定整张人物档案（停止现状与关系自动演进）" checked={person.locked}
      onCheckedChange={locked => setPerson({ ...person, locked })} />
    {!person.locked && effectiveLockedFields?.length ? <div className="story-row">
      <small>已保护字段：{effectiveLockedFields.map(key => personFieldLabels[key]).join('、')}（未保护字段仍随剧情演进）</small>
      {!editedFields.length && baseLockedFields.length ? (
        <Button size="sm" variant="ghost" onClick={() => setClearedProtection(true)}>清除字段保护</Button>
      ) : null}
    </div> : null}
    {error && <p role="alert">{error}</p>}
    <FormActions busy={busy} valid={valid} cancel={cancel} />
  </form>;
}

export function ArticleForm({ initial, save, cancel, existing, immutable, sources }: Editor<Article> & { sources?: SourceDocument[] | undefined }) {
  const [entry, update] = useState(initial);
  const [busy, wait] = useState(false);
  const [error, report] = useState('');
  const changed = entry.text !== initial.text || entry.title !== initial.title || entry.category !== initial.category;
  const duplicate = existing?.includes(entry.title.trim());
  const valid = !!entry.title.trim() && !!entry.text.trim() && !duplicate;
  usePendingEdit(changed || initial.locked !== entry.locked ? { label: '世界书设定', valid, busy, save: submit } : null);
  async function submit() {
    if (!valid || busy) return false;
    wait(true);
    try {
      await save(revisedArticle(initial, { ...entry, title: entry.title.trim(), locked: changed || entry.locked }));
      return true;
    } catch (error) { report(error instanceof Error ? error.message : '保存设定失败。'); return false; }
    finally { wait(false); }
  }
  return <form className="story-stack" onSubmit={e => { e.preventDefault(); void submit(); }}>
    <div className="story-pair">
      <Field label="条目名" error={duplicate ? '条目名已存在。' : undefined}>
        <Input maxLength={160} readOnly={immutable} value={entry.title} onChange={e => update({ ...entry, title: e.target.value })} />
      </Field>
      <Field label="分类"><Input maxLength={360} value={entry.category} onChange={e => update({ ...entry, category: e.target.value })} /></Field>
    </div>
    <Field label="设定正文"><Textarea rows={7} value={entry.text} maxLength={8000} onChange={e => update({ ...entry, text: e.target.value })} /></Field>
    {changed && initial.citation ? <small>修改条目后将取消旧版原文关联，保留原始资料。</small>
      : <ArticleSource entry={entry} sources={sources} />}
    <Switch label={changed ? '手改后自动保护条目' : '保护条目'} checked={changed || entry.locked} disabled={changed}
      onCheckedChange={locked => update({ ...entry, locked })} />
    {error && <p role="alert">{error}</p>}
    <FormActions busy={busy} valid={valid} cancel={cancel} />
  </form>;
}

export function PlanRecords({ world, save, sources, people, picture, check }: {
  check: () => boolean | Promise<boolean>;
  world: StoryWorld;
  sources: SourceDocument[] | undefined;
  people: boolean;
  save: (patch: Partial<StoryWorld>) => void;
  picture: (target: 'person' | 'lore', name: string) => ReactNode;
}) {
  const [selected, select] = useState(0);
  const [editing, edit] = useState<number>();
  const [filter, search] = useState('');
  const [group, choose] = useState('');
  const cancel = () => edit(undefined);
  const categories = [...new Set(world.lore.map(a => a.category || '其他'))];
  const query = filter.trim().toLocaleLowerCase();
  const matches = (values: string[]) => values.join(' ').toLocaleLowerCase().includes(query);
  // 保留未筛选时的数组索引，避免修改同名的其他分类或第一条结果。
  const rows = people
    ? world.people.map((p, i) => ({ i, title: p.name, text: p.identity || p.bond, locked: hasCharacterProtection(p),
      show: matches([p.name, p.identity, p.bond, p.nature, p.appearance, p.condition, p.evidence]) }))
    : world.lore.map((a, i) => ({ i, title: a.title, text: a.text, locked: a.locked,
      show: (!group || group === (a.category || '其他')) && matches([a.title, a.text, a.category, ...(a.keywords ?? [])]) }));
  const visible = rows.filter(row => row.show);
  const row = visible.find(r => r.i === selected) ?? visible[0];
  const person = row && people ? world.people[row.i] : undefined;
  const article = row && !people ? world.lore[row.i] : undefined;
  const afterSave = (patch: Partial<StoryWorld>, index: number) => {
    save(patch);
    select(index);
    search(''); choose(''); cancel();
  };
  const label = people ? '人物' : '设定';
  const isAdding = editing === rows.length;

  const editDetail = editing !== undefined ? {
    key: 'edit-' + editing,
    title: (isAdding ? '添加' : '编辑') + label,
    headerActions: <Button size="sm" variant="ghost" onClick={cancel}>取消</Button>,
    content: <div className="story-stack story-plan-detail">
      {people
        ? <PersonForm key={editing} initial={world.people[editing] ?? emptyPerson()} cancel={cancel}
            existing={world.people.filter((_, i) => i !== editing).map(p => p.name)} save={value => {
              const next = [...world.people]; next[editing] = value; afterSave({ people: next }, editing);
            }} />
        : <ArticleForm key={editing} sources={sources} initial={world.lore[editing] ?? { ...emptyArticle(), category: group }} cancel={cancel}
            existing={world.lore.filter((_, i) => i !== editing).map(a => a.title)} save={value => {
              const next = [...world.lore]; next[editing] = value; afterSave({ lore: next }, editing);
            }} />}
    </div>,
  } : undefined;

  const viewDetail = row ? {
    key: row.i,
    title: <span className="story-file-excerpt" title={row.title}>{row.title}</span>,
    headerActions: <Button size="sm" icon="edit" onClick={() => edit(row.i)}>编辑{label}</Button>,
    content: <article className="story-plan-detail story-plan-detail-flow">
      <div className="story-plan-detail-copy">
        {article?.category && <span className="story-plan-detail-tag">{article.category}</span>}
        {person && [['身份与来历', person.identity], ['形象与衣着', person.appearance], ['性格与动机', person.nature],
          ['现状', person.condition], ['关系', person.bond], ['共同经历', person.evidence]].map(([name, value]) =>
          value && <section className="story-plan-detail-section" key={name}>
            <h3>{name}</h3>
            <p>{value}</p>
          </section>)}
        {article && <div className="story-plan-detail-section">
          <p>{article.text}</p>
          <ArticleSource entry={article} sources={sources} />
        </div>}
      </div>
      <div className="story-plan-detail-media">
        {picture(people ? 'person' : 'lore', row.title)}
      </div>
    </article>,
  } : undefined;

  return <ListDetailLayout className="story-plan-directory" listTitle={people ? '人物名单' : '世界书'}
    listTools={<div className="story-plan-filters">
      <SearchInput label="搜索资料" placeholder={people ? '姓名、身份或经历' : '条目、正文或关键词'} value={filter}
        onChange={e => search(e.target.value)}
        clear={{ label: '清除检索', onClear: () => search('') }} />
      <div className="story-row">
        {!people && <Field label="分类"><Select truncateLabel value={group} onChange={e => choose(e.target.value)}>
          <option value="">全部分类</option>
          {categories.map(c => <option key={c} value={c}>{c}</option>)}
        </Select></Field>}
        <Button size="sm" icon="plus" onClick={async () => { if (await check()) edit(rows.length); }}>添加{label}</Button>
      </div>
    </div>}
    list={open => <div className="story-stack story-plan-index">
      {!visible.length && <p className="story-plan-empty-list">没有符合条件的资料。</p>}
      {visible.map(r => <ControlButton key={r.i} aria-current={editing === undefined && r.i === row?.i} className="story-index-item"
        onClick={async event => {
          const target = event.currentTarget;
          if (await check()) { cancel(); select(r.i); open(target); }
        }}>
        <strong>{r.title}{r.locked ? ' · 已保护' : ''}</strong>
        <span className="story-file-excerpt">{r.text}</span>
      </ControlButton>)}
    </div>}
    detail={editDetail ?? viewDetail}
    emptyDetail={<p className="story-plan-empty">选择左侧条目查看或编辑{label}。</p>} />;
}
