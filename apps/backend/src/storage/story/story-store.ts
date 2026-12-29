import type Database from "better-sqlite3";
import path from "node:path";
import { AppError } from "../../domain/errors.js";
import type { Original } from "../../domain/novel-events.js";
import { randomUUID } from "node:crypto";
import { storyExcerpt, storyPageSize, type StorySearchPage, type StorySearchQuery, type StoryHit, type SourceDocument, type Artwork, type Bookmark, type StoryHead, type StoryTurn,
  type TurnHeader, type StoryPage, type ThreadPage, type VolumeQuery, type ThreadQuery } from "../../domain/story.js";
import type { Edition, Manuscript } from "../../domain/story-state.js";
import { openVersionedDatabase } from "../core/schema-verify.js";

const BUSINESS = `
CREATE TABLE book(singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(json_valid(state)), progress TEXT NOT NULL CHECK(json_valid(progress)));
CREATE TABLE turns(sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, volume INTEGER NOT NULL,
  header TEXT NOT NULL CHECK(json_valid(header)), content TEXT NOT NULL CHECK(json_valid(content)),
  previous TEXT CHECK(previous IS NULL OR json_valid(previous)));
CREATE INDEX turns_in_volume ON turns(volume, sequence);
CREATE TABLE artwork(id TEXT PRIMARY KEY, kind TEXT NOT NULL, volume INTEGER NOT NULL,
  turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE, frame INTEGER NOT NULL, name TEXT NOT NULL,
  selected INTEGER NOT NULL, created TEXT NOT NULL, media TEXT NOT NULL, bytes BLOB NOT NULL, display TEXT CHECK(json_valid(display) OR display IS NULL));
CREATE INDEX artwork_source ON artwork(turn_id,frame);
`;
const SOURCES = "CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY, body TEXT NOT NULL CHECK(json_valid(body)));";
const ORIGINAL = "CREATE TABLE IF NOT EXISTS novel_source(singleton INTEGER PRIMARY KEY CHECK(singleton=1), body TEXT NOT NULL CHECK(json_valid(body)));";
const EXECUTION = `
CREATE TABLE requests(id TEXT PRIMARY KEY, kind TEXT NOT NULL, fingerprint TEXT NOT NULL,
  status TEXT NOT NULL, started TEXT NOT NULL, checkpoint TEXT, error TEXT);
CREATE INDEX active_requests ON requests(status);
`;

export function revisionConflict(): AppError {
  return new AppError(409, "STORY_VERSION_CONFLICT", "故事已经更新，请重新打开后再修改。");
}
export interface StoryImage {
  media: string;
  data: Buffer;
}
export type StoryRequest = {
  id: string; kind: string; fingerprint: string; status: "running" | "published" | "interrupted" | "failed" | "cancelled";
  started: string; checkpoint: string | null; error: string | null;
};

/** 正文和当时的世界在一个事务中提交。执行账仅用于幂等、中断恢复及排查。 */
export class StoryStore {
  private readonly db: Database.Database;
  private readonly execution: Database.Database;
  constructor(directory: string, create: boolean) {
    this.db = openVersionedDatabase(path.join(directory, "business.sqlite"), 4, BUSINESS + SOURCES + ORIGINAL, {
      3: db => db.exec(ORIGINAL),
      2: db => db.exec(SOURCES),
      1: db => db.exec("ALTER TABLE artwork ADD COLUMN display TEXT CHECK(json_valid(display) OR display IS NULL)"),
    },
      ["book", "turns", "artwork", "sources", "novel_source"], [], [
        { table: "novel_source", columns: ["singleton", "body"] },
        { table: "sources", columns: ["id", "body"] },
        { table: "book", columns: ["state", "progress", "revision"] },
        { table: "turns", columns: ["id", "header", "content", "previous"] },
        { table: "artwork", columns: ["id", "turn_id", "bytes", "display"] },
      ], { create }).db;
    try {
      this.execution = openVersionedDatabase(path.join(directory, "execution.sqlite"), 1, EXECUTION, {},
        ["requests"], [], [{ table: "requests", columns: ["id", "kind", "status", "checkpoint"] }], { create }).db;
    } catch (error) { this.db.close(); throw error; }
  }

