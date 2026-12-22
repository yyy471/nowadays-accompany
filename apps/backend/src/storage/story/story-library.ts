import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import { storyId, type LibraryData, type StoryCard, type StoryHead, type StoryOptions, type StoryPlan, type StoryProject } from "../../domain/story.js";
import { currentVolume, firstEdition } from "../../domain/story-state.js";
import { StoryStore, revisionConflict } from "./story-store.js";

type DirectoryEntry = { story_id: string; phase: "creating" | "ready" | "needsRepair" | "deleting"; card_json: string };
type Project = LibraryData["project"];

function card(head: StoryHead): StoryCard {
  return { id: head.id, revision: head.revision, title: head.page.title, genre: head.page.genre,
    motif: head.page.motif, cover: currentVolume(head).cover, volumeNumber: head.volumes.length,
    finished: head.finished, needsRepair: false };
}

function unavailable() {
  return new AppError(409, "STORY_NEEDS_REPAIR", "这部故事的存档无法读取。其他故事仍可打开。");
}

/** 应用库只保存轻量目录、创作草稿、引用和用量。故障限制在单部作品内。 */
export class StoryLibrary {
  private readonly root: string;
  private readonly opened = new Map<string, StoryStore>();
  constructor(private readonly db: Database.Database, dataRoot: string) {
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
  project(): Project {
    const row = this.db.prepare("SELECT revision,draft_json FROM story_project WHERE singleton=1")
      .get() as { revision: number; draft_json: string | null };
    return { revision: row.revision, draft: row.draft_json ? JSON.parse(row.draft_json) : null };
  }
  saveProject(revision: number, draft: StoryProject | null): Project {
    return this.db.transaction(() => {
      if (!this.db.prepare("UPDATE story_project SET revision=revision+1, draft_json=? WHERE singleton=1 AND revision=?")
        .run(draft ? JSON.stringify(draft) : null, revision).changes) throw revisionConflict();
      this.references("project", draft?.options);
      return { revision: revision + 1, draft };
    })();
  }

  private references(owner: string, options?: StoryOptions): void {
    this.db.prepare("DELETE FROM story_resource_refs WHERE owner_id=?").run(owner);
    for (const slot of ["writer", "director", "painter"] as const) {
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
    if (revision !== this.project().revision) throw revisionConflict();
    const id = randomUUID();
    const directory = this.directory(id);
    const { turn, edition } = firstEdition(id, randomUUID(), now, plan, options);
    mkdirSync(this.root, { recursive: true });
    mkdirSync(directory);
    let book: StoryStore | undefined;
    try {
      this.db.prepare(`INSERT INTO story_library VALUES(?, 'creating', ?, (SELECT coalesce(max(recency),0)+1 FROM story_library))`)
        .run(id, JSON.stringify(card(edition.manuscript.head)));
      book = new StoryStore(directory, true);
      book.initialize(edition, turn);
      this.db.transaction(() => {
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
