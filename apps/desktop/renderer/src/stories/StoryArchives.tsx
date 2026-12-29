import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, ControlButton, Disclosure, Field, Input, Select, Textarea, useConfirm } from '../ui';
import { errorText } from '../lib/error-text';
import { fallbackArt, localArt } from './art';
import { artPath, stories, type ChapterDraft, type StoryWorld, type TurnHeader } from './story-api';
import { useArchive, useArchiveValue } from './readingMemory';
import { usePendingEdit } from './StoryEdits';
import { Elapsed } from './StorySettings';
import type { Reading } from './useReading';
import type { PassageTarget } from './StoryPassage';

export interface ArchivesProps {
  session: Reading;
  editable: boolean;
  world: StoryWorld;
  read: (volume: number, turn?: PassageTarget) => void;
}

export function Threads({ session, editable, world, read }: ArchivesProps) {
  const { story, edit } = session;
  const [focus, change] = useState(world.direction || world.focus);
  const [person, select] = useArchiveValue('related', '');
  const [problem, report] = useState('');
  const dirty = focus.trim() !== (world.direction || world.focus).trim();
  const valid = editable && !!focus.trim() && dirty;
  async function save() {
    try { await edit({ kind: 'focus', focus }); report(''); return true; }
    catch (error) { report(errorText(error)); return false; }
  }
  usePendingEdit(dirty ? { label: '剧情方向', valid, busy: session.saving, save } : null);
  const before = editable ? undefined : (story.turns.find(turn => turn.id === session.progress.turnId) ?? story.turns.at(-1))?.sequence;
  return <>
    <div className="story-thread">
      <small>当前方向</small><h3>{world.direction || world.focus || '自由探索'}</h3>
      {world.direction && world.direction !== world.focus && world.focus && <p>眼下 · {world.focus}</p>}
      <p>{world.place}　{world.clock}</p>
    </div>
    <Disclosure title="调整方向" description="下一次继续时沿新方向发展，过去的经历会保留。">
      <div className="story-stack">
        <Field label="新的方向"><Textarea rows={2} value={focus} maxLength={3000} onChange={e => change(e.target.value)} /></Field>
        <Button variant="primary" disabled={!valid} busy={session.saving} onClick={save}>保存方向</Button>
      </div>
    </Disclosure>
    <Field label="查看关联经历"><Select value={person} onChange={e => select(e.target.value)}>
      <option value="">全部经历</option>
      {world.people.map(p => <option key={p.name} value={p.name}>{p.name}</option>)}
    </Select></Field>
    {problem && <p role="alert">{problem}</p>}
    <ThreadList key={[story.revision, person, before].join('/')} session={session} person={person} before={before} read={read} />
  </>;
}

function ThreadList({ session, person, before, read }: Pick<ArchivesProps, 'session' | 'read'> & { person: string; before?: number }) {
  const { id, revision } = session.story;
  const memory = useArchive();
  const key = JSON.stringify([person, before]);
  const cached = memory.thread?.key === key ? memory.thread : undefined;
  const [shown, list] = useState<TurnHeader[]>(cached?.rows ?? []);
  const [cursor, setCursor] = useState<number | null | undefined>(cached ? cached.cursor : before);
  const [problem, report] = useState('');
  const [busy, wait] = useState(false);
  const request = useRef<AbortController | null>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const saved = useRef<{ line: HTMLElement; top: number } | null>(null);

  async function load() {
    if (request.current || cursor === null) return;
    const controller = new AbortController();
    request.current = controller;
    wait(true);
    report('');
    try {
      const page = await stories.thread(id, { revision, before: cursor, person: person || undefined }, controller.signal);
      if (controller.signal.aborted) return;
      const line = timeline.current?.querySelector('article');
      if (line) saved.current = { line, top: line.getBoundingClientRect().top };
      const rows = [...page.items, ...shown];
      memory.thread = { key, rows, cursor: page.nextBefore };
      list(rows);
      setCursor(page.nextBefore);
    } catch (error) {
      if (!controller.signal.aborted) report(errorText(error));
    } finally {
      if (request.current === controller) { request.current = null; wait(false); }
    }
  }
  useEffect(() => {
    if (!cached) void load();
    return () => { request.current?.abort(); request.current = null; };
  }, []);
  useLayoutEffect(() => {
    const host = timeline.current?.closest<HTMLElement>('.story-drawer-body');
    const old = saved.current;
    if (host && old?.line.isConnected) host.scrollTop += old.line.getBoundingClientRect().top - old.top;
    saved.current = null;
  }, [shown]);

  return <>
    {problem && <p role="alert">{problem}</p>}
    {cursor !== null && <div className="story-page-control">
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void load()}>
        {busy ? '正在读取…' : problem ? '重试读取' : '加载更早的经历'}
      </Button>
    </div>}
    {cursor === null && !shown.length && <small>还没有相关经历。</small>}
    <div ref={timeline} className="story-timeline">{shown.map((h, i) => {
      const prev = shown[i - 1];
      const moved = h.focus && prev?.focus !== h.focus;
      return <article key={h.id} data-pivot={!!moved}>
        <small>第 {h.volume} 卷　{h.place}　{h.clock}</small>
        {moved && <h3>{h.focus}</h3>}
        <p>{h.summary}</p>
        <div className="story-row story-wrap"><small>{h.people.join(' · ')}</small>
          <Button size="sm" variant="ghost" onClick={() => read(h.volume, { id: h.id, sequence: h.sequence })}>定位原文</Button>
        </div>
      </article>;
    })}</div>
  </>;
}