  initialize(edition: Edition, first: StoryTurn, sources: SourceDocument[] = [], original?: Original): void {
    this.db.transaction(() => {
      this.db.prepare("INSERT INTO book VALUES(1,1,?,?)").run(JSON.stringify(edition.manuscript), JSON.stringify(edition.progress));
      for (const doc of sources) this.db.prepare("INSERT INTO sources VALUES(?,?)").run(doc.id, JSON.stringify(doc));
      if (original) this.db.prepare("INSERT INTO novel_source VALUES(1,?)").run(JSON.stringify(original));
      this.addTurn(first, null);
    })();
  }

  sources(): SourceDocument[] {
    return (this.db.prepare("SELECT body FROM sources ORDER BY rowid").pluck().all() as string[]).map(s => JSON.parse(s));
  }

  original(): Original {
    const raw = this.db.prepare("SELECT body FROM novel_source WHERE singleton=1").pluck().get() as string | undefined;
    if (!raw) throw new AppError(409, "STORY_IMPORT_MISSING", "原作事件记录缺失，已保留当前进度。");
    return JSON.parse(raw);
  }

  read(): Edition {
    const row = this.db.prepare("SELECT state,progress FROM book WHERE singleton=1").get() as { state: string; progress: string };
    return { manuscript: JSON.parse(row.state), progress: JSON.parse(row.progress) };
  }

  // 书架不需要正文、草稿或完整创作状态。
  readingPosition() {
    const row = this.db.prepare(`SELECT t.sequence, t.volume, json_extract(b.progress, '$.novel') AS novel
      FROM book b JOIN turns t ON t.id=json_extract(b.progress, '$.turnId') WHERE b.singleton=1`)
      .get() as { sequence: number; volume: number; novel: number } | undefined;
    return row && { sequence: row.sequence, volume: row.volume, novel: !!row.novel };
  }

  /** 进度保存与内容修订分开，避免一次翻页破坏已经发起的创作。 */
  saveProgress(progress: Bookmark, revision: number): void {
    const source = this.turn(progress.turnId);
    const target = source?.frames[progress.frame];
    if (!target || progress.offset >= target.text.length || /[\uDC00-\uDFFF]/u.test(target.text[progress.offset]!)) {
      throw new AppError(409, "STORY_BOOKMARK_INVALID", "这一页已失效，请重新打开故事。");
    }
    if (!this.db.prepare("UPDATE book SET progress=? WHERE singleton=1 AND revision=?")
      .run(JSON.stringify(progress), revision).changes) throw revisionConflict();
  }

  mutate<T>(revision: number, change: (edition: Edition) => T): T {
    return this.db.transaction(() => {
      const edition = this.read();
      if (edition.manuscript.head.revision !== revision) throw revisionConflict();
      const result = change(edition);
      edition.manuscript.head.revision = revision + 1;
      this.db.prepare("UPDATE book SET revision=?,state=?,progress=? WHERE singleton=1")
        .run(revision + 1, JSON.stringify(edition.manuscript), JSON.stringify(edition.progress));
      return result;
    })();
  }

  turn(id: string): StoryTurn | null {
    const raw = this.db.prepare("SELECT content FROM turns WHERE id=?").pluck().get(id) as string | undefined;
    return raw ? JSON.parse(raw) : null;
  }
  latest(): StoryTurn {
    return JSON.parse(this.db.prepare("SELECT content FROM turns ORDER BY sequence DESC LIMIT 1").pluck().get() as string);
  }
  turns(volume: number, limit: number): StoryTurn[] {
    return this.turnsBefore(volume, Number.MAX_SAFE_INTEGER, limit);
  }
  turnsBefore(volume: number, beforeSequence: number, limit: number): StoryTurn[] {
    const rows = this.db.prepare(
      "SELECT content FROM turns WHERE volume=? AND sequence<? ORDER BY sequence DESC LIMIT ?",
    ).pluck().all(volume, beforeSequence, limit) as string[];
    return rows.reverse().map(raw => JSON.parse(raw));
  }
  // 补页只核对作品版本和卷号，不把整份创作状态反序列化到应用层。
  checkPage(revision?: number, volume?: number) {
    if (revision !== undefined && !this.db.prepare("SELECT 1 FROM book WHERE singleton=1 AND revision=?").get(revision)) {
      throw revisionConflict();
    }
    if (volume !== undefined && !this.db.prepare(
      "SELECT 1 FROM book, json_each(state,'$.head.volumes') WHERE json_extract(value,'$.number')=? LIMIT 1",
    ).get(volume)) {
      throw new AppError(404, "STORY_VOLUME_NOT_FOUND", "找不到该卷。");
    }
  }

