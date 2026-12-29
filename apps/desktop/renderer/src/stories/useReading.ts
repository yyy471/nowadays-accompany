import { useEffect, useMemo, useRef, useState } from 'react';
import { errorText } from '../lib/error-text';
import { stories, type Bookmark, type PaintInput, type StoryDetail, type StoryEdit, type TurnInput } from './story-api';
import { afterChange, durableMark, followReply, mark, playback, readingCopy, type Anchor, type Pending } from './playback';
import type { Book } from './story';

interface Session {
  story: StoryDetail;
  progress: Bookmark;
  pending?: Pending;
  notice: string;
  saving: boolean;
}
interface Flight {
  input: TurnInput;
  controller: AbortController;
  started: boolean;
  stopping: boolean;
  done?: Promise<void>;
}

export function useReading(initial: StoryDetail, leave: () => void) {
  const id = initial.id;
  const [view, render] = useState<Session>({ story: initial, progress: initial.progress,
    notice: initial.interrupted ? '上次书写中断，已恢复到最后保存的正文。' : '', saving: false });
  const live = useRef(view);
  const flight = useRef<Flight | undefined>(undefined);
  const saveTimer = useRef<number | undefined>(undefined);
  const queue = useRef(Promise.resolve());
  const dirty = useRef(false);
  const closed = useRef(false);
  const paused = useRef(false);
  const held = useRef<Array<() => void>>([]);
  const resume = useRef<number | undefined>(undefined);
  const mediaVersion = useRef(0);
  const forward = useRef<AbortController | null>(null);
  const { turns, world } = view.story;
  const saved = useMemo(() => readingCopy(turns, world), [turns, world]);
  const book = playback(view.story, view.progress, view.pending, saved);

  function set(value: Partial<Session>) {
    const next = { ...live.current, ...value };
    // 画册、人物参考和中断时的回退都跟随当前书签。尚未发布的分镜不能覆盖正式位置。
    if (value.progress && next.story.turns.some(t => t.id === next.progress.turnId)) {
      next.story = { ...next.story, progress: next.progress };
    }
    live.current = next;
    if (!closed.current) render(next);
  }
  function notice(message: string) { set({ notice: message }); }
  function flush() {
    window.clearTimeout(saveTimer.current);
    if (!dirty.current) return queue.current;
    const { story, progress } = live.current;
    const durable = durableMark(story, progress);
    dirty.current = false;
    const next = queue.current.then(async () => {
      if (story.revision !== live.current.story.revision) return;
      try { await stories.progress(id, story.revision, durable); }
      catch (error) {
        if (story.revision === live.current.story.revision && !flight.current?.started) {
          dirty.current = true;
          throw error;
        }
      }
    });
    queue.current = next.catch(() => {});
    return next;
  }
  function schedule() {
    dirty.current = true;
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => { void flush().catch(() => notice('阅读位置尚未保存，请检查连接。')); }, 180);
  }
  function finishTyping() {
    paused.current = false;
    for (const deliver of held.current.splice(0)) deliver();
  }
  function change(book: Book) {
    const progress = mark(book);
    if (progress.draft !== live.current.progress.draft) {
      paused.current = true;
      window.clearTimeout(resume.current);
      resume.current = window.setTimeout(finishTyping, 1000);
    }
    set({ progress });
    schedule();
  }
  useEffect(() => {
    closed.current = false;
    const store = () => { void flush().catch(() => {}); };
    window.addEventListener('pagehide', store);
    return () => {
      closed.current = true;
      window.removeEventListener('pagehide', store);
      window.clearTimeout(resume.current);
      flight.current?.controller.abort();
      forward.current?.abort();
      finishTyping();
      store();
    };
  }, []);

  // 恢复到旧书签时，读完这一页才取下一页。回看本身不写进度。
  async function nextPage() {
    const { story, saving, pending } = live.current;
    const after = story.nextAfter;
    if (!after || saving || pending || forward.current) return false;
    const controller = new AbortController();
    forward.current = controller;
    set({ saving: true, notice: '' });
    try {
      const page = await stories.history(id, story.volumes.length, { after, revision: story.revision }, controller.signal);
      if (controller.signal.aborted) return false;
      const first = page.items[0];
      if (!first || first.sequence <= after) throw new Error('无法读取下一页，请重新打开故事。');
      const { progress, story: current } = live.current;
      set({ story: { ...current, turns: page.items, nextBefore: page.nextBefore, nextAfter: page.nextAfter },
        progress: { ...progress, turnId: first.id, frame: 0, offset: 0 } });
      schedule();
      return true;
    } catch (error) {
      if (!controller.signal.aborted) notice(errorText(error));
      return false;
    } finally {
      forward.current = null;
      set({ saving: false });
    }
  }

  function accept(result: StoryDetail, input: TurnInput) {
    const { story, progress } = live.current;
    const existing = progress.turnId === input.requestId && result.turns.some(t => t.id === input.requestId);
    const draft = input.kind === 'speak' && progress.draft === input.text ? '' : progress.draft;
    const target = existing ? afterChange(story, result, progress) : result.progress;
    set({ story: result, pending: undefined, progress: { ...target, draft, speed: progress.speed,
      reveal: progress.reveal, novel: progress.novel } });
    schedule();
  }
  async function perform(op: Flight) {
    const { input, controller } = op;
    try {
      dirty.current = true;
      await flush();
      controller.signal.throwIfAborted();
      op.started = true;
      let complete = false;
      await stories.turn(id, input, controller.signal, async event => {
        if (paused.current && event.type !== 'notice') await new Promise<void>(resolve => held.current.push(resolve));
        if (flight.current !== op || op.stopping) return;
        if (event.type === 'notice') notice(event.message);
        if (event.type === 'frame') {
          const pending = live.current.pending;
          if (!pending) return;
          const progress = followReply(live.current.progress, pending);
          const frames = [...pending.frames, event.frame];
          set({ progress, pending: { ...pending, frames } });
        }
        if (event.type === 'published') { complete = true; accept(event.story, input); }
      });
      if (!complete && !op.stopping) throw new Error('续写连接中断。');
    } catch (error) {
      if (op.stopping || closed.current) return;
      const { story, progress } = live.current;
      let recovered: StoryDetail | undefined;
      try { recovered = await stories.read(id); } catch { /* 本机重连后仍可从存档恢复。 */ }
      if (recovered?.turns.at(-1)?.id === input.requestId) accept(recovered, input);
      else {
        const origin = recovered ?? story;
        const retry = input.kind === 'speak' && !progress.draft ? input.text : progress.draft;
        set({ story: origin, notice: errorText(error), progress: { ...durableMark(origin, progress), draft: retry }, pending: undefined });
        schedule();
      }
    } finally { if (!op.stopping && flight.current === op) flight.current = undefined; }
  }

  async function interrupt(keep?: Anchor) {
    const op = flight.current;
    if (!op || op.stopping) return false;
    op.stopping = true;
    finishTyping();
    try {
      let restored: StoryDetail;
      if (!op.started) { op.controller.abort(); restored = live.current.story; }
      else restored = await stories.stop(id, op.input.requestId, keep?.turnId === op.input.requestId ? keep : undefined);
      op.controller.abort();
      await op.done;
      if (restored.turns.at(-1)?.id === op.input.requestId) accept(restored, op.input);
      else {
        const progress = durableMark(restored, live.current.progress);
        const draft = progress.draft || (op.input.kind === 'speak' ? op.input.text : '');
        set({ story: restored, progress: { ...progress, draft }, pending: undefined });
        schedule();
      }
      return true;
    } catch (error) {
      op.controller.abort();
      set({ notice: errorText(error), progress: durableMark(live.current.story, live.current.progress), pending: undefined });
      return false;
    } finally { flight.current = undefined; }
  }

  async function turn(kind: TurnInput['kind'], anchor?: Anchor, advanceMinutes?: number) {
    const start = live.current;
    if (start.saving || start.story.finished) return;
    const text = kind === 'speak' ? start.progress.draft : '';
    if (kind === 'speak' && !text.trim()) return;
    if (flight.current) {
      if (kind !== 'speak' || !await interrupt(anchor)) return;
    }
    finishTyping();
    const { story, progress } = live.current;
    const input: TurnInput = { kind, revision: story.revision, text, requestId: crypto.randomUUID(),
      ...(advanceMinutes && story.basedOnNovel && { advanceMinutes }),
      ...(!story.nextAfter && anchor?.turnId === story.turns.at(-1)?.id ? { anchor } : {}) };
    const op: Flight = { input, controller: new AbortController(), started: false, stopping: false };
    flight.current = op;
    const original = kind === 'rewrite' ? story.turns.at(-1)?.action : text;
    const frames = original ? [{ speaker: '我', text: original }] : [];
    const position = original ? { ...progress, turnId: input.requestId, frame: 0, offset: 0,
      draft: kind === 'speak' ? '' : progress.draft } : progress;
    set({ notice: '', progress: position, pending: { input, frames, since: Date.now() } });
    op.done = perform(op);
    await op.done;
  }
  async function edit(value: StoryEdit) {
    if (live.current.saving || flight.current) throw new Error('请等待本轮结束，或先停止书写。');
    set({ saving: true, notice: '' });
    try {
      await flush();
      const { story } = live.current;
      const next = await stories.change(id, story.revision, value);
      set({ story: next, progress: afterChange(story, next, live.current.progress) });
      schedule();
    } finally { set({ saving: false }); }
  }

  function applyMedia(info: Awaited<ReturnType<typeof stories.media>>, version: number) {
    const { story } = live.current;
    if (story.revision !== info.revision || version !== mediaVersion.current) return;
    set({ story: { ...story, ...info }, ...(info.imageError && info.imageError !== story.imageError ? { notice: info.imageError } : {}) });
  }
  useEffect(() => {
    if (!view.story.painting) return;
    let active = true;
    let timer: number;
    const read = async () => {
      const version = mediaVersion.current;
      try {
        const info = await stories.media(id);
        if (active) applyMedia(info, version);
      } catch { /* 网络波动不重发图片请求。 */ }
      if (active) timer = window.setTimeout(read, 1800);
    };
    timer = window.setTimeout(read, 1300);
    return () => { active = false; window.clearTimeout(timer); };
  }, [view.story.painting, id]);
  async function paint(data: Pick<PaintInput, 'kind'> & Partial<Pick<PaintInput, 'frame' | 'turnId' | 'direction' | 'base' | 'name'>>) {
    const { story, progress } = live.current;
    if (flight.current) throw new Error('请等本轮正文写完再绘影。');
    const version = ++mediaVersion.current;
    const info = await stories.paint(id, { revision: story.revision, requestId: crypto.randomUUID(), frame: progress.frame,
      turnId: progress.turnId, direction: '', name: '', ...data });
    applyMedia(info, version);
  }
  async function stopPainting() {
    const version = ++mediaVersion.current;
    applyMedia(await stories.stopPainting(id), version);
  }
  async function back() {
    if (live.current.saving) return;
    if (flight.current && !await interrupt()) return;
    try { await flush(); leave(); }
    catch (error) { notice(errorText(error)); }
  }
  return { ...view, book, change, noticeText: notice, back, edit, turn, nextPage, paint, stopPainting, interrupt };
}

export type Reading = ReturnType<typeof useReading>;
