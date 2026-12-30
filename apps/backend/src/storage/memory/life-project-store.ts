import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { preferenceKey } from "../../domain/learned-preference.js";
import { activeProject, type LifeProject, type LifeProjectStep } from "../../domain/life-project.js";
import { sha256 } from "./evidence.js";

export class LifeProjectStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) { }
  list() {
    return this.db.prepare(`SELECT project_id id,topic_key topic,title,motivation,status,next_question question,
      next_review_at reviewAt,revision FROM life_projects WHERE role_id=? ORDER BY updated_at,project_id`)
      .all(this.roleId) as LifeProject[];
  }
  full() { return this.list().filter(p => activeProject(p.status)).length >= 3; }
  recorded(executionId: string) {
    return !!this.db.prepare("SELECT 1 FROM life_project_steps WHERE role_id=? AND execution_id=?").get(this.roleId, executionId);
  }
  /** 计划也会沿用旧文件。只查本次实写的单元，按书名、条目标题或阶段标题认领主题，不采信作品中的台词。 */
  hasLocalDraft(executionId: string, title: string): boolean {
    const topic = preferenceKey(title);
    if (!topic) return false;
    const changed = this.db.prepare(`SELECT f.key file,s.digest,s.content,old.value previousDigest,prior.content previousContent
      FROM material_revisions r JOIN executions x USING(execution_id)
      JOIN autonomy_activities a USING(execution_id,role_id,window_id) JOIN windows w USING(window_id,role_id)
      JOIN material_revisions p ON p.project_id=r.project_id AND p.revision=r.revision-1 AND p.plan_json=r.plan_json
      JOIN json_each(CASE WHEN json_valid(r.files_json) THEN r.files_json END) f
      JOIN material_sources s ON s.digest=f.value
      LEFT JOIN json_each(CASE WHEN json_valid(p.files_json) THEN p.files_json END) old ON old.key=f.key
      LEFT JOIN material_sources prior ON prior.digest=old.value
      WHERE r.execution_id=? AND x.role_id=? AND x.status='completed' AND w.source='nowadays-autonomy'
        AND x.trigger_type IN ('autonomous','tool_result') AND a.wake_id NOT LIKE 'role-exchange:%'
        AND CASE WHEN json_valid(p.files_json) THEN json_type(p.files_json)='object' END
        AND (old.key IS NULL OR old.type='text' AND old.value<>f.value)
        AND CASE WHEN json_valid(r.plan_json) THEN json_extract(r.plan_json,'$.id')=r.project_id AND (
          EXISTS (SELECT 1 FROM json_each(r.plan_json,'$.worldbooks') WHERE f.key='nowadays-files/worldbooks/'||value||'.json')
          OR EXISTS (SELECT 1 FROM json_each(r.plan_json,'$.card.stages') WHERE f.key='stages/'||value||'.md')) END`);
    const matches = (value: unknown) => typeof value === "string" && preferenceKey(value).includes(topic);
    type Unit = { file: string; digest: string; content: string; previousDigest: string | null; previousContent: string | null };
    type Book = { name: string; entries: { title: string; content: string }[] };
    for (const { file, digest, content, previousDigest, previousContent } of changed.iterate(executionId, this.roleId) as Iterable<Unit>) {
      if (typeof content !== "string" || sha256(content) !== digest) continue;
      if (previousDigest !== null && (typeof previousContent !== "string" || sha256(previousContent) !== previousDigest)) continue;
      if (file.endsWith(".md")) {
        if (matches(/^#[ \t]+(.+)$/mu.exec(content)?.[1])) return true;
      } else {
        let book: Book, previous: Book["entries"];
        try {
          book = JSON.parse(content)?.book;
          previous = previousContent === null ? [] : JSON.parse(previousContent)?.book?.entries;
        } catch { continue; }
        if (!Array.isArray(book?.entries) || !Array.isArray(previous) ||
            previous.some(entry => typeof entry?.content !== "string")) continue;
        // 便携世界书没有稳定条目 ID，按原文比对，换序或仅修改另一条不能认作本条改稿。
        const oldTexts = new Set(previous.map(entry => entry.content.trim()));
        if (matches(book.name) || book.entries.some(entry => matches(entry?.title) &&
            typeof entry.content === "string" && entry.content.trim() && !oldTexts.has(entry.content.trim()))) return true;
      }
    }
    return false;
  }
  /** 只释放最后播种、仍能从角色卡重新生成的空候选。调用方在同一事务内写入已核验的步骤。 */
  releaseCardSeed(motivation: string, question: string) {
    return this.db.prepare(`DELETE FROM life_projects WHERE project_id=(
      SELECT p.project_id FROM life_projects p WHERE p.role_id=? AND p.status='seed' AND p.revision=1
        AND p.motivation=? AND p.next_question IN ('',?) AND (p.next_review_at IS NULL OR p.next_review_at=p.created_at)
        AND NOT EXISTS (SELECT 1 FROM life_project_steps s WHERE s.project_id=p.project_id)
      ORDER BY p.rowid DESC LIMIT 1)`).run(this.roleId, motivation, question).changes === 1;
  }
  seed(topic: string, title: string, motivation: string, question: string, now: string) {
    const existing = this.list().find(p => p.topic === topic);
    if (existing || this.full()) return existing;
    const id = randomUUID();
    this.db.prepare(`INSERT INTO life_projects VALUES (?,?,?,?,?,'seed',?,?,1,?,?)`)
      .run(id, this.roleId, topic, title, motivation, question, now, now, now);
    return this.list().find(p => p.id === id);
  }
  /** 本次回顾资料确实送达后才撤掉提示。迟到的确认不能抹掉后来一次改变主意的机会。 */
  considered(p: LifeProject, legacyCard: boolean) {
    this.db.prepare(`UPDATE life_projects SET next_review_at=NULL,next_question=?
      WHERE role_id=? AND project_id=? AND revision=? AND next_review_at IS ? AND next_question=?`)
      .run(legacyCard ? "" : p.question, this.roleId, p.id, p.revision, p.reviewAt, p.question);
  }
  last(id: string, filter: "all" | "action" = "all") {
    return this.db.prepare(`SELECT step_id id,project_id projectId,execution_id executionId,step_kind kind,description,
      result_state result,occurred_at occurredAt,revision FROM life_project_steps WHERE role_id=? AND project_id=?
      AND (?='all' OR result_state<>'planned') ORDER BY revision DESC LIMIT 1`)
      .get(this.roleId, id, filter) as LifeProjectStep | undefined;
  }
  append(p: LifeProject, s: LifeProjectStep, ids: string[]) {
    const changed = this.db.prepare(`UPDATE life_projects SET status=?,next_question=?,next_review_at=?,revision=revision+1,updated_at=?
      WHERE project_id=? AND role_id=? AND revision=?`)
      .run(p.status, p.question, p.reviewAt, s.occurredAt, p.id, this.roleId, p.revision);
    if (!changed.changes) throw new Error("LIFE_PROJECT_REVISION_CONFLICT");
    this.db.prepare(`INSERT INTO life_project_steps VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(s.id, p.id, this.roleId, s.executionId, s.kind, s.description, s.result, s.occurredAt, s.revision);
    for (const id of ids) this.db.prepare("INSERT INTO experience_derivations VALUES (?,'project_step',?)").run(id, s.id);
    return s;
  }
}