  // 先靠序号索引判断书签是否早于末页，不为恢复旧书签额外读取整页正文。
  readingPage(volume: number, turnId: string) {
    const saved = this.db.prepare(
      `SELECT sequence FROM turns WHERE volume=? AND id=? AND sequence < (
         SELECT sequence FROM turns WHERE volume=? ORDER BY sequence DESC LIMIT 1 OFFSET ?
       )`,
    ).pluck().get(volume, turnId, volume, storyPageSize - 1) as number | undefined;
    const page = this.turnPage(volume, saved === undefined ? {} : { after: saved - 1 });
    // 资料面板在末轮读完前使用该轮之前的世界，避免将整份前像读入内存。
    const world = this.db.prepare(
      "SELECT json_extract(previous,'$.head.world') FROM turns WHERE volume=? ORDER BY sequence DESC LIMIT 1",
    ).pluck().get(volume) as string | null | undefined;
    return { ...page, ...(world && { previousWorld: JSON.parse(world) as StoryHead["world"] }) };
  }

  // 只按卷内序号查相邻一页。是否还有另一侧正文用索引探测，不解析整卷。
  turnPage(volume: number, query: VolumeQuery = {}): StoryPage {
    const forward = query.after !== undefined;
    const boundary = query.after ?? query.before ?? Number.MAX_SAFE_INTEGER;
    const limit = query.limit ?? storyPageSize;
    const rows = this.db.prepare(
      `SELECT content FROM turns WHERE volume=? AND sequence${forward ? ">" : "<"}?
       ORDER BY sequence ${forward ? "ASC" : "DESC"} LIMIT ?`,
    ).pluck().all(volume, boundary, limit + 1) as string[];
    const more = rows.length > limit;
    if (more) rows.pop();
    if (!forward) rows.reverse();
    const items: StoryTurn[] = rows.map(raw => JSON.parse(raw));
    if (!items.length) return { items, nextBefore: null, nextAfter: null };
    const first = items[0]!.sequence, last = items.at(-1)!.sequence;
    const earlier = forward
      ? this.db.prepare("SELECT 1 FROM turns WHERE volume=? AND sequence<? LIMIT 1").get(volume, first) : more;
    const later = forward ? more : query.before !== undefined &&
      this.db.prepare("SELECT 1 FROM turns WHERE volume=? AND sequence>? LIMIT 1").get(volume, last);
    return { items, nextBefore: earlier ? first : null, nextAfter: later ? last : null };
  }

  threadPage({ before, person, limit = storyPageSize }: ThreadQuery): ThreadPage {
    const filter = person ? " AND EXISTS (SELECT 1 FROM json_each(header, '$.people') WHERE value=?)" : "";
    const rows = this.db.prepare(`SELECT header FROM turns WHERE sequence<?${filter} ORDER BY sequence DESC LIMIT ?`)
      .pluck().all(before ?? Number.MAX_SAFE_INTEGER, ...(person ? [person] : []), limit + 1) as string[];
    const more = rows.length > limit;
    if (more) rows.pop();
    const items: TurnHeader[] = rows.reverse().map(raw => JSON.parse(raw));
    return { items, nextBefore: more ? items[0]!.sequence : null };
  }

  searchPage({ before, keyword, volume, person, limit = storyPageSize }: StorySearchQuery): StorySearchPage {
    // 序号倒序遍历，每轮只取第一个匹配分镜。SQLite 单个 min 使同组列来自对应行。
    const filters = ["t.sequence < ?"];
    const params: (string | number)[] = [before];
    if (volume) { filters.push("t.volume = ?"); params.push(volume); }
    if (person) {
      filters.push("EXISTS (SELECT 1 FROM json_each(t.header, '$.people') WHERE value=?)");
      params.push(person);
    }
    if (keyword) {
      filters.push("(instr(lower(json_extract(f.value,'$.text')), lower(?)) OR instr(lower(json_extract(f.value,'$.speaker')), lower(?)))");
      params.push(keyword, keyword);
    }
    const rows = this.db.prepare(`SELECT t.id, t.volume, t.sequence, min(f.key) AS frame,
        coalesce(json_extract(f.value,'$.speaker'), '') AS speaker, json_extract(f.value,'$.text') AS excerpt
      FROM turns t CROSS JOIN json_each(t.content, '$.frames') f
      WHERE ${filters.join(" AND ")}
      GROUP BY t.sequence ORDER BY t.sequence DESC LIMIT ?`).all(...params, limit + 1) as StoryHit[];
    const more = rows.length > limit;
    if (more) rows.pop();
    const items = rows.map(row => ({ ...row, excerpt: storyExcerpt(row.excerpt, keyword) }));
    return { items, nextBefore: more ? items.at(-1)!.sequence : null };
  }

