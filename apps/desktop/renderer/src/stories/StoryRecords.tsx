import { useState } from 'react';
import { Button, ControlButton, Disclosure, Field, Icon, Input, Select, Textarea, useConfirm } from '../ui';
import { errorText } from '../lib/error-text';
import { ArticleForm, emptyArticle, emptyPerson, PersonForm } from './Dossier';
import { artPath, type Article, type Character, type StoryWorld } from './story-api';
import { StoryVisuals } from './StoryVisuals';
import { SourceList } from './StorySources';
import { WorldReviewPanel } from './WorldReviewPanel';
import type { Reading } from './useReading';

interface RecordProps {
  term: string;
  session: Reading;
  world: StoryWorld;
  editable: boolean;
}

export function People({ term, session, world, editable, quick, details }: RecordProps & {
  quick: boolean; details: (name: string) => void;
}) {
  const { story, edit, paint } = session;
  const [selected, choose] = useState(term);
  const [editing, form] = useState<Character>();
  const [portrait, show] = useState<string>();
  const [direction, say] = useState('');
  const [error, report] = useState('');
  const [busy, wait] = useState(false);
  const person = world.people.find(p => p.name === selected) ?? world.people[0];
  const name = person?.name;
  const list = story.artwork.filter(a => a.kind === 'portrait' && a.name === name && !story.retired?.includes(a.id));
  const usable = list.filter(item => (item.sequence ?? 0) >= story.validFrom);
  const official = usable.find(item => item.selected);
  const current = list.find(item => item.id === portrait) ?? official ?? usable.at(-1);
  const historical = current && !usable.includes(current);
  const facts = world.facts.filter(f => f.subject.includes(name) || f.detail.includes(name));
  async function request(work: () => Promise<void>) {
    try { wait(true); report(''); await work(); }
    catch (error) { report(errorText(error)); }
    finally { wait(false); }
  }
  if (editing) return <PersonForm initial={editing} immutable={!!editing.name} cancel={() => form(undefined)}
    existing={world.people.filter(p => p.name !== editing.name).map(p => p.name)} save={async value => {
      await edit({ kind: 'person', person: value }); choose(value.name); form(undefined);
    }} />;
  if (quick && term && term !== person?.name) return <p>{term} 的档案将在读完本轮后更新。</p>;
  if (quick && person) return <>
    <div className="story-person">
      {official ? <img className="story-miniature" src={artPath(story.id, official.id)} alt={name} /> : <Icon name="user" size={64} />}
      <div className="story-stack"><h2>{name}</h2><p>{person.identity}</p><p>{person.condition || person.bond}</p></div>
    </div>
    <Button onClick={() => details(name)}>查看档案</Button>
  </>;
  return <>
    <div className="story-row">
      <small>{world.people.length} 位已知人物　·　{world.people.filter(p => p.present).length} 位在场</small>
      <StoryVisuals story={story} disabled={!editable} world={world} list={story.visuals} sources={story.sources}
        initial={{ target: 'person', subject: name }} apply={edit => session.edit({ kind: 'visual', edit })} />
      <Button size="sm" icon="plus" disabled={!editable} onClick={() => form(emptyPerson())}>添加人物</Button>
    </div>
    <div className="story-columns">
      <nav className="story-index" aria-label="人物名单">
        {world.people.map(row => <ControlButton key={row.name} className="story-index-item" aria-current={row.name === name}
          onClick={() => { choose(row.name); show(undefined); say(''); report(''); }}>
          <strong>{row.name}</strong><small>{row.present ? '在场' : '离场'}{row.locked ? ' · 已保护' : ''}</small>
        </ControlButton>)}
      </nav>
      {person ? <>
        <div className="story-portrait story-stack">
          {current ? <img src={artPath(story.id, current.id)} alt={name + '定妆'} /> :
            <div className="story-silhouette"><Icon name="user" size={100} /><small>尚未定妆</small></div>}
          {(list.length > 1 || list.length > usable.length) && <div className="story-film">
            {list.map((item, i) => <ControlButton key={item.id} className="story-tile" aria-pressed={current?.id === item.id} onClick={() => show(item.id)}>
              <img loading="lazy" src={artPath(story.id, item.id)} alt="" />{!usable.includes(item) ? '旧版 ' + (i + 1) : item.selected ? '使用中' : '版本 ' + (i + 1)}
            </ControlButton>)}
          </div>}
          {historical && <small>这版定妆早于现状变化，仅供回看。</small>}
          {current && !historical && !current.selected && <Button size="sm" disabled={!editable} busy={busy}
            onClick={() => request(() => edit({ kind: 'portrait', asset: current.id }))}>选为定妆</Button>}
          {list.length === 1 && official && <small>正在使用此定妆</small>}
          {story.options.painter ? <>
            <Field label="定妆要求"><Textarea rows={2} placeholder="可留空，或描述想调整的地方" maxLength={800}
              value={direction} onChange={e => say(e.target.value)} /></Field>
            <Button size="sm" icon="image" disabled={!editable || story.painting > 0} busy={busy}
              onClick={() => request(async () => {
                await paint({ kind: 'portrait', name, direction, base: historical ? undefined : current?.id });
                show(undefined); say('');
              })}>{current && !historical ? '按此版调整' : '生成全身定妆'}</Button>
          </> : <small>可在阅读设置选择绘影服务。</small>}
          {story.painting > 0 && <small role="status">后台绘影中 · {story.painting} 张</small>}
          {(error || story.imageError) && <p role="alert">{error || story.imageError}</p>}
        </div>
        <div className="story-stack story-file">
          <div className="story-row"><h2>{name}</h2>
            <Button size="sm" icon="edit" disabled={!editable} onClick={() => form(person)}>编辑档案</Button></div>
          {([['身份', person.identity], ['形象', person.appearance], ['性格与动机', person.nature],
            ['现状', person.condition], ['关系', person.bond], ['共同经历', person.evidence]] as const).map(([label, text]) =>
            text && <div key={label}><small>{label}</small><p>{text}</p></div>)}
          {facts.map(f => <div className="story-thread" key={f.subject + f.detail}><strong>{f.subject}</strong><p>{f.detail}</p></div>)}
        </div>
      </> : <p>还有许多人，等着在路上相遇。</p>}
    </div>
    <Disclosure title="主角与队伍"><div className="story-stack"><p>{story.page.protagonist}</p><p>{world.party}</p></div></Disclosure>
  </>;
}

