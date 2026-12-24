import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import { builtinWritingStyles, systemWritingId, type StyleCollection, type WritingEdit } from "../../domain/writing-style.js";
import type { ImportReference, Original } from "../../domain/novel-events.js";
import type { ResumeInfo } from "../../domain/writing-workshop.js";

const styles = "writing:styles";
const draft = "writing:attached";
const pending = "writing:pending:";
const job = "writing:job:";
const unavailable = () => new AppError(409, "STORY_IMPORT_MISSING", "提取预览已经失效，请重新打开原草稿或提取。");
type Source = { ref: ImportReference; original: Original };

/** 与故事项目同库。未采纳的提取只做临时预览，已采纳的材料不参与预览轮换。 */
export class WritingStore {
  constructor(private readonly db: Database.Database) {}

  private read<T>(key: string): T | undefined {
    const value = this.db.prepare("SELECT value FROM app_meta WHERE key=?").pluck().get(key) as string | undefined;
    return value ? JSON.parse(value) : undefined;
  }
  private save(key: string, value: unknown) {
    this.db.prepare("INSERT INTO app_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(key, JSON.stringify(value));
  }
  private remove(key: string) { this.db.prepare("DELETE FROM app_meta WHERE key=?").run(key); }

  list(): StyleCollection {
    const data = this.read<StyleCollection>(styles) ?? { revision: 0, cards: [] };
    return { revision: data.revision, cards: [...structuredClone(builtinWritingStyles), ...data.cards] };
  }
  edit(input: WritingEdit): StyleCollection {
    return this.db.transaction(() => {
      const data = this.read<StyleCollection>(styles) ?? { revision: 0, cards: [] };
      if (input.revision !== data.revision) throw new AppError(409, "WRITING_VERSION_CONFLICT", "文风库已经更新，请保留草稿并重新加载。");
      const cards = new Map(data.cards.map(c => [c.id, c]));
      if (input.action === "remove") {
        if (!cards.delete(input.id)) throw new AppError(404, "WRITING_STYLE_MISSING", "找不到这份个人文风。");
      } else {
        for (const card of input.cards) {
          if (systemWritingId(card.id)) {
            throw new AppError(400, "WRITING_BUILTIN", "系统文风只读，请另存副本。");
          }
          cards.set(card.id, card);
        }
      }
      if (cards.size > 120) throw new AppError(409, "WRITING_LIMIT", "个人文风库已达 120 份。");
      this.save(styles, { cards: [...cards.values()], revision: data.revision + 1 });
      return this.list();
    })();
  }

  resume(hash: string): ResumeInfo | undefined {
    const key = this.db.prepare("SELECT key FROM app_meta WHERE key GLOB 'writing:job:*' AND value=? ORDER BY rowid DESC LIMIT 1")
      .pluck().get(JSON.stringify(hash)) as string | undefined;
    if (!key) return undefined;
    const id = key.slice(job.length);
    const prefix = "writing:step:" + id + ":";
    const count = this.db.prepare("SELECT count(*) FROM app_meta WHERE key GLOB ?").pluck().get(prefix + "*") as number;
    if (!count) return undefined;
    const ready = !!this.db.prepare("SELECT 1 FROM app_meta WHERE key=?").get(prefix + "final");
    return { id, completed: count - Number(ready), ready };
  }
  reserve(id: string, hash: string) {
    this.db.transaction(() => {
      const previous = this.read<string>(job + id);
      if (previous && previous !== hash) throw new AppError(409, "STORY_REQUEST_CONFLICT", "提取范围或内容已经变化，请重新开始。");
      if (previous) return;
      if (this.db.prepare("SELECT 1 FROM story_calls WHERE owner_id=? LIMIT 1").get("writing:" + id)) {
        throw new AppError(409, "STORY_IMPORT_EXPIRED", "这次提取的缓存已经清除。请重新确认范围和调用次数。");
      }
      this.save(job + id, hash);
      const expired = this.db.prepare("SELECT key FROM app_meta WHERE key GLOB 'writing:job:*' ORDER BY rowid DESC LIMIT -1 OFFSET 8").pluck().all() as string[];
      for (const key of expired) this.discard(key.slice(job.length));
    })();
  }
  discard(id: string) {
    this.db.prepare("DELETE FROM app_meta WHERE key GLOB ? OR key IN (?,?)").run("writing:step:" + id + ":*", job + id, pending + id);
  }
  step(id: string, name: string, value?: string) {
    const key = "writing:step:" + id + ":" + name;
    if (value === undefined) return this.read<string>(key);
    this.save(key, value);
    return value;
  }
  preview(source: Source) {
    this.save(pending + source.ref.id, source);
  }
  attached(ref: ImportReference): Original {
    const current = this.read<Source>(draft);
    if (!current || current.ref.id !== ref.id) throw unavailable();
    return current.original;
  }
  /** 调用方持有项目修订检查和事务。只有显式采纳的方案可以附着。 */
  attach(ref: ImportReference | undefined) {
    if (!ref) { this.remove(draft); return; }
    const existing = this.read<Source>(draft);
    const selected = existing?.ref.id === ref.id ? existing : this.read<Source>(pending + ref.id);
    if (!selected || JSON.stringify(selected.ref) !== JSON.stringify(ref)) throw unavailable();
    if (existing !== selected) {
      this.save(draft, selected);
      this.discard(ref.id);
    }
  }
}