  headers(): TurnHeader[] {
    return (this.db.prepare("SELECT header FROM turns ORDER BY sequence").pluck().all() as string[]).map(raw => JSON.parse(raw));
  }

  /** 只取近期正文之前的玩家原话，不读前像、后台或世界书。默认当前卷，跨卷追溯时可按需回查至之前各卷。残句用空值遮掉旧索引。 */
  priorInputs(volume: number, before: number, options?: { crossVolume?: boolean }) {
    const volumeFilter = options?.crossVolume ? "volume<=?" : "volume=?";
    const limit = options?.crossVolume ? 160 : 96;
    return this.db.prepare(`SELECT sequence AS seq,
        CASE WHEN json_extract(content,'$.frames[0].speaker')='我'
          AND json_extract(content,'$.frames[0].text')=json_extract(content,'$.action')
          AND length(json_extract(content,'$.action')) BETWEEN 1 AND 360
          THEN json_extract(content,'$.action') ELSE '' END AS action
      FROM turns WHERE ${volumeFilter} AND sequence<? ORDER BY sequence DESC LIMIT ?`)
      .all(volume, before, limit) as Array<{ seq: number; action: string }>;
  }

  addTurn(turn: StoryTurn, previous: Manuscript | null): void {
    const { frames: _frames, action: _action, ...header } = turn;
    this.db.prepare("INSERT INTO turns VALUES(?,?,?,?,?,?)").run(turn.sequence, turn.id, turn.volume,
      JSON.stringify(header), JSON.stringify(turn), previous ? JSON.stringify(previous) : null);
  }
  previous(id: string): Manuscript | null {
    const raw = this.db.prepare("SELECT previous FROM turns WHERE id=?").pluck().get(id) as string | null;
    return raw ? JSON.parse(raw) : null;
  }
  /** 下一轮的前像即本轮末尾完整原稿（含世界、记忆与原作时间线）。 */
  manuscriptAtTurn(sequence: number): Manuscript {
    const raw = this.db.prepare("SELECT previous FROM turns WHERE sequence>? ORDER BY sequence LIMIT 1")
      .pluck().get(sequence) as string | undefined;
    return raw ? (JSON.parse(raw) as Manuscript) : this.read().manuscript;
  }
  /** 下一轮的前像即本轮末尾。回画旧事绝不借用未来人物与设定。 */
  atTurn(sequence: number): StoryHead {
    return this.manuscriptAtTurn(sequence).head;
  }
  removeTurn(id: string): void { this.db.prepare("DELETE FROM turns WHERE id=?").run(id); }

  /** 接管时保留用户确实看到的部分，未读后缀和依赖它的画面一起退出。 */
  truncate(turn: StoryTurn): void {
    const { frames, action: _action, ...header } = turn;
    const original = this.turn(turn.id);
    const firstUnseen = original?.frames[frames.length - 1]?.text === frames.at(-1)?.text
      ? frames.length : frames.length - 1;
    this.db.prepare("UPDATE turns SET header=?, content=? WHERE id=?")
      .run(JSON.stringify(header), JSON.stringify(turn), turn.id);
    this.db.prepare("DELETE FROM artwork WHERE turn_id=? AND frame>=?").run(turn.id, firstUnseen);
  }