function Facts({ world, editable, session }: Omit<RecordProps, 'term'>) {
  const [subject, identify] = useState('');
  const [value, change] = useState('');
  const [editing, setEditing] = useState(false);
  const [problem, report] = useState('');
  const confirm = useConfirm();
  async function save() {
    if (!subject.trim()) return;
    if (!await confirm({ title: '确认修正事实？', description: '后续文字与新图会遵守修正后的事实，旧正文仍保留。',
      confirmLabel: '确认修正' })) return;
    try { await session.edit({ kind: 'fact', subject, detail: value }); setEditing(false); report(''); }
    catch (cause) { report(errorText(cause)); }
  }
  return <Disclosure title="已发生的永久变化" description={world.facts.length + ' 条 · 手动修正会优先用于后文与绘影'}>
    <div className="story-stack">
      {world.facts.map((fact, i) => <div className="story-row" key={i}>
        <div><strong>{fact.subject}</strong><p>{fact.detail}</p></div>
        <Button size="sm" disabled={!editable} onClick={() => {
          identify(fact.subject); change(world.facts.filter(f => f.subject === fact.subject).map(f => f.detail).join('\n')); setEditing(true);
        }}>修正</Button>
      </div>)}
      {editing ? <>
        <Field label="人物、地点或事项"><Input maxLength={160} value={subject} onChange={e => identify(e.target.value)} /></Field>
        <Field label="当前事实" hint="替换同一事项的现状。留空可撤消该事项的记录。">
          <Textarea value={value} rows={4} maxLength={1800} onChange={e => change(e.target.value)} />
        </Field>
        <div className="story-row"><Button onClick={() => setEditing(false)}>取消</Button>
          <Button variant="primary" disabled={!subject.trim()} busy={session.saving} onClick={save}>保存修正</Button></div>
        {problem && <p role="alert">{problem}</p>}
      </> : <Button disabled={!editable} size="sm" icon="plus" onClick={() => { identify(''); change(''); setEditing(true); }}>补充事实</Button>}
    </div>
  </Disclosure>;
}

