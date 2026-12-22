import { AppError } from "../../domain/errors.js";
import { currentVolume, type Edition } from "../../domain/story-state.js";
import { replace, restoreBefore } from "../../domain/story-continuity.js";
import type { StoryNarrator } from "./narrator.js";
import type { StoryEvent, TurnInput } from "../../domain/story.js";
import type { Bookmark, LibraryData, StoryDetail, StoryEdit, StoryProject, StoryTurn } from "../../domain/story.js";
import type { StoryLibrary } from "../../storage/story/story-library.js";
import type { StoryCalls } from "../../storage/story/story-calls.js";
import type { StoryStore } from "../../storage/story/story-store.js";

const busy = () => new AppError(409, "STORY_BUSY", "请等待本次书写结束，或先停止生成。");

function lastPosition(book: StoryStore, progress: Bookmark): Bookmark {
  const turn = book.latest();
  return { ...progress, turnId: turn.id, frame: turn.frames.length - 1, offset: 0 };
}

function readVolume(store: StoryStore, number: number): StoryTurn[] {
  const rows = store.turns(number);
  return rows.length ? rows : [store.latest()];
}

function newVolume(edition: Edition, edit: Extract<StoryEdit, {kind: "finish" | "volume"}>) {
  const { head, continuity } = edition.manuscript;
  const current = currentVolume(head);
  if (current.chronicle || head.finished) throw new AppError(409, "STORY_VOLUME_CLOSED", "本卷已归入编年史。");
  current.chronicle = edit.chronicle;
  if (edit.kind === "finish") { head.finished = true; return; }
  head.volumes.push({ number: current.number + 1, title: edit.title, outline: edit.outline, chronicle: "", cover: null });
  continuity.dwell = 0;
  continuity.handback = 0;
  continuity.visits = [];
}

/** 业务操作只依赖作品自己的存储，不需要启动或选定陪伴角色。 */
export class StoryService {
  constructor(
    private readonly library: StoryLibrary,
    private readonly calls: StoryCalls,
    readonly narrator: StoryNarrator,
    private readonly models: () => LibraryData["models"],
    private readonly now: () => Date,
  ) {}

  list(): LibraryData { return { books: this.library.list(), project: this.library.project(), models: this.models() }; }
  project(revision: number, draft: StoryProject | null) { return this.library.saveProject(revision, draft); }

  async turn(id: string, request: TurnInput, emit: (event: StoryEvent) => void, signal: AbortSignal) {
    await this.narrator.turn(id, request, emit, signal);
    emit({ type: "published", story: this.detail(id) });
  }
  async stop(id: string, requestId: string, keep?: TurnInput["anchor"]) {
    await this.narrator.stop(id, requestId, keep);
    return this.detail(id);
  }

  publish(revision: number): StoryDetail {
    if (this.narrator.busy("project")) throw busy();
    const { draft } = this.library.project();
    if (!draft?.plan) throw new AppError(409, "STORY_PLAN_REQUIRED", "请先审阅并保存开篇企划。");
    const id = this.library.publish(revision, draft.plan, draft.options, this.now().toISOString());
    return this.detail(id);
  }

  detail(id: string, visit = false): StoryDetail {
    const store = this.library.get(id, visit);
    const { manuscript: { head }, progress } = store.read();
    const volume = currentVolume(head).number;
    return { ...head, progress, turns: readVolume(store, volume), artwork: store.artwork(),
      costs: this.calls.costs(id, volume), interrupted: store.interrupted(), painting: 0, imageError: null };
  }

  history(id: string, volume: number) {
    const store = this.library.get(id);
    if (!store.read().manuscript.head.volumes.some(v => v.number === volume)) {
      throw new AppError(404, "STORY_VOLUME_NOT_FOUND", "找不到该卷。");
    }
    return store.turns(volume);
  }
  thread(id: string) { return this.library.get(id).headers(); }
  progress(id: string, revision: number, mark: Bookmark): void { this.library.get(id).saveProgress(mark, revision); }
  image(id: string, asset: string) {
    const image = this.library.get(id).image(asset);
    if (!image) throw new AppError(404, "STORY_IMAGE_MISSING", "这张画面已经失效。");
    return image;
  }

