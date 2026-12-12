import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { AppError } from "../domain/errors.js";
import { parseNowadaysStageCardSet } from "../domain/stage-card.js";
import { roleModuleManifestSchema } from "../application/transfer/role-module-import-format.js";
import { readAuthoredMaterials } from "../application/transfer/role-module-author-reader.js";
import { validateWorldbookImages } from "../application/media/worldbook-images.js";
import { assemble, checkUnit, projectPaths, projectSchema, type Project } from "./authoring.js";
import type { MaterialReview } from "./material-review.js";

interface Row {
  project_id: string;
  revision: number;
  plan_json: string;
  files_json: string;
  release_digest: string | null;
  review_json: string;
}
function digest(value: string) { return createHash("sha256").update(value).digest("hex"); }
type UnitIndex = Record<string, string>;

function snapshot(row: Row) {
  return { project: projectSchema.parse(JSON.parse(row.plan_json)), revision: row.revision,
    index: JSON.parse(row.files_json) as UnitIndex, release: row.release_digest,
    review: JSON.parse(row.review_json) as MaterialReview };
}
type Draft = ReturnType<typeof snapshot>;

/** 续行不依赖上一段工具回执是否仍在上下文。只定位本任务实际写过的最近一稿。 */
export function materialTaskDraft(db: Database.Database, taskId: string) {
  return db.prepare(`SELECT project_id AS id, revision,
      json_extract(plan_json,'$.card.type') AS cardType, json_extract(review_json,'$.verdict.pass') AS approved
    FROM material_revisions WHERE execution_id IN
      (SELECT execution_id FROM execution_tasks WHERE task_id=? AND relation IN ('initiates','continues'))
    ORDER BY rowid DESC LIMIT 1`).get(taskId) as
    { id: string; revision: number; cardType: string | null; approved: number | null } | undefined;
}

/** 实例只绑定当前角色库，原文按摘要去重，改稿始终追加新修订。 */
export class MaterialStore {
  constructor(private readonly db: Database.Database, private readonly original: string) {}

  list() {
    return this.db.prepare(`SELECT project_id AS id,MAX(revision) AS revision,
      MAX(CASE WHEN release_digest IS NOT NULL THEN revision END) AS published
      FROM material_revisions GROUP BY project_id ORDER BY MAX(created_at) DESC LIMIT 100`).all();
  }

  releases() {
    const rows = this.db.prepare(`SELECT plan_json, revision, release_digest FROM material_revisions
      WHERE release_digest IS NOT NULL ORDER BY created_at DESC`).all() as Row[];
    return rows.map(row => {
      const p = projectSchema.parse(JSON.parse(row.plan_json));
      return { id: p.id, revision: row.revision, release: p.revision, digest: row.release_digest!,
        name: p.card?.name ?? p.id, stages: p.card?.stages.length ?? 0, books: p.worldbooks, files: projectPaths(p) };
    });
  }

  private current(id: string) {
    return this.db.prepare("SELECT * FROM material_revisions WHERE project_id=? ORDER BY revision DESC LIMIT 1")
      .get(id) as Row | undefined;
  }

  read(id: string, revision?: number) {
    const row = revision === undefined ? this.current(id) :
      this.db.prepare("SELECT * FROM material_revisions WHERE project_id=? AND revision=?").get(id, revision) as Row | undefined;
    if (!row) throw new AppError(404, "MATERIAL_NOT_FOUND", "找不到作品或稿次");
    return snapshot(row);
  }

  text(draft: Draft, file: string) {
    const key = draft.index[file];
    if (!key || !projectPaths(draft.project).includes(file)) throw new AppError(404, "MATERIAL_UNIT_MISSING", "找不到这个单元");
    return this.source(key);
  }

  private source(key: string) {
    const row = this.db.prepare("SELECT content FROM material_sources WHERE digest=?").get(key) as { content: string } | undefined;
    if (!row || digest(row.content) !== key) throw new AppError(409, "MATERIAL_CONTENT_CHANGED", "原文校验失败");
    return row.content;
  }

  private guard(id: string, revision: number) {
    const current = this.current(id);
    if ((current?.revision ?? 0) !== revision) throw new AppError(409, "MATERIAL_REVISION_CONFLICT",
      "作品已更新，请先读最新修订", { currentRevision: current?.revision ?? 0 });
    return current && snapshot(current);
  }

  private append(project: Project, revision: number, index: UnitIndex, executionId: string, review: MaterialReview) {
    this.db.prepare(`INSERT INTO material_revisions(project_id,revision,plan_json,files_json,execution_id,created_at,review_json)
      VALUES(?,?,?,?,?,?,?)`).run(project.id, revision + 1, JSON.stringify(project), JSON.stringify(index),
        executionId, new Date().toISOString(), JSON.stringify(review));
    return { id: project.id, revision: revision + 1, pending: projectPaths(project).filter(file => !index[file]) };
  }

  /** 模型请求不持有数据库事务。回包时再次核对作品、稿次与先前的审稿进度。 */
  recordReview(id: string, revision: number, prior: MaterialReview, review: MaterialReview) {
    this.db.transaction(() => {
      this.guard(id, revision);
      const result = this.db.prepare(`UPDATE material_revisions SET review_json=? WHERE project_id=? AND revision=?
        AND review_json=? AND release_digest IS NULL`).run(JSON.stringify(review), id, revision, JSON.stringify(prior));
      if (!result.changes) throw new AppError(409, "MATERIAL_REVISION_CONFLICT", "审稿进度已改变，请读回当前稿次");
    }).immediate();
  }

