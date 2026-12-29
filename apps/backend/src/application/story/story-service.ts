import { character, changedCharacterFields, normalizeLockedFields, revisedArticle, type Character } from "../../domain/story.js";
import { extractionKey, inspectBooks, openBooks, writingOwner, type BookFile } from "./writing-workshop.js";
import type { ExtractionSettings, ReadingOptions } from "../../domain/writing-workshop.js";
import type { WritingEdit } from "../../domain/writing-style.js";
import { randomUUID } from "node:crypto";
import { allowsStyleImage } from "../../domain/illustration-style.js";
import { modelOption } from "../../domain/model-directory.js";
import { decodeIllustrationSample } from "../../infra/illustration-sample.js";
import type { VisualEdit } from "../../domain/visual-library.js";
import { readVisual, updateVisuals, type VisualSample } from "./visuals.js";
import { enrichWorld } from "../../domain/story-review.js";
import { AppError } from "../../domain/errors.js";
import { currentVolume, type Edition } from "../../domain/story-state.js";
import { replace, restoreBefore } from "../../domain/story-continuity.js";
import type { StoryNarrator } from "./narrator.js";
import type { StoryPainter } from "./painter.js";
import type { PaintInput, StoryEvent, TurnInput, Supplement, StyleTrial } from "../../domain/story.js";
import type { Bookmark, LibraryData, StoryDetail, StoryEdit, StoryProject, StorySearchQuery, ThreadQuery, VolumeQuery } from "../../domain/story.js";
import type { StoryLibrary } from "../../storage/story/story-library.js";
import type { StoryCalls } from "../../storage/story/story-calls.js";
import { revisionConflict, type StoryStore, type StoryImage } from "../../storage/story/story-store.js";

const busy = () => new AppError(409, "STORY_BUSY", "请等待本次书写结束，或先停止生成。");

function lastPosition(book: StoryStore, progress: Bookmark): Bookmark {
  const turn = book.latest();
  return { ...progress, turnId: turn.id, frame: turn.frames.length - 1, offset: 0 };
}

