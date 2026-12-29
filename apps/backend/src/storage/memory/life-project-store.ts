import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { activeProject, type LifeProject, type LifeProjectStep } from "../../domain/life-project.js";

export class LifeProjectStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) { }
  list() {
    return this.db.prepare(`SELECT project_id id,topic_key topic,title,motivation,status,next_question question,
      next_review_at reviewAt,revision FROM life_projects WHERE role_id=? ORDER BY updated_at,project_id`)
      .all(this.roleId) as LifeProject[];
  }
  full() { return this.list().filter(p => activeProject(p.status)).length >= 3; }
  seed(topic: string, title: string, motivation: string, question: string, now: string) {
    const existing = this.list().find(p => p.topic === topic);
    if (existing || this.full()) return existing;
    const id = randomUUID();
    this.db.prepare(`INSERT INTO life_projects VALUES (?,?,?,?,?,'seed',?,NULL,1,?,?)`)
      .run(id, this.roleId, topic, title, motivation, question, now, now);
    return this.list().find(p => p.id === id);
  }
  last(id: string) {
    return this.db.prepare(`SELECT step_id id,project_id projectId,execution_id executionId,step_kind kind,description,
      result_state result,occurred_at occurredAt,revision FROM life_project_steps WHERE role_id=? AND project_id=?
      ORDER BY revision DESC LIMIT 1`).get(this.roleId, id) as LifeProjectStep | undefined;
  }
  append(p: LifeProject, s: LifeProjectStep, ids: string[]) {
    if (this.db.prepare(`SELECT 1 FROM life_project_steps WHERE role_id=? AND execution_id=?`).get(this.roleId, s.executionId)) return;
    const changed = this.db.prepare(`UPDATE life_projects SET status=?,next_question=?,next_review_at=?,revision=revision+1,updated_at=?
      WHERE project_id=? AND role_id=? AND revision=?`)
      .run(p.status, p.question, p.reviewAt, s.occurredAt, p.id, this.roleId, p.revision);
    if (!changed.changes) return;
    this.db.prepare(`INSERT INTO life_project_steps VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(s.id, p.id, this.roleId, s.executionId, s.kind, s.description, s.result, s.occurredAt, s.revision);
    for (const id of ids) this.db.prepare("INSERT INTO experience_derivations VALUES (?,'project_step',?)").run(id, s.id);
    return s;
  }
}