  plan(raw: unknown, revision: number, executionId: string, brief?: string) {
    const project = projectSchema.parse(raw);
    return this.db.transaction(() => {
      const old = this.guard(project.id, revision);
      if (old && project.revision < old.project.revision + Number(!!old.release))
        throw new AppError(409, "MATERIAL_RELEASE_CONFLICT", "请递增作品的发行号后继续改稿");
      const index = Object.fromEntries(Object.entries(old?.index ?? {}).filter(([file]) => projectPaths(project).includes(file)));
      const direction = project.card ? brief ?? old?.review.brief : undefined;
      return this.append(project, revision, index, executionId, direction ? { brief: direction } : {});
    }).immediate();
  }

  write(id: string, revision: number, file: string, value: string, executionId: string, find?: string) {
    return this.db.transaction(() => {
      const old = this.guard(id, revision);
      if (!old || old.release) throw new AppError(409, "MATERIAL_PLAN_REQUIRED", "请先保存计划，已发行作品需增加发行号");
      let text = value;
      if (find !== undefined) {
        const original = this.text(old, file);
        const start = original.indexOf(find);
        if (!find || start < 0 || start !== original.lastIndexOf(find))
          throw new AppError(409, "MATERIAL_AMBIGUOUS_EDIT", "片段未找到或出现多次，请提供唯一原文");
        text = original.slice(0, start) + value + original.slice(start + find.length);
      }
      // 可以定位行号的原稿问题保留为退修稿。结构无法解析的文件仍拒绝保存。
      let issues: string[] | undefined;
      try {
        checkUnit(old.project, file, text, this.original);
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== "MATERIAL_RELATIONSHIP_INVALID") throw error;
        const details = error.details as { issues: { line: number; message: string }[] };
        issues = details.issues.map(item => "第" + item.line + "行 " + item.message);
      }
      const key = digest(text);
      this.db.prepare("INSERT OR IGNORE INTO material_sources(digest,content) VALUES(?,?)").run(key, text);
      const review: MaterialReview = { ...old.review };
      if (old.index[file] !== key) {
        delete review.stages?.[file];
        delete review.collection;
        delete review.trials;
        delete review.transitions;
        delete review.verdict;
        delete review.approvedDigest;
      }
      if (issues) review.stages = { ...review.stages, [file]: { pass: false, issues } };
      return this.append(old.project, revision, { ...old.index, [file]: key }, executionId, review);
    }).immediate();
  }

  compile(id: string, revision: number, mode: "check" | "published") {
    const draft = this.read(id, revision);
    const project = draft.project;
    // 保存发行时的成品，升级后的组装器不能改变用户已经预览或取走的文件。
    if (mode === "published") {
      if (!draft.release) throw new AppError(409, "MATERIAL_NOT_READY", "请先检查并发行本稿");
      const index = JSON.parse(this.source(draft.release)) as [string, string][];
      const files = new Map(index.map(([file, key]) => [file, this.source(key)]));
      const manifest = roleModuleManifestSchema.parse(JSON.parse(files.get("nowadays-files/manifest.json")!));
      const card = project.card ? parseNowadaysStageCardSet(JSON.parse(files.get("nowadays-files/card/card.json")!)) : undefined;
      return { project, manifest, files, card, warnings: [], digest: draft.release };
    }
    const sources = new Map(projectPaths(project).map(file => [file, this.text(draft, file)]));
    const result = assemble(project, sources, this.original);
    const index = JSON.stringify([...result.files].map(([file, text]) => [file, digest(text)]));
    const hash = digest(index);
    if (draft.release && hash !== draft.release)
      throw new AppError(409, "MATERIAL_NOT_READY", "请先重新检查并发行本稿");
    return { ...result, project, digest: hash };
  }

  async publish(id: string, revision: number, checkDispatch?: () => void) {
    const result = this.compile(id, revision, "check");
    const { project, digest: hash } = result;
    // 只读回读实际交付的字节，不创建角色、工作目录、模板或应用凭据。
    const { books } = readAuthoredMaterials(result.files);
    await validateWorldbookImages(books);
    checkDispatch?.();
    this.db.transaction(() => {
      const live = this.guard(id, revision);
      if (project.card && !live?.release && (live?.review.approvedDigest !== hash || !live.review.verdict?.pass))
        throw new AppError(409, "MATERIAL_REVIEW_REQUIRED", "本稿需完成逐卡复审、整卡复核与试演后才能发行");
      const save = this.db.prepare("INSERT OR IGNORE INTO material_sources(digest,content) VALUES(?,?)");
      const index = JSON.stringify([...result.files].map(([file, text]) => [file, digest(text)]));
      for (const text of result.files.values()) save.run(digest(text), text);
      save.run(hash, index);
      this.db.prepare("UPDATE material_revisions SET release_digest=? WHERE project_id=? AND revision=?")
        .run(hash, id, revision);
    }).immediate();
    return result;
  }
}
