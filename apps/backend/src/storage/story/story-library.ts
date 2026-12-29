import { randomUUID } from "node:crypto";
import { initialTimeline } from "../../domain/novel-events.js";
import { WritingStore } from "./writing-store.js";
import { existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import { storyId, type LibraryData, type StoryCard, type StoryHead, type StoryOptions, type StoryPlan, type StoryProject } from "../../domain/story.js";
import { currentVolume, firstEdition } from "../../domain/story-state.js";
import { StoryStore, revisionConflict, type StoryImage } from "./story-store.js";

type DirectoryEntry = { story_id: string; phase: "creating" | "ready" | "needsRepair" | "deleting"; card_json: string };
type Project = LibraryData["project"];

function card(head: StoryHead): StoryCard {
  return { id: head.id, revision: head.revision, title: head.page.title, genre: head.page.genre,
    premise: Array.from(head.page.premise).slice(0, 120).join(""),
    motif: head.page.motif, cover: currentVolume(head).cover, volumeNumber: head.volumes.length,
    finished: head.finished, needsRepair: false };
}

function unavailable() {
  return new AppError(409, "STORY_NEEDS_REPAIR", "这部故事的存档无法读取。其他故事仍可打开。");
}

/** 应用库只保存轻量目录、创作草稿、引用和用量。故障限制在单部作品内。 */
export class StoryLibrary {
  readonly writing: WritingStore;
  private readonly root: string;
  private readonly opened = new Map<string, StoryStore>();
  constructor(private readonly db: Database.Database, dataRoot: string) {
    this.writing = new WritingStore(db);
    this.root = path.join(dataRoot, "stories");
  }

  private directory(id: string): string {
    if (!storyId.safeParse(id).success) throw new AppError(400, "STORY_ID_INVALID", "故事编号无效。");
    const target = path.join(this.root, id);
    for (const file of [this.root, target, path.join(target, "business.sqlite"), path.join(target, "execution.sqlite")]) {
      if (existsSync(file) && lstatSync(file).isSymbolicLink()) throw unavailable();
    }
    return target;
  }

  private entry(id: string): DirectoryEntry {
    const row = this.db.prepare("SELECT * FROM story_library WHERE story_id=?").get(id) as DirectoryEntry | undefined;
    if (!row || row.phase === "creating" || row.phase === "deleting") {
      throw new AppError(404, "STORY_NOT_FOUND", "找不到这部故事。");
    }
    return row;
  }

  list(): StoryCard[] {
    const rows = this.db.prepare("SELECT * FROM story_library WHERE phase IN ('ready','needsRepair') ORDER BY recency DESC")
      .all() as DirectoryEntry[];
    return rows.map(row => ({ ...JSON.parse(row.card_json), needsRepair: row.phase === "needsRepair" }));
  }
  *existingBindings(): Iterable<StoryOptions> {
    const project = this.project();
    if (project.draft) yield project.draft.options;
    for (const card of this.list()) {
      if (card.needsRepair) continue;
      const opened = this.opened.has(card.id);
      try { yield this.get(card.id).read().manuscript.head.options; }
      catch { /* 故障隔离，允许其余故事继续升级。 */ }
      finally {
        if (!opened) {
          this.opened.get(card.id)?.close();
          this.opened.delete(card.id);
        }
      }
    }
  }

  project(): Project {
    const row = this.db.prepare("SELECT revision,draft_json FROM story_project WHERE singleton=1")
      .get() as { revision: number; draft_json: string | null };
    return { revision: row.revision, draft: row.draft_json ? JSON.parse(row.draft_json) : null };
  }
  // 只允许相同版本继续派发。读写前检查，过时请求即使已收到回包也不能替换玩家修订。
  workspace(draft: StoryProject, signal: AbortSignal) {
    const row = this.db.prepare("SELECT revision,draft_json,checkpoint_json FROM story_project WHERE singleton=1")
      .get() as { revision: number; draft_json: string | null; checkpoint_json: string | null };
    const current = this.db.prepare("SELECT revision FROM story_project WHERE singleton=1").pluck();
    const check = () => {
      signal.throwIfAborted();
      if (current.get() !== row.revision) throw revisionConflict();
    };
    // 兼容无保存的单次预览，不把它与另一份工作稿混用。
    const bound = row.draft_json === JSON.stringify(draft);
    return {
      check,
      resume: (): unknown => {
        check();
        if (!bound || !row.checkpoint_json) return null;
        try { return JSON.parse(row.checkpoint_json); } catch { return null; }
      },
      save: (value: unknown) => {
        check();
        if (bound && !this.db.prepare("UPDATE story_project SET checkpoint_json=? WHERE singleton=1 AND revision=?")
          .run(value === null ? null : JSON.stringify(value), row.revision).changes) throw revisionConflict();
      },
    };
  }

  studioImage(asset: string): StoryImage {
    const image = this.db.prepare("SELECT media, bytes AS data FROM story_studio_images WHERE id=?")
      .get(asset) as StoryImage | undefined;
    if (!image) throw new AppError(404, "STORY_SAMPLE_MISSING", "样图已失效，请重新选择。");
    return image;
  }

  saveVisuals(revision: number, draft: StoryProject, added?: { id: string; image: StoryImage }) {
    return this.db.transaction(() => {
      if (added) this.db.prepare("INSERT INTO story_studio_images VALUES(?, 'reference', ?, ?)")
        .run(added.id, added.image.media, added.image.data);
      return this.saveProject(revision, draft);
    })();
  }

  saveSample(revision: number, draft: StoryProject, kind: "proof" | "reference", image: StoryImage) {
    return this.db.transaction(() => {
      const asset = randomUUID();
      this.db.prepare("INSERT INTO story_studio_images VALUES(?,?,?,?)").run(asset, kind, image.media, image.data);
      if (kind === "proof") draft.proof = { asset, asCover: false };
      else draft.options.artReference = { asset, painter: draft.options.painter! };
      return this.saveProject(revision, draft);
    })();
  }

  saveProject(revision: number, draft: StoryProject | null): Project {
    return this.db.transaction(() => {
      const json = draft ? JSON.stringify(draft) : null;
      if (!this.db.prepare(`UPDATE story_project SET revision=revision+1,
        checkpoint_json=CASE WHEN draft_json=? THEN checkpoint_json END, draft_json=? WHERE singleton=1 AND revision=?`)
        .run(json, json, revision).changes) throw revisionConflict();
      const proof = draft?.proof?.asset ?? "";
      this.writing.attach(draft?.novel);
      const ref = draft?.options.artReference?.asset ?? "";
      const lookup = this.db.prepare("SELECT kind FROM story_studio_images WHERE id=?").pluck();
      if ((proof && lookup.get(proof) !== "proof") || (ref && !lookup.get(ref))) {
        throw new AppError(409, "STORY_SAMPLE_MISSING", "样图已更新，请重新选择。");
      }
      const visuals = draft?.visuals?.map(v => v.id) ?? [];
      if (visuals.some(id => lookup.get(id) !== "reference")) {
        throw new AppError(409, "STORY_VISUAL_MISSING", "关联图已更新，请重新打开草稿。");
      }
      this.db.prepare("DELETE FROM story_studio_images WHERE id NOT IN (?,?) AND id NOT IN (SELECT value FROM json_each(?))")
        .run(proof, ref, JSON.stringify(visuals));
      if (!draft) this.db.prepare("DELETE FROM story_calls WHERE owner_id='proof'").run();
      this.references("project", draft?.options);
      return { revision: revision + 1, draft };
    })();
  }

  private references(owner: string, options?: StoryOptions): void {
    this.db.prepare("DELETE FROM story_resource_refs WHERE owner_id=?").run(owner);
    for (const slot of ["writer", "director", "painter", "visualDirector"] as const) {
      const model = options?.[slot];
      if (model) this.db.prepare("INSERT INTO story_resource_refs VALUES(?,?,?)").run(owner, slot, model.resourceId);
    }
  }

  sync(head: StoryHead): void {
    this.db.transaction(() => {
      this.db.prepare("UPDATE story_library SET card_json=?,phase='ready' WHERE story_id=? AND phase<>'deleting'")
        .run(JSON.stringify(card(head)), head.id);
      this.references(head.id, head.options);
    })();
  }

  /** 同一份草稿只能开演一次。目录先登记 creating，崩溃后仅清理尚未发行的副本。 */
  publish(revision: number, plan: StoryPlan, options: StoryOptions, now: string): string {
    const project = this.project();
    if (revision !== project.revision) throw revisionConflict();
    const proof = project.draft?.proof;
    const chosen = proof?.asCover ? this.studioImage(proof.asset) : null;
    const style = options.artReference?.asset;
    const sample = style ? this.studioImage(style) : undefined;
    const id = randomUUID();
    const directory = this.directory(id);
    const { turn, edition } = firstEdition(id, randomUUID(), now, plan, options);
    const original = project.draft?.novel && this.writing.attached(project.draft.novel);
    if (original) {
      edition.manuscript.continuity.timeline = initialTimeline();
      edition.manuscript.head.basedOnNovel = true;
    }
    const visuals = project.draft?.visuals;
    if (visuals?.length) edition.manuscript.head.visuals = visuals;
    // 同一张试画可以同时用作封面与代表图，二者生命周期独立。
    const cover = chosen ? randomUUID() : null;
    currentVolume(edition.manuscript.head).cover = cover;
    mkdirSync(this.root, { recursive: true });
    mkdirSync(directory);
    let book: StoryStore | undefined;
    try {
      this.db.prepare(`INSERT INTO story_library VALUES(?, 'creating', ?, (SELECT coalesce(max(recency),0)+1 FROM story_library))`)
        .run(id, JSON.stringify(card(edition.manuscript.head)));
      book = new StoryStore(directory, true);
      book.initialize(edition, turn, project.draft?.research?.sources, original);
      if (style && sample) book.setStyleImage(style, sample);
      for (const image of visuals ?? []) book.visual(image.id, this.studioImage(image.id));
      if (cover && chosen) book.insertImage({ id: cover, kind: "cover", volume: 1, turnId: turn.id,
        frame: 0, selected: false, name: "", created: now }, chosen);
      this.db.transaction(() => {
        this.db.prepare("UPDATE story_calls SET owner_id=?, volume=1 WHERE owner_id='proof'").run(id);
        this.saveProject(revision, null);
        this.sync(edition.manuscript.head);
      })();
      this.opened.set(id, book);
      return id;
    } catch (error) {
      book?.close();
      this.cleanup(id);
      throw error;
    }
  }

  readingPosition(id: string) {
    if (this.entry(id).phase !== "ready") throw unavailable();
    const opened = this.opened.get(id);
    let temporary: StoryStore | undefined;
    try {
      // 仅预览当前选书，不访问正文、不改变最近阅读排序，也不长期占用其他作品的连接。
      if (!opened) temporary = new StoryStore(this.directory(id), false);
      const position = (opened ?? temporary!).readingPosition();
      if (!position) throw unavailable();
      return position;
    } catch { throw unavailable(); }
    finally { temporary?.close(); }
  }

  get(id: string, visit = false): StoryStore {
    const row = this.entry(id);
    let book = this.opened.get(id);
    if (!book) {
      try {
        book = new StoryStore(this.directory(id), false);
        book.recover();
        const { head } = book.read().manuscript;
        if (head.id !== id || !book.latest().frames?.length) throw unavailable();
        this.sync(head);
        this.opened.set(id, book);
      } catch {
        book?.close();
        if (row.phase !== "needsRepair") this.db.prepare("UPDATE story_library SET phase='needsRepair' WHERE story_id=?").run(id);
        throw unavailable();
      }
    }
    if (visit) this.db.prepare("UPDATE story_library SET recency=(SELECT max(recency)+1 FROM story_library) WHERE story_id=?").run(id);
    return book;
  }

  remove(id: string, revision: number): void {
    const row = this.entry(id);
    if ((JSON.parse(row.card_json) as StoryCard).revision !== revision) throw revisionConflict();
    this.directory(id);
    this.db.prepare("UPDATE story_library SET phase='deleting' WHERE story_id=?").run(id);
    this.cleanup(id);
  }

  private cleanup(id: string): void {
    this.opened.get(id)?.close();
    this.opened.delete(id);
    rmSync(this.directory(id), { recursive: true, force: true, maxRetries: 2 });
    this.db.transaction(() => {
      this.references(id);
      this.db.prepare("DELETE FROM story_calls WHERE owner_id=?").run(id);
      this.db.prepare("DELETE FROM story_library WHERE story_id=?").run(id);
    })();
  }

  recover(): void {
    this.db.prepare("UPDATE story_calls SET status='interrupted' WHERE status='running'").run();
    const rows = this.db.prepare("SELECT story_id FROM story_library WHERE phase IN ('creating','deleting')").all() as { story_id: string }[];
    for (const row of rows) {
      try { this.cleanup(row.story_id); }
      catch { /* 占用中的旧目录保持不可见，下一次启动再完成清理。 */ }
    }
  }

  close(): void {
    for (const book of this.opened.values()) book.close();
    this.opened.clear();
  }
}