export function WorldBook({ term, session, editable, world }: RecordProps) {
  const { story, edit } = session;
  const [category, group] = useState('');
  const [filter, search] = useState('');
  const [title, select] = useState(term);
  const [editing, form] = useState<Article>();
  const nameOf = (a: Article) => a.category || '其他';
  const categories = [...new Set(world.lore.map(nameOf))];
  const list = world.lore.filter(a => (!category || nameOf(a) === category) && (a.title + a.text).includes(filter.trim()));
  const item = list.find(a => a.title === title) ?? list[0];
  const related = world.lore.filter(a => item && a.title !== item.title && (item.text.includes(a.title) || a.text.includes(item.title)));
  const log = story.changes.filter(c => c.label === item?.title && (editable || c.seq < story.turns.at(-1)!.sequence));
  if (editing) return <ArticleForm initial={editing} immutable={!!editing.title} cancel={() => form(undefined)}
    existing={world.lore.filter(a => a.title !== editing.title).map(a => a.title)} save={async value => {
      await edit({ kind: 'lore', article: value }); select(value.title); group(''); search(''); form(undefined);
    }} />;
  return <>
    <div className="story-row story-wrap">
      <h3>{world.place || '当前世界'}</h3><small>{world.clock}</small>
      <StoryVisuals story={story} disabled={!editable} world={world} list={story.visuals} sources={story.sources}
        initial={{ target: 'lore', subject: item?.title }} apply={edit => session.edit({ kind: 'visual', edit })} />
      <WorldReviewPanel id={story.id} world={world} disabled={!editable} prepare={async () => story.revision}
        accept={async (revision, changes) => {
          if (revision !== story.revision) throw new Error('资料已修改，请重新检查。');
          await edit({ kind: 'supplement', changes });
        }} />
      <Button size="sm" icon="plus" disabled={!editable} onClick={() => form({ ...emptyArticle(), category })}>添加设定</Button>
    </div>
    <div className="story-pair">
      <Field label="分类"><Select value={category} onChange={e => group(e.target.value)}>
        <option value="">全部分类</option>{categories.map(c => <option key={c} value={c}>{c}</option>)}
      </Select></Field>
      <Field label="搜索设定"><Input value={filter} placeholder="名称或内容" onChange={e => search(e.target.value)} /></Field>
    </div>
    <div className="story-columns story-articles">
      <nav className="story-index" aria-label="世界书条目">
        {list.map(row => <ControlButton key={row.title} className="story-index-item" aria-current={row.title === item?.title}
          onClick={() => select(row.title)}>
          <strong>{row.title}</strong><small>{nameOf(row)}{row.locked ? ' · 已保护' : ''}</small>
        </ControlButton>)}
      </nav>
      {item ? <article className="story-stack story-file">
        <div className="story-row"><h2>{item.title}</h2><Button size="sm" icon="edit" disabled={!editable}
          onClick={() => form(item)}>编辑设定</Button></div>
        <p>{item.text}</p>
        {!!related.length && <div className="story-row story-wrap"><small>关联条目</small>
          {related.map(a => <Button key={a.title} size="sm" onClick={() => { group(''); search(''); select(a.title); }}>{a.title}</Button>)}</div>}
        {!!log.length && <Disclosure title="修订记录"><div className="story-stack">
          {log.slice().reverse().map((v, i) => <div key={i}><small>第 {v.seq} 段　{v.previous ? '更新' : '初次记录'}</small>
            {v.previous && <p>{v.previous}</p>}<p>{v.next}</p></div>)}
        </div></Disclosure>}
      </article> : <p>没有匹配的条目。</p>}
    </div>
    {!!story.sources?.length && <Disclosure title="创作资料" description={story.sources.length + ' 份'}>
      <SourceList sources={story.sources} />
    </Disclosure>}
    <Disclosure title="世界动态与队伍"><div className="story-stack">
      <p>{world.background || '尚无新的消息。'}</p><p>{world.party}</p>
      {world.visual && <p>{world.visual}</p>}
    </div></Disclosure>
    <Facts world={world} session={session} editable={editable} />
  </>;
}
