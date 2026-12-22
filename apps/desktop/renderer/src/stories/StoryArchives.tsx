import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, ControlButton, Disclosure, Field, Input, ReadingArea, Select, Textarea, useConfirm } from '../ui';
import { errorText } from '../lib/error-text';
import { fallbackArt, localArt } from './art';
import { artPath, stories, type ChapterDraft, type StoryTurn, type StoryWorld, type TurnHeader } from './story-api';
import { Elapsed } from './StorySettings';
import type { Reading } from './useReading';
import { Passage } from './ReaderPanel';

export interface ArchivesProps {
  session: Reading;
  editable: boolean;
  world: StoryWorld;
  read: (volume: number, turn?: string) => void;
}

export function Records({ session, end, number, target, lookup }: {
  session: Reading; end: number; number: number; target?: string; lookup: (name: string) => void;
}) {
  const { story, book } = session;
  const [rows, fill] = useState<StoryTurn[]>();
  const [problem, report] = useState('');
  const area = useRef<HTMLDivElement>(null);
  const active = story.volumes.length === number;
  useEffect(() => {
    if (active) return;
    let live = true;
    void stories.history(story.id, number).then(data => { if (live) fill(data); })
      .catch(error => { if (live) report(errorText(error)); });
    return () => { live = false; };
  }, [active, number, story.id]);
  useLayoutEffect(() => {
    if (!target || !area.current) return;
    const node = active ? area.current.querySelectorAll('p')[book.frames.findIndex(f => f.turnId === target)] :
      area.current.querySelector('[data-turn="' + target + '"]');
    node?.scrollIntoView({ block: 'center' });
  }, [rows, target, active]);
  return <div ref={area}>
    {active ? <Passage book={book} end={end} onPerson={lookup} /> : rows ?
      <ReadingArea className="story-passage">
        <small>{book.title}　／　第 {number} 卷</small><h2>{story.volumes[number - 1]?.title}</h2>
        {rows.map(row => <div key={row.id} data-turn={row.id}>{row.frames.map((frame, i) =>
          <p key={i}>{frame.speaker && <b>{frame.speaker}　</b>}{frame.text}</p>)}</div>)}
      </ReadingArea> : <p role="status">{problem || '正在打开原文…'}</p>}
  </div>;
}

export function Threads({ session, editable, world, read }: ArchivesProps) {
  const { story, edit } = session;
  const [entries, list] = useState<TurnHeader[]>([]);
  const [focus, change] = useState(world.direction || world.focus);
  const [person, select] = useState('');
  const [problem, report] = useState('');
  useEffect(() => {
    let live = true;
    void stories.thread(story.id).then(rows => { if (live) list(rows); })
      .catch(error => { if (live) report(errorText(error)); });
    return () => { live = false; };
  }, [story.id, story.revision]);
  const shown = entries.filter(t => (editable || t.id !== story.turns.at(-1)?.id) && (!person || t.people.includes(person)));
  return <>
    <div className="story-thread">
      <small>当前方向</small><h3>{world.direction || world.focus || '自由探索'}</h3>
      {world.direction && world.direction !== world.focus && world.focus && <p>眼下 · {world.focus}</p>}
      <p>{world.place}　{world.clock}</p>
    </div>
    <Disclosure title="调整方向" description="下一次继续时沿新方向发展，过去的经历会保留。">
      <div className="story-stack">
        <Field label="新的方向"><Textarea rows={2} value={focus} maxLength={3000} onChange={e => change(e.target.value)} /></Field>
        <Button variant="primary" disabled={!editable || !focus.trim() || focus.trim() === (world.direction || world.focus)} busy={session.saving}
          onClick={() => edit({ kind: 'focus', focus }).catch(error => report(errorText(error)))}>保存方向</Button>
      </div>
    </Disclosure>
    <Field label="查看关联经历"><Select value={person} onChange={e => select(e.target.value)}>
      <option value="">全部经历</option>
      {world.people.map(p => <option key={p.name} value={p.name}>{p.name}</option>)}
    </Select></Field>
    {problem && <p role="alert">{problem}</p>}
    <div className="story-timeline">{shown.map((h, i) => {
      const prev = shown[i - 1];
      const moved = h.focus && prev?.focus !== h.focus;
      return <article key={h.id} data-pivot={!!moved}>
        <small>第 {h.volume} 卷　{h.place}　{h.clock}</small>
        {moved && <h3>{h.focus}</h3>}
        <p>{h.summary}</p>
        <div className="story-row story-wrap"><small>{h.people.join(' · ')}</small>
          <Button size="sm" variant="ghost" onClick={() => read(h.volume, h.id)}>定位原文</Button>
        </div>
      </article>;
    })}</div>
  </>;
}

