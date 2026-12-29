import { useEffect, useState } from 'react';
import { Button, ControlButton, Disclosure, Field, Icon, Input, SearchInput, Select, Textarea, useConfirm } from '../ui';
import { errorText } from '../lib/error-text';
import { hasCharacterProtection } from '../../../../backend/src/domain/story';
import { ArticleForm, emptyArticle, emptyPerson, PersonForm } from './Dossier';
import { artPath, type Article, type Character, type StoryWorld } from './story-api';
import { usePendingEdit } from './StoryEdits';
import { useArchiveValue } from './readingMemory';
import { StoryImage } from './StoryImage';
import { InlineVisuals } from './StoryVisuals';
import { currentVisual } from './playback';
import { ArticleSource, SourceList } from './StorySources';
import { WorldReviewPanel } from './WorldReviewPanel';
import type { Reading } from './useReading';

interface RecordProps {
  term: string;
  session: Reading;
  world: StoryWorld;
  editable: boolean;
}

export function People({ term, session, world, editable, quick, details, onOpenSettings }: RecordProps & {
  quick: boolean; details: (name: string) => void; onOpenSettings?: () => void;
}) {
  const { story, edit, paint } = session;
  const confirm = useConfirm();
  const [selected, choose] = useArchiveValue('person', term);
  const [editing, form] = useState<Character>();
  const [portrait, show] = useState<string>();
  const [direction, say] = useState('');
  const [portraitFormOpen, setPortraitFormOpen] = useState(false);
  const [error, report] = useState('');
  const [busy, wait] = useState(false);
  const [query, filter] = useArchiveValue('peopleQuery', '');
  useEffect(() => {
    if (!term) return;
    choose(term);
    filter('');
    show(undefined);
    say('');
    setPortraitFormOpen(false);
    report('');
    form(undefined);
  }, [term]);
  const roster = world.people.filter(p => [p.name, p.identity, p.bond].join(' ').toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const person = roster.find(p => p.name === selected) ?? roster[0];
  const name = person?.name;
  const list = story.artwork.filter(a => a.kind === 'portrait' && a.name === name && !story.retired?.includes(a.id));
  const usable = list.filter(item => (item.sequence ?? 0) >= story.validFrom);
  const official = usable.find(item => item.selected);
  const current = list.find(item => item.id === portrait) ?? official ?? usable.at(-1);
  const illustration = currentVisual(story, 'person', name);
  const historical = current && !usable.includes(current);
  const facts = world.facts.filter(f => f.subject.includes(name) || f.detail.includes(name));
  async function request(work: () => Promise<void>) {
    try { wait(true); report(''); await work(); }
    catch (error) { report(errorText(error)); }
    finally { wait(false); }
  }
  function switchPerson(nextName: string) {
    choose(nextName);
    show(undefined);
    say('');
    setPortraitFormOpen(false);
    report('');
  }
  if (editing) return <PersonForm initial={editing} immutable={!!editing.name} cancel={() => form(undefined)}
    existing={world.people.filter(p => p.name !== editing.name).map(p => p.name)} save={async value => {
      await edit({ kind: 'person', person: value }); choose(value.name); filter(''); form(undefined);
    }} />;
  if (quick) return <div className="story-stack">
    <div className="story-row">
      <Button size="sm" variant="ghost" icon="arrow-left" onClick={() => details(person?.name ?? '')}>查看全部人物</Button>
      {person && <Button size="sm" icon="edit" disabled={!editable} onClick={() => form(person)}>编辑档案</Button>}
    </div>
    {term && term !== person?.name ? <p>{term} 的档案将在读完本轮后更新。</p> : person ? <>
      <div className="story-person story-person-card">
        {official ? <img className="story-miniature" src={artPath(story.id, official.id)} alt={name} />
          : illustration ? <img className="story-miniature" src={artPath(story.id, illustration.id)} alt={name} />
          : <Icon name="user" size={64} />}
        <div className="story-stack">
          <h2>{name}</h2>
          {person.identity && <p>{person.identity}</p>}
          {(person.condition || person.bond) && <small>{person.condition || person.bond}</small>}
        </div>
      </div>
      <div className="story-stack story-file">
        {([['形象', person.appearance], ['性格与动机', person.nature],
          ['现状', person.condition], ['关系', person.bond], ['共同经历', person.evidence]] as const).map(([label, text]) =>
          text && <div key={label}><small>{label}</small><p>{text}</p></div>)}
        {facts.map(f => <div className="story-thread" key={f.subject + f.detail}><strong>{f.subject}</strong><p>{f.detail}</p></div>)}
        <InlineVisuals target="person" subject={name} list={story.visuals} sources={story.sources} story={story}
          disabled={!editable} title="人物参考图" apply={edit => session.edit({ kind: 'visual', edit })} />
      </div>
    </> : <p>还没有登场人物。</p>}
  </div>;
  return <>
    <div className="story-row story-record-toolbar">
      <small>{world.people.length} 位已知人物　·　{world.people.filter(p => p.present).length} 位在场</small>
      <Button size="sm" icon="plus" disabled={!editable} onClick={() => form(emptyPerson())}>添加人物</Button>
    </div>
    <div className="story-columns story-people-columns">
      <div className="story-catalog">
        <SearchInput label="检索人物" placeholder="姓名、身份或关系" value={query} clear={{ label: '清除人物检索', onClear: () => filter('') }}
          onChange={e => { filter(e.target.value); show(undefined); say(''); setPortraitFormOpen(false); report(''); }} />
        <nav className="story-index" aria-label="人物名单">
          {roster.map(row => <ControlButton key={row.name} className="story-index-item" aria-current={row.name === name}
            onClick={() => switchPerson(row.name)}>
            <strong>{row.name}</strong><small>{row.present ? '在场' : '离场'}{hasCharacterProtection(row) ? ' · 已保护' : ''}</small>
          </ControlButton>)}
        </nav>
      </div>
      {person ? <>
        <div className="story-portrait story-stack">
          {current ? <StoryImage src={artPath(story.id, current.id)} alt={name + '定妆'} /> :
            illustration ? <>
              <StoryImage src={artPath(story.id, illustration.id)} alt={name + '当前参考'} />
              <small>视觉资料 · {illustration.version || '当前参考'}</small>
            </> : <div className="story-silhouette"><Icon name="user" size={82} /><small>尚未定妆</small></div>}
          {(list.length > 1 || list.length > usable.length) && <div className="story-film">
            {list.map((item, i) => <ControlButton key={item.id} className="story-tile" aria-pressed={current?.id === item.id} onClick={() => show(item.id)}>
              <img loading="lazy" src={artPath(story.id, item.id)} alt="" />{!usable.includes(item) ? '旧版 ' + (i + 1) : item.selected ? '使用中' : '版本 ' + (i + 1)}
            </ControlButton>)}
          </div>}
          {historical && <small>这版定妆早于现状变化，仅供回看。</small>}
          <div className="story-row story-wrap">
            {current && !historical && !current.selected && <Button size="sm" disabled={!editable} busy={busy}
              onClick={() => request(() => edit({ kind: 'portrait', asset: current.id }))}>选为定妆</Button>}
            {story.options.painter ? <Button size="sm" icon="image" aria-expanded={portraitFormOpen} disabled={!editable || story.painting > 0}
              onClick={() => setPortraitFormOpen(!portraitFormOpen)}>
              {portraitFormOpen ? '收起定妆' : current && !historical ? '调整定妆' : '定妆'}
            </Button> : onOpenSettings ? <Button size="sm" variant="ghost" icon="settings" onClick={onOpenSettings}>去设置绘影</Button>
              : <small>可在「设置」中选择绘影服务。</small>}
            {current && !historical && <Button size="sm" icon="trash" variant="ghost" className="story-danger-button"
              disabled={!editable || story.painting > 0 || busy}
              onClick={async () => {
                if (!await confirm({
                  title: '删除这版定妆？',
                  description: '删除后将不再显示这版定妆图，不会影响人物档案。',
                  tone: 'danger',
                  confirmLabel: '删除定妆',
                })) return;
                await request(async () => {
                  await edit({ kind: 'delete-artwork', asset: current.id });
                  show(undefined);
                });
              }}>删除定妆</Button>}
          </div>
          {list.length === 1 && official && <small>正在使用此定妆</small>}
          {story.options.painter && portraitFormOpen && <div className="story-portrait-form story-stack">
            <Field label="定妆要求"><Textarea rows={2} placeholder="可留空，或描述想调整的地方" maxLength={800}
              value={direction} onChange={e => say(e.target.value)} /></Field>
            <div className="story-row story-wrap">
              <Button size="sm" onClick={() => setPortraitFormOpen(false)}>取消</Button>
              <Button size="sm" variant="primary" icon="image" disabled={!editable || story.painting > 0} busy={busy}
                onClick={() => request(async () => {
                  await paint({ kind: 'portrait', name, direction, base: historical ? undefined : current?.id });
                  show(undefined); say(''); setPortraitFormOpen(false);
                })}>{current && !historical ? '按此版调整' : '生成全身定妆'}</Button>
            </div>
          </div>}
          {story.painting > 0 && <small role="status">后台绘影中 · {story.painting} 张</small>}
          {(error || story.imageError) && <p role="alert">{error || story.imageError}</p>}
        </div>
        <div className="story-stack story-file" key={name}>
          <div className="story-row"><h2>{name}</h2>
            <Button size="sm" icon="edit" disabled={!editable} onClick={() => form(person)}>编辑档案</Button></div>
          {([['身份', person.identity], ['形象', person.appearance], ['性格与动机', person.nature],
            ['现状', person.condition], ['关系', person.bond], ['共同经历', person.evidence]] as const).map(([label, text]) =>
            text && <div key={label}><small>{label}</small><p>{text}</p></div>)}
          {facts.map(f => <div className="story-thread" key={f.subject + f.detail}><strong>{f.subject}</strong><p>{f.detail}</p></div>)}
          <InlineVisuals target="person" subject={name} list={story.visuals} sources={story.sources} story={story}
            disabled={!editable} title="人物参考图" apply={edit => session.edit({ kind: 'visual', edit })} />
        </div>
      </> : <p>{query ? '没有匹配的人物。' : '还有许多人，等着在路上相遇。'}</p>}
    </div>
    <Disclosure title="主角与队伍"><div className="story-stack story-file">
      <p>{story.page.protagonist}</p><p>{world.party}</p>
      <InlineVisuals target="hero" subject="主角" list={story.visuals} sources={story.sources} story={story}
        disabled={!editable} title="主角参考图" apply={edit => session.edit({ kind: 'visual', edit })} />
    </div></Disclosure>
  </>;
}

function Facts({ world, editable, session }: Omit<RecordProps, 'term'>) {
  const [subject, identify] = useState('');
  const [value, change] = useState('');
  const [editing, setEditing] = useState<{ subject: string; value: string }>();
  function begin(name: string, text: string) {
    identify(name);
    change(text);
    setEditing({ subject: name, value: text });
    report('');
  }
  const dirty = editing && (subject !== editing.subject || value !== editing.value);
  usePendingEdit(dirty ? { label: '事实修正', valid: !!subject.trim(), busy: session.saving, save } : null);
  const [problem, report] = useState('');
  const confirm = useConfirm();
  async function save() {
    if (!subject.trim()) return false;
    if (!await confirm({ title: '确认修正事实？', description: '后续文字与新图会遵守修正后的事实，旧正文仍保留。',
      confirmLabel: '确认修正' })) return false;
    try { await session.edit({ kind: 'fact', subject, detail: value }); setEditing(undefined); report(''); return true; }
    catch (cause) { report(errorText(cause)); return false; }
  }
  return <section className="story-settings-group story-stack" aria-label="已发生的永久变化">
    <div className="story-row">
      <h3>已发生的永久变化</h3>
      <small>{world.facts.length} 条 · 手动修正优先用于后文与绘影</small>
    </div>
    {world.facts.map((fact, i) => <div className="story-row" key={i}>
      <div><strong>{fact.subject}</strong><p>{fact.detail}</p></div>
      <Button size="sm" disabled={!editable || !!editing} onClick={() => {
        begin(fact.subject, world.facts.filter(f => f.subject === fact.subject).map(f => f.detail).join('\n'));
      }}>修正</Button>
    </div>)}
    {world.facts.length === 0 && !editing && <small>尚未记录永久变化。</small>}
    {editing ? <>
      <Field label="人物、地点或事项"><Input maxLength={160} value={subject} onChange={e => identify(e.target.value)} /></Field>
      <Field label="当前事实" hint="替换同一事项的现状。留空可撤消该事项的记录。">
        <Textarea value={value} rows={4} maxLength={1800} onChange={e => change(e.target.value)} />
      </Field>
      <div className="story-row"><Button onClick={() => setEditing(undefined)}>取消</Button>
        <Button variant="primary" disabled={!subject.trim()} busy={session.saving} onClick={save}>保存修正</Button></div>
      {problem && <p role="alert">{problem}</p>}
    </> : <div><Button disabled={!editable} size="sm" icon="plus" onClick={() => begin('', '')}>补充事实</Button></div>}
  </section>;
}

export function WorldBook({ term, session, editable, world, check }: RecordProps & { check: () => boolean | Promise<boolean> }) {
  const { story, edit } = session;
  const [view, setView] = useArchiveValue('view', 'entries');
  const [category, group] = useArchiveValue('category', '');
  const [filter, search] = useArchiveValue('loreQuery', '');
  const [title, select] = useArchiveValue('article', term);
  const [editing, form] = useState<Article>();
  useEffect(() => {
    if (!term) return;
    setView('entries');
    group('');
    search('');
    select(term);
    form(undefined);
  }, [term]);
  const nameOf = (a: Article) => a.category || '其他';
  const categories = [...new Set(world.lore.map(nameOf))];
  const matches = world.lore.filter(a => [a.title, nameOf(a), a.text, ...(a.keywords ?? [])]
    .join(' ').toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()));
  const list = matches.filter(a => !category || nameOf(a) === category);
  const count = (c: string) => c ? matches.filter(a => nameOf(a) === c).length : matches.length;
  const item = list.find(a => a.title === title) ?? list[0];
  const related = world.lore.filter(a => item && a.title !== item.title && (item.text.includes(a.title) || a.text.includes(item.title)));
  const log = story.changes.filter(c => c.label === item?.title && (editable || c.seq < story.turns.at(-1)!.sequence));
  if (editing) return <ArticleForm sources={story.sources} initial={editing} immutable={!!editing.title} cancel={() => form(undefined)}
    existing={world.lore.filter(a => a.title !== editing.title).map(a => a.title)} save={async value => {
      await edit({ kind: 'lore', article: value }); select(value.title); group(''); search(''); form(undefined);
    }} />;
  return <>
    <div className="story-subtabs" role="group" aria-label="世界书视图">
      <ControlButton className="story-subtab" aria-pressed={view === 'entries'} onClick={async () => { if (await check()) setView('entries'); }}>
        设定条目（{world.lore.length}）
      </ControlButton>
      <ControlButton className="story-subtab" aria-pressed={view === 'state'} onClick={() => setView('state')}>
        状态与事实{world.facts.length ? `（${world.facts.length}）` : ''}
      </ControlButton>
    </div>
    {view === 'state' ? <div className="story-stack">
      <section className="story-settings-group story-stack" aria-label="世界动态与队伍">
        <h3>世界动态与队伍</h3>
        <p>{world.background || '尚无新的消息。'}</p>
        {world.party && <p>{world.party}</p>}
        {world.visual && <p>{world.visual}</p>}
      </section>
      <Facts world={world} session={session} editable={editable} />
      {!!story.sources?.length && <section className="story-stack" aria-label="创作资料">
        <div className="story-row"><h3>创作资料</h3><small>{story.sources.length} 份</small></div>
        <SourceList sources={story.sources} />
      </section>}
    </div> : <>
      <div className="story-row story-record-toolbar">
        <div><h3>{world.place || '当前世界'}</h3><small>{world.clock}　·　{world.lore.length} 条设定</small></div>
        <WorldReviewPanel id={story.id} world={world} disabled={!editable} prepare={async () => story.revision}
          accept={async (revision, changes) => {
            if (revision !== story.revision) throw new Error('资料已修改，请重新检查。');
            await edit({ kind: 'supplement', changes });
          }} />
        <Button size="sm" icon="plus" disabled={!editable} onClick={() => form({ ...emptyArticle(), category })}>添加设定</Button>
      </div>
      <div className="story-filter">
        <div className="story-category-picker">
          <Field label="分类"><Select value={category} onChange={e => group(e.target.value)}>
            <option value="">全部分类 · {matches.length}</option>{categories.map(c => <option key={c} value={c}>{c} · {count(c)}</option>)}
          </Select></Field>
        </div>
        <SearchInput label="搜索设定" value={filter} placeholder="搜索名称、正文或关键词" onChange={e => search(e.target.value)}
          clear={{ label: '清除设定检索', onClear: () => search('') }} />
      </div>
      <div className="story-columns story-world-columns">
        <nav className="story-index story-categories" aria-label="世界书分类">
          {['', ...categories].map(c => <ControlButton key={c} className="story-index-item" aria-current={c === category}
            onClick={() => group(c)}><strong>{c || '全部分类'}</strong><small>{count(c)}</small></ControlButton>)}
        </nav>
        <nav className="story-index" aria-label="世界书条目">
          {list.map(row => <ControlButton key={row.title} className="story-index-item" aria-current={row.title === item?.title}
            onClick={() => select(row.title)}>
            <strong>{row.title}</strong><small>{nameOf(row)}{row.locked ? ' · 已保护' : ''}</small>
          </ControlButton>)}
        </nav>
        {item ? <article className="story-stack story-file" key={item.title}>
          <div className="story-row"><h2>{item.title}</h2><Button size="sm" icon="edit" disabled={!editable}
            onClick={() => form(item)}>编辑设定</Button></div>
          <p>{item.text}</p>
          <ArticleSource entry={item} sources={story.sources} />
          <InlineVisuals target="lore" subject={item.title} list={story.visuals} sources={story.sources} story={story}
            disabled={!editable} title="条目参考图" apply={edit => session.edit({ kind: 'visual', edit })} />
          {!!related.length && <div className="story-row story-wrap story-related"><small>关联条目</small>
            {related.map(a => <Button key={a.title} size="sm" onClick={() => { group(''); search(''); select(a.title); }}>{a.title}</Button>)}</div>}
          {!!log.length && <Disclosure title="修订记录"><div className="story-stack">
            {log.slice().reverse().map((v, i) => <div key={i}><small>第 {v.seq} 段　{v.previous ? '更新' : '初次记录'}</small>
              {v.previous && <p>{v.previous}</p>}<p>{v.next}</p></div>)}
          </div></Disclosure>}
        </article> : <div className="story-stack"><p>没有匹配的条目。</p>
          {(category || filter) && <Button size="sm" onClick={() => { group(''); search(''); }}>查看全部设定</Button>}
        </div>}
      </div>
    </>}
  </>;
}