  private undo(store: StoryStore, edition: Edition): void {
    const turn = store.latest();
    const previous = store.previous(turn.id);
    if (!previous || turn.volume !== currentVolume(edition.manuscript.head).number || edition.manuscript.head.finished) {
      throw new AppError(409, "STORY_UNDO_UNAVAILABLE", "仅能撤回本卷开篇之后的最新一轮。");
    }
    store.removeTurn(turn.id);
    edition.manuscript = restoreBefore(edition.manuscript, previous);
    const volume = currentVolume(edition.manuscript.head);
    if (volume.cover && !store.image(volume.cover)) volume.cover = null;
    edition.progress = lastPosition(store, edition.progress);
  }

  edit(id: string, revision: number, edit: StoryEdit): StoryDetail {
    if (this.narrator.busy(id)) throw busy();
    const store = this.library.get(id);
    store.mutate(revision, edition => {
      const { head, continuity } = edition.manuscript;
      const { world } = head;
      const volume = currentVolume(head);
      switch (edit.kind) {
        case "rename": head.page.title = edit.title; break;
        case "settings": head.options = edit.options; break;
        case "person": {
          const old = world.people.find(p => p.name === edit.person.name);
          const changed = !old || JSON.stringify({ ...old, locked: false }) !== JSON.stringify({ ...edit.person, locked: false });
          replace(world.people, p => p.name, { ...edit.person, locked: changed || edit.person.locked });
          if (old && (old.appearance !== edit.person.appearance || old.condition !== edit.person.condition)) {
            head.validFrom = store.latest().sequence;
          }
          break;
        }
        case "lore": {
          const old = world.lore.find(a => a.title === edit.article.title);
          const changed = old?.text !== edit.article.text || old.category !== edit.article.category;
          replace(world.lore, a => a.title, { ...edit.article, locked: changed || edit.article.locked });
          break;
        }
        case "fact": {
          const fact = { subject: edit.subject, detail: edit.detail };
          replace(continuity.corrections ??= [], f => f.subject, fact);
          world.facts = world.facts.filter(f => f.subject !== fact.subject);
          if (fact.detail) world.facts.push(fact);
          head.validFrom = store.latest().sequence;
          volume.cover = null;
          break;
        }
        case "focus":
          world.focus = edit.focus;
          continuity.handback = 0;
          continuity.dwell = 0;
          break;
        case "cover":
          if (edit.asset && !store.artwork().some(art => art.id === edit.asset && art.volume === volume.number && art.kind !== "portrait")) {
            throw new AppError(409, "STORY_COVER_INVALID", "请选择当前卷已公开的画面。");
          }
          volume.cover = edit.asset;
          if (edit.motif) head.page.motif = edit.motif;
          break;
        case "portrait": {
          const art = store.artwork().find(item => item.id === edit.asset && item.kind === "portrait");
          if (!art) throw new AppError(409, "STORY_PORTRAIT_INVALID", "请选择这部故事的定妆图。");
          store.choosePortrait(art);
          break;
        }
        case "volume": case "finish":
          if (store.latest().volume !== volume.number) throw new AppError(409, "STORY_VOLUME_EMPTY", "请先写下本卷的故事。");
          newVolume(edition, edit);
          edition.progress = lastPosition(store, edition.progress);
          break;
        case "resume":
          if (!head.finished || !volume.chronicle) throw new AppError(409, "STORY_NOT_FINISHED", "请先完结本部故事。");
          head.finished = false;
          head.volumes.push({ number: volume.number + 1, title: "续篇", outline: "沿着上卷结局继续。", chronicle: "", cover: null });
          continuity.dwell = continuity.handback = 0;
          continuity.visits = [];
          edition.progress = lastPosition(store, edition.progress);
          break;
        case "undo": this.undo(store, edition); break;
      }
    });
    this.library.sync(store.read().manuscript.head);
    return this.detail(id);
  }

  remove(id: string, revision: number) {
    if (this.narrator.busy(id)) throw busy();
    this.library.remove(id, revision);
  }
  recover() { this.library.recover(); }
  async close(): Promise<void> { await this.narrator.close(); this.library.close(); }
}