export function Volumes({ session, editable, world, read }: ArchivesProps) {
  const { story, edit } = session;
  const [number, select] = useState(story.volumes.length);
  const [draft, write] = useState<ChapterDraft>();
  const [problem, report] = useState('');
  const [preparing, wait] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const preparingDraft = !!draft;
  useLayoutEffect(() => {
    if (preparingDraft) heading.current?.closest('[role="dialog"]')?.scrollTo({ top: 0 });
  }, [preparingDraft]);
  const confirm = useConfirm();
  const volume = story.volumes[number - 1]!;
  const active = number === story.volumes.length;
  const hasText = !active || story.turns.at(-1)?.volume === number;
  useEffect(() => () => controller.current?.abort(), []);
  async function prepare() {
    const op = controller.current = new AbortController();
    report(''); wait(true);
    try { write(await stories.chronicle(story.id, story.revision, op.signal)); }
    catch (error) { report(errorText(error)); }
    finally { wait(false); controller.current = null; }
  }
  async function seal(kind: 'finish' | 'volume' | 'resume') {
    if (kind === 'finish' && !await confirm({ title: '完结本部故事？', description: '保留结局、编年史和所有原文，之后仍可另开续篇。', confirmLabel: '确认完结' })) return;
    try {
      if (kind === 'resume') await edit({ kind });
      else if (draft) await edit(kind === 'volume' ? { kind, ...draft } : { kind, chronicle: draft.chronicle });
      write(undefined);
      if (kind !== 'finish') select(story.volumes.length + 1);
    } catch (error) { report(errorText(error)); }
  }
  if (draft) return <>
    <h2 ref={heading}>第 {number} 卷 · 编年史草稿</h2>
    <Field label="本卷编年史" hint="确认后存入正史。可直接改稿，取消会保留当前连载。">
      <Textarea rows={5} maxLength={16000} value={draft.chronicle} onChange={e => write({ ...draft, chronicle: e.target.value })} />
    </Field>
    <Field label="下卷标题"><Input maxLength={160} value={draft.title} onChange={e => write({ ...draft, title: e.target.value })} /></Field>
    <Field label="下卷方向"><Textarea rows={2} maxLength={3000} value={draft.outline} onChange={e => write({ ...draft, outline: e.target.value })} /></Field>
    {problem && <p role="alert">{problem}</p>}
    <div className="story-row story-wrap">
      <Button onClick={() => write(undefined)}>继续本卷</Button>
      <Button disabled={!draft.chronicle.trim() || session.saving} onClick={() => seal('finish')}>全书完结</Button>
      <Button variant="primary" busy={session.saving} disabled={!draft.chronicle.trim() || !draft.title.trim()}
        onClick={() => seal('volume')}>确认并开新卷</Button>
    </div>
  </>;
  return <>
    <div className="story-columns story-articles">
      <nav className="story-index" aria-label="全部卷册">{story.volumes.map(v => <ControlButton key={v.number} className="story-index-item"
        aria-current={v.number === number} onClick={() => select(v.number)} disabled={preparing}>
        <img alt="" loading="lazy" src={v.cover ? artPath(story.id, v.cover) : localArt(v.motif ?? story.page.motif, story.id, v.number)}
          onError={e => fallbackArt(e.currentTarget, localArt(v.motif ?? story.page.motif, story.id, v.number))} />
        <small>第 {v.number} 卷</small><strong>{v.title}</strong>
      </ControlButton>)}</nav>
      <div className="story-file story-stack">
        <small>共 {story.volumes.length} 卷　／　{volume.chronicle ? '卷末编年史' : '连载中'}</small>
        <h2>{volume.title}</h2>
        <p>{volume.chronicle || (hasText ? world.summary || story.page.premise : '新卷已开启，回到正文即可继续。')}</p>
        {!volume.chronicle && <>
          <Disclosure title="本卷方向"><p>{volume.outline || world.focus}</p></Disclosure>
          <Disclosure title="队伍与人物"><div className="story-stack">
            <p>{world.party}</p>{world.people.map(p => <p key={p.name}><strong>{p.name}　</strong>{p.bond}　{p.evidence}</p>)}
          </div></Disclosure>
        </>}
        {hasText && <Button size="sm" onClick={() => read(number)}>回看原文</Button>}
        {active && hasText && (story.finished ?
          <Button busy={session.saving} onClick={() => seal('resume')}>开启续篇</Button>
          : preparing ? <div className="story-row"><Elapsed label="整理编年史" /><Button onClick={() => controller.current?.abort()}>停止</Button></div>
          : <div className="story-row story-wrap">
            <Button disabled={!editable} onClick={() => write({ title: '', outline: '', chronicle: world.summary })}>手写编年史</Button>
            <Button disabled={!editable} icon="notebook" variant="primary" onClick={prepare}>起草编年史</Button>
          </div>)}
        {problem && <p role="alert">{problem}</p>}
      </div>
    </div>
  </>;
}