function newVolume(edition: Edition, edit: Extract<StoryEdit, {kind: "finish" | "volume"}>) {
  const { head, continuity } = edition.manuscript;
  const current = currentVolume(head);
  if (current.chronicle || head.finished) throw new AppError(409, "STORY_VOLUME_CLOSED", "本卷已归入编年史。");
  current.chronicle = edit.chronicle;
  current.motif = head.page.motif;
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
    private readonly painter: StoryPainter,
    private readonly models: () => LibraryData["models"],
    private readonly now: () => Date,
  ) {}

  writingPool(edit?: WritingEdit) {
    const data = edit ? this.library.writing.edit(edit) : this.library.writing.list();
    return { ...data, models: this.models().filter(m => m.kind === "text") };
  }
  writingCosts(id: string) { return this.calls.costs(writingOwner(id), 0); }
  inspectWriting(files: BookFile[], input?: ExtractionSettings | ReadingOptions) {
    const result = inspectBooks(openBooks(files), input);
    const resume = input && "model" in input ?
      this.library.writing.resume(extractionKey(files, input, result.calls)) : undefined;
    return { ...result, resume };
  }
  discardImport(id: string) {
    if (this.narrator.busy("writing")) throw new AppError(409, "STORY_BUSY", "提取尚未结束。");
    this.library.writing.discard(id);
  }
  list(): LibraryData {
    const books = this.library.list().map(card => this.painter.status(card.id).painting ? { ...card, painting: true } : card);
    return { books, searches: this.narrator.sources.catalog(), project: this.withProofCosts(this.library.project()), models: this.models() };
  }
  private withProofCosts(project: LibraryData["project"]) {
    const proofCosts = this.calls.costs("proof", 0);
    return proofCosts.requests ? { ...project, proofCosts } : project;
  }

  isProjectBusy() {
    return this.narrator.busy("project") || this.painter.proving;
  }

  project(revision: number, draft: StoryProject | null) {
    if (this.painter.proving) throw busy();
    return this.withProofCosts(this.library.saveProject(revision, draft));
  }

  async projectVisual(revision: number, edit: VisualEdit, signal: AbortSignal) {
    const project = this.library.project();
    const draft = project.draft;
    if (this.painter.proving || this.narrator.busy("project")) throw busy();
    if (revision !== project.revision || !draft?.plan) throw revisionConflict();
    const sample = await readVisual(edit, draft.research?.sources ?? [], this.narrator.sources, signal);
    signal.throwIfAborted();
    if (this.painter.proving || this.narrator.busy("project")) throw busy();
    const { rows, added } = updateVisuals(draft.plan.world, draft.visuals, edit, sample);
    draft.visuals = rows;
    return this.withProofCosts(this.library.saveVisuals(revision, draft, added && sample ? { id: added.id, image: sample.image } : undefined));
  }

  supplement(revision: number, changes: Supplement) {
    if (this.narrator.busy("project")) throw busy();
    const project = this.library.project();
    if (revision !== project.revision || !project.draft?.plan) throw revisionConflict();
    const plan = project.draft.plan;
    plan.world = enrichWorld(plan.world, changes);
    delete plan.review;
    return this.project(revision, project.draft);
  }

  proofPreview(revision: number) {
    if (this.narrator.busy("project")) throw busy();
    return this.painter.proofPreview(revision);
  }

  async proof(revision: number, requestId: string, signal: AbortSignal, approved?: string[]) {
    if (this.narrator.busy("project")) throw busy();
    return this.withProofCosts(await this.painter.proof(revision, requestId, signal, approved));
  }

  styleTrial(input: StyleTrial, signal: AbortSignal) { return this.painter.styleTrial(input, signal); }

  studioImage(id: string) { return this.library.studioImage(id); }

  async reference(revision: number, data: string) {
    const project = this.library.project();
    if (revision !== project.revision || !project.draft) throw revisionConflict();
    if (!allowsStyleImage(modelOption(this.models(), "image", project.draft.options.painter))) throw referenceUnavailable();
    const image = await decodeIllustrationSample(data);
    if (this.painter.proving) throw busy();
    return this.withProofCosts(this.library.saveSample(revision, project.draft, "reference", image));
  }

  async turn(id: string, request: TurnInput, emit: (event: StoryEvent) => void, signal: AbortSignal) {
    const result = await this.narrator.turn(id, request, emit, signal);
    if (result) this.painter.scenes(id, result);
    emit({ type: "published", story: this.detail(id) });
  }
  async stop(id: string, requestId: string, keep?: TurnInput["anchor"]) {
    await this.narrator.stop(id, requestId, keep);
    return this.detail(id);
  }

  publish(revision: number): StoryDetail {
    if (this.narrator.busy("project") || this.painter.proving) throw busy();
    const { draft } = this.library.project();
    if (!draft?.plan) throw new AppError(409, "STORY_PLAN_REQUIRED", "请先审阅并保存开篇企划。");
    const id = this.library.publish(revision, draft.plan, draft.options, this.now().toISOString());
    this.painter.cover(id);
    return this.detail(id);
  }

  paint(id: string, input: PaintInput) {
    this.painter.enqueue(id, input);
    return this.media(id);
  }
  stopPainting(id: string) {
    this.painter.cancel(id);
    return this.media(id);
  }
  media(id: string) {
    const store = this.library.get(id);
    const { head } = store.read().manuscript;
    return { revision: head.revision, artwork: store.artwork(), volumes: head.volumes,
      costs: this.calls.costs(id, currentVolume(head).number), ...this.painter.status(id) };
  }
  detail(id: string, visit = false): StoryDetail {
    const store = this.library.get(id, visit);
    const { manuscript: { head, continuity }, progress } = store.read();
    const volume = currentVolume(head).number;
    const { items, nextBefore, nextAfter, previousWorld } = store.readingPage(volume, progress.turnId);
    // 新卷尚未落笔时借用上卷最后一轮衔接，不能把上卷游标带入新卷。
    const turns = items.length ? items : [store.latest()];
    return { ...head, sources: store.sources(), progress, turns, nextBefore, nextAfter, ...(previousWorld && { previousWorld }), artwork: store.artwork(),
      ...(continuity.timeline && { elapsedMinutes: continuity.timeline.elapsed }),
      costs: this.calls.costs(id, volume), interrupted: store.interrupted(),
      awaitingChoice: !!continuity.awaiting, changes: continuity.updateLog ?? [], ...this.painter.status(id) };
  }

  history(id: string, volume: number, query: VolumeQuery = {}) {
    const store = this.library.get(id);
    store.checkPage(query.revision, volume);
    return store.turnPage(volume, query);
  }
  search(id: string, query: StorySearchQuery) {
    const store = this.library.get(id);
    store.checkPage(query.revision, query.volume);
    return store.searchPage(query);
  }
  thread(id: string, query: ThreadQuery = {}) {
    const store = this.library.get(id);
    store.checkPage(query.revision);
    return store.threadPage(query);
  }
  readingPosition(id: string) { return this.library.readingPosition(id); }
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
    const revised = edition.manuscript.continuity.appearanceRevision !== previous.continuity.appearanceRevision;
    store.removeTurn(turn.id);
    edition.manuscript = restoreBefore(edition.manuscript, previous);
    const volume = currentVolume(edition.manuscript.head);
    if (volume.cover && !store.image(volume.cover)) volume.cover = null;
    if (revised) this.invalidateImages(store, edition);
    edition.progress = lastPosition(store, edition.progress);
  }

  private invalidateImages(store: StoryStore, edition: Edition) {
    const { head, continuity } = edition.manuscript;
    const latest = store.latest();
    head.validFrom = latest.sequence;
    head.retired = [...new Set([...(head.retired ?? []), ...store.artwork().filter(a => a.turnId === latest.id).map(a => a.id)])];
    currentVolume(head).cover = null;
    continuity.appearanceRevision = head.revision + 1;
    head.visualEpoch = head.revision + 1;
  }

  async applyEdit(id: string, revision: number, edit: StoryEdit, signal = new AbortController().signal) {
    if (edit.kind === "visual") {
      const store = this.library.get(id);
      if (store.read().manuscript.head.revision !== revision) throw revisionConflict();
      const sample = await readVisual(edit.edit, store.sources(), this.narrator.sources, signal, store);
      signal.throwIfAborted();
      return this.edit(id, revision, edit, undefined, sample);
    }
    const sample = edit.kind === "settings" && edit.referenceData ? await decodeIllustrationSample(edit.referenceData) : undefined;
    return this.edit(id, revision, edit, sample);
  }

  edit(id: string, revision: number, edit: StoryEdit, sample?: StoryImage, visual?: VisualSample): StoryDetail {
    if (this.narrator.busy(id)) throw busy();
    const store = this.library.get(id);
    let retire = false;
    store.mutate(revision, edition => {
      const { head, continuity } = edition.manuscript;
      const { world } = head;
      const volume = currentVolume(head);
      switch (edit.kind) {
        case "rename": head.page.title = edit.title; break;
        case "settings": {
          const before = head.options.artReference?.asset;
          const options = edit.options;
          if (sample) {
            if (!options.painter || !allowsStyleImage(modelOption(this.models(), "image", options.painter))) throw referenceUnavailable();
            const asset = randomUUID();
            store.setStyleImage(asset, sample);
            options.artReference = { asset, painter: options.painter };
          } else if (options.artReference && options.artReference.asset !== before) {
            if (!allowsStyleImage(modelOption(this.models(), "image", options.painter))) throw referenceUnavailable();
            // 画册中已读的有效图才可手选。保存副本，原图重绘不改变用户指定的样本。
            const source = store.artwork().find(a => a.id === options.artReference!.asset);
            const position = store.turn(edition.progress.turnId);
            if (!source || !position || head.retired?.includes(source.id) || (source.sequence ?? 0) < head.validFrom ||
                (source.sequence ?? 0) > position.sequence ||
                (source.turnId === position.id && source.frame > edition.progress.frame)) {
              throw new AppError(409, "STORY_SAMPLE_MISSING", "请选择已读且符合当前事实的画面。");
            }
            const asset = randomUUID();
            store.setStyleImage(asset, store.image(source.id)!);
            options.artReference = { ...options.artReference, asset };
          } else if (before && !options.artReference) store.setStyleImage(null);
          head.options = options;
          break;
        }
        case "visual": {
          const { added, rows } = updateVisuals(world, head.visuals, edit.edit, visual, store.latest().sequence, volume.number, head.visualEpoch ?? 0);
          if (added && visual) store.visual(added.id, visual.image);
          if (edit.edit.action === "remove") store.visual(edit.edit.id);
          head.visuals = rows;
          break;
        }
        case "supplement": {
          head.world = enrichWorld(world, edit.changes);
          (continuity.supplements ??= []).push({ revision: revision + 1, changes: edit.changes });
          break;
        }
        case "person": {
          const old = world.people.find(p => p.name === edit.person.name);
          const editedFields = changedCharacterFields(old, edit.person);
          // 显式区分未传锁字段（继承旧全卡锁与旧字段锁）与显式开关/清空（locked: false / lockedFields: []）；
          // 开启全卡锁时独立保留已有字段锁，避免之后关闭全卡锁时永久丢失原有字段保护。
          const fullLocked = edit.person.locked !== undefined ? edit.person.locked : (old?.locked ?? false);
          const baseLockedFields = edit.person.lockedFields !== undefined
            ? edit.person.lockedFields
            : (old?.lockedFields ?? []);
          const lockedFields = normalizeLockedFields([...baseLockedFields, ...editedFields]);
          const savedPerson: Character = character.parse({
            ...edit.person,
            locked: fullLocked,
            ...(lockedFields ? { lockedFields } : { lockedFields: undefined }),
          });
          replace(world.people, p => p.name, savedPerson);
          if (old && (old.appearance !== edit.person.appearance || old.condition !== edit.person.condition)) {
            retire = true;
          }
          break;
        }
        case "lore": {
          const old = world.lore.find(a => a.title === edit.article.title);
          const changed = old?.text !== edit.article.text || old.category !== edit.article.category;
          replace(world.lore, a => a.title, revisedArticle(old, { ...edit.article, locked: changed || edit.article.locked }));
          break;
        }
        case "fact": {
          const fact = { subject: edit.subject, detail: edit.detail };
          replace(continuity.corrections ??= [], f => f.subject, fact);
          world.facts = world.facts.filter(f => f.subject !== fact.subject);
          if (fact.detail) world.facts.push(fact);
          retire = true;
          break;
        }
        case "focus":
          world.focus = world.direction = edit.focus;
          continuity.manualDirection = { value: edit.focus, revision: revision + 1 };
          continuity.awaiting = false;
          continuity.drift = [];
          continuity.handback = 0;
          continuity.dwell = 0;
          break;
        case "cover": {
          const seen = store.turn(edition.progress.turnId);
          const asset = store.artwork().find(art => art.id === edit.asset && art.volume === volume.number &&
            art.kind !== "portrait" && !head.retired?.includes(art.id) && (art.sequence ?? 0) >= head.validFrom &&
            seen && ((art.sequence ?? 0) < seen.sequence || (art.turnId === seen.id && art.frame <= edition.progress.frame)));
          if (edit.asset && !asset) throw new AppError(409, "STORY_COVER_INVALID", "请选择当前卷已公开的有效画面。");
          volume.cover = asset ? store.asCover(asset) : null;
          if (edit.motif) volume.motif = head.page.motif = edit.motif;
          break;
        }
        case "portrait": {
          const art = store.artwork().find(item => item.id === edit.asset && item.kind === "portrait");
          if (!art || (art.sequence ?? 0) < head.validFrom || head.retired?.includes(art.id)) {
            throw new AppError(409, "STORY_PORTRAIT_INVALID", "请选择符合当前人物现状的定妆图。");
          }
          store.choosePortrait(art);
          break;
        }
        case "delete-artwork": {
          const art = store.artwork().find(item => item.id === edit.asset && !head.retired?.includes(item.id));
          if (!art) {
            throw new AppError(404, "STORY_IMAGE_MISSING", "这张画面已经不存在或已移除。");
          }
          head.retired = [...new Set([...(head.retired ?? []), art.id])];
          for (const v of head.volumes) {
            if (v.cover === art.id) v.cover = null;
          }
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
      if (retire) this.invalidateImages(store, edition);
    });
    if (retire) this.painter.cancel(id);
    if (edit.kind === "cover") this.painter.cancel(id, false, true);
    this.library.sync(store.read().manuscript.head);
    if (edit.kind === "volume" || edit.kind === "resume") this.painter.cover(id);
    return this.detail(id);
  }

  remove(id: string, revision: number) {
    if (this.narrator.busy(id)) throw busy();
    this.library.remove(id, revision);
    this.painter.cancel(id, true);
  }
  recover() { this.library.recover(); }
  async close(): Promise<void> { await Promise.all([this.narrator.close(), this.painter.close()]); this.library.close(); }
}

function referenceUnavailable() {
  return new AppError(409, "STORY_REFERENCE_UNAVAILABLE", "请先选择支持参考图的绘影型号。");
}