  artwork(): Artwork[] {
    return this.db.prepare(`SELECT a.id,a.kind,a.volume,a.turn_id AS turnId,a.frame,a.name,a.selected,a.created,a.display,t.sequence
      FROM artwork a JOIN turns t ON t.id=a.turn_id WHERE a.kind NOT IN ('style','visual') ORDER BY a.rowid`).all().map(row => {
      const { display, ...item } = row as Omit<Artwork, "display"> & { display: string | null };
      return { ...item, selected: Boolean(item.selected), ...(display && { display: JSON.parse(display) }) };
    });
  }
  image(id: string): StoryImage | null {
    return (this.db.prepare("SELECT media, bytes AS data FROM artwork WHERE id=?").get(id) as StoryImage | undefined) ?? null;
  }
  /** 资料图绑定永久保留的开篇，删除或重画某段演出不影响用户独立存下的原图。 */
  visual(id: string, image?: StoryImage) {
    if (!image) { this.db.prepare("DELETE FROM artwork WHERE id=? AND kind='visual'").run(id); return; }
    this.db.prepare(`INSERT INTO artwork (id,kind,volume,turn_id,frame,name,selected,created,media,bytes)
      SELECT ?, 'visual', 1, id, -1, '', 0, '', ?, ? FROM turns ORDER BY sequence LIMIT 1`)
      .run(id, image.media, image.data);
  }
  /** 代表图独立于剧情画册与翻页进度，不会被场景重画替换。 */
  setStyleImage(id: string | null, image?: StoryImage): void {
    this.db.prepare("DELETE FROM artwork WHERE kind='style'").run();
    if (!id || !image) return;
    this.db.prepare(`INSERT INTO artwork (id,kind,volume,turn_id,frame,name,selected,created,media,bytes)
      SELECT ?, 'style', 1, id, -1, '', 0, '', ?, ? FROM turns ORDER BY sequence LIMIT 1`)
      .run(id, image.media, image.data);
  }

  insertImage(item: Artwork, image: StoryImage): void {
    if (item.kind === "scene") {
      this.db.prepare("DELETE FROM artwork WHERE kind='scene' AND turn_id=? AND frame=?").run(item.turnId, item.frame);
    }
    this.db.prepare("INSERT INTO artwork VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(item.id, item.kind, item.volume, item.turnId,
      item.frame, item.name, Number(item.selected), item.created, image.media, image.data, item.display ? JSON.stringify(item.display) : null);
  }
  asCover(item: Artwork): string {
    if (item.kind === "cover") return item.id;
    const id = randomUUID();
    this.db.prepare(`INSERT INTO artwork SELECT ?, 'cover', volume, turn_id, frame, name, 0, created, media, bytes, NULL
      FROM artwork WHERE id=?`).run(id, item.id);
    return id;
  }

  choosePortrait(art: Artwork): void {
    this.db.prepare("UPDATE artwork SET selected=(id=?) WHERE kind='portrait' AND name=?").run(art.id, art.name);
  }
  /** 自动画面不改变用户修订号。用提交时的最新封面意图判断迟到结果。 */
  publishImage(item: Artwork, image: StoryImage, applyCover: (book: Manuscript) => boolean, historical = false): boolean {
    return this.db.transaction(() => {
      const { manuscript } = this.read();
      const turn = this.turn(item.turnId);
      if (!turn || !turn.frames[item.frame] || (!historical && turn.sequence < manuscript.head.validFrom)) return false;
      this.insertImage(item, image);
      if (item.kind === "cover" && applyCover(manuscript)) {
        this.db.prepare("UPDATE book SET state=? WHERE singleton=1").run(JSON.stringify(manuscript));
      }
      return true;
    })();
  }

  request(id: string): StoryRequest | undefined {
    return this.execution.prepare("SELECT * FROM requests WHERE id=?").get(id) as StoryRequest | undefined;
  }
  start(id: string, kind: string, fingerprint: string, started: string): void {
    this.execution.prepare("INSERT INTO requests VALUES(?,?,?,'running',?,NULL,NULL)").run(id, kind, fingerprint, started);
  }
  checkpoint(id: string, content: string): void {
    this.execution.prepare("UPDATE requests SET checkpoint=? WHERE id=? AND status='running'").run(content, id);
  }
  settle(id: string, status: StoryRequest["status"], code?: string): void {
    this.execution.prepare(`UPDATE requests SET status=?,error=?,checkpoint=NULL WHERE id=? AND status='running'`)
      .run(status, code ?? null, id);
  }
  recover(): void {
    for (const { id } of this.execution.prepare("SELECT id FROM requests WHERE status='running'").all() as { id: string }[]) {
      const committed = this.turn(id) || this.db.prepare("SELECT 1 FROM artwork WHERE id=?").get(id);
      this.settle(id, committed ? "published" : "interrupted", committed ? undefined : "STORY_INTERRUPTED");
    }
  }
  interrupted(): boolean {
    return this.execution.prepare(`SELECT status FROM requests WHERE kind='turn' ORDER BY rowid DESC LIMIT 1`)
      .pluck().get() === "interrupted";
  }
  close(): void { try { this.execution.close(); } finally { this.db.close(); } }
}