export function Volumes({ session, editable, world, read, chronicle }: ArchivesProps & {
  chronicle: React.RefObject<ChapterDraft | undefined>;
}) {
  const { story, edit } = session;
  const [number, select] = useArchiveValue('volume', story.volumes.length);
  const [draft, write] = useState<ChapterDraft | undefined>(() => editable ? chronicle.current : undefined);
  const [original, baseline] = useState(draft);
  const dirty = draft && JSON.stringify(original) !== JSON.stringify(draft);
  usePendingEdit(dirty ? {
    label: '编年史', temporary: true, busy: session.saving,
    save: () => { chronicle.current = draft; return true; },
  } : null);
  function handwrite() {
    const value = { title: '', outline: '', chronicle: world.summary };
    baseline(value);
    write(value);
  }
  const [problem, report] = useState('');
  const [preparing, wait] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const preparingDraft = !!draft;
  useLayoutEffect(() => {
    if (preparingDraft) heading.current?.closest('.story-drawer-body')?.scrollTo({ top: 0 });
  }, [preparingDraft]);
  const confirm = useConfirm();
  const volume = story.volumes[number - 1]!;
  const active = number === story.volumes.length;
  const hasText = !active || story.turns.at(-1)?.volume === number;
  useEffect(() => () => controller.current?.abort(), []);
  async function prepare() {
    const op = controller.current = new AbortController();
    report(''); wait(true);
    try { baseline(undefined); write(await stories.chronicle(story.id, story.revision, op.signal)); }
    catch (error) { report(errorText(error)); }
    finally { wait(false); controller.current = null; }
  }
  async function seal(kind: 'finish' | 'volume' | 'resume') {
    if (kind === 'finish' && !await confirm({ title: '完结本部故事？', description: '保留结局、编年史和所有原文，之后仍可另开续篇。', confirmLabel: '确认完结' })) return;
    try {
      if (kind === 'resume') await edit({ kind });
      else if (draft) await edit(kind === 'volume' ? { kind, ...draft } : { kind, chronicle: draft.chronicle });
      chronicle.current = undefined;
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
      <Button disabled={session.saving} onClick={async () => {
        if ((dirty || chronicle.current) && !await confirm({ title: '放弃编年史草稿？', description: '清除暂存内容，保留当前连载。', confirmLabel: '放弃草稿' })) return;
        chronicle.current = undefined;
        write(undefined);
      }}>继续本卷</Button>
      <Button disabled={!draft.chronicle.trim() || session.saving} onClick={() => seal('finish')}>全书完结</Button>
      <Button variant="primary" busy={session.saving} disabled={!draft.chronicle.trim() || !draft.title.trim()}
        onClick={() => seal('volume')}>确认并开新卷</Button>
    </div>
  </>;
  return <>
    <div className="story-columns story-articles">
      <nav className="story-index" aria-label="全部卷册">{story.volumes.map(v => <ControlButton key={v.number} className="story-index-item"
        aria-current={v.number === number} onClick={() => select(v.number)} disabled={preparing}>
        <img alt="" loading="lazy" src={v.cover ? artPath(story.id, v.cover) : localArt(v.motif ?? story.page.motif)}
          onError={e => fallbackArt(e.currentTarget, localArt(v.motif ?? story.page.motif))} />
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
            <Button disabled={!editable} onClick={handwrite}>手写编年史</Button>
            <Button disabled={!editable} icon="notebook" variant="primary" onClick={prepare}>起草编年史</Button>
          </div>)}
        {problem && <p role="alert">{problem}</p>}
      </div>
    </div>
  </>;
}
