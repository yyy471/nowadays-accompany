import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { activeProject, projectTransition, type ProjectStatus, type ResultState, type StepKind } from "../../domain/life-project.js";
import { threadMatches } from "../../domain/character-thread.js";
import { preferenceKey } from "../../domain/learned-preference.js";
import { webReadingCandidates } from "../../domain/web-reading.js";
import { readWebEvidenceProjection } from "../../storage/conversation/web-reading.js";
import { sha256 } from "../../storage/memory/evidence.js";
import { LifeProjectStore } from "../../storage/memory/life-project-store.js";

type Progress = {
  projectId: string; expectedRevision: number; executionId: string; status: ProjectStatus; kind: StepKind;
  description: string; result: ResultState; question: string; reviewAt?: string
};

const actions: Record<ResultState, RegExp> = {
  observed: /阅读|读了|看了|看完|读完|读过|查阅|浏览|翻阅|研读|查了|看到|读到/u,
  produced: /写了|写出|起草|完成|做了|制作|画了|定稿|草稿|初稿|改稿|修订|写完/u,
  attempted: /试了|尝试|试着|动手|练习|卡住|做了|写了|修改|编辑/u,
  planned: /想|打算|计划|决定|考虑|感兴趣|重新开始|接着做|继续尝试|恢复练习|重新捡起/u,
};

// 摘要只提供候选句，进展等级必须另有同一项目、同次执行的原件支持。
function projectAction(title: string, digest: string, result: ResultState) {
  const topic = preferenceKey(title);
  return digest.match(/[^。！？!?；;，,\n]+[。！？!?；;]?/gu)?.map(s => s.trim()).find(s =>
    preferenceKey(s).includes(topic) && actions[result].test(s) &&
    !/[?？]|没|尚未|还未|仍未|暂未|从未|未(?:曾|动|开始|看|读|阅读|写|做|完成|尝试|碰)|并不|不曾|假如|如果|要是|(?:^|[，,\s])若|据说/u.test(s) &&
    (result === "planned" || !/想|打算|计划|准备|将要|明天再|以后再|希望/u.test(s)));
}

type Proof = { id: string; source: string; hash: string; body: string | null; tool: string | null; success: string | null };

export class LifeProjectService {
  private readonly store: LifeProjectStore;
  constructor(private readonly db: Database.Database, private readonly roleId: string) {
    this.store = new LifeProjectStore(db, roleId);
  }
  seed(title: string, motivation: string, question: string, now: string) {
    const topic = preferenceKey(title);
    if (!topic || title.length > 60 || !question.trim() || !motivation.trim()) return;
    return this.db.transaction(() => this.store.seed(topic, title, motivation.slice(0, 120), question.slice(0, 120), now)).immediate();
  }

  /** 只提取作者明列的兴趣名词。卡片和时间流逝都不产生项目步骤。 */
  fromCard(now: string) {
    if (this.store.full()) return;
    const raw = this.db.prepare("SELECT definition_text FROM roles WHERE role_id=?").pluck().get(this.roleId) as string;
    const interests = raw.split(/示例|例句|世界书|<START>/iu)[0]!.match(/^(?:个人)?(?:兴趣|爱好|兴趣爱好)[：:]\s*([^\n。]{2,80})/mu)?.[1];
    for (const title of interests?.split(/[、,，]/u) ?? []) {
      if (/^[\p{L}\d ]{2,24}$/u.test(title.trim())) this.seed(title.trim(), "设定中的兴趣，尚无进展依据", "想从哪个小问题入手？", now);
    }
  }

  private supported(title: string, step: Pick<Progress, "result" | "description" | "executionId">, stepId?: string) {
    const proof = { produced: "material_revision", observed: "accepted_reading", attempted: "workspace_result", planned: "note" }[step.result];
    const rows = this.db.prepare(`SELECT x.evidence_id id, x.source_id source, x.content_hash hash,
        coalesce(m.content,t.raw_response_json,t.adapted_result_json,t.error_json) body, c.tool_name tool,t.status success
      FROM experience_references x JOIN evidence_records e USING(evidence_id,role_id)
      LEFT JOIN messages m ON e.source_kind='message' AND m.message_id=x.source_id AND m.deleted_at IS NULL
      LEFT JOIN tool_calls c ON e.source_kind='tool_result' AND c.tool_call_id=x.source_id AND c.execution_id=e.execution_id
      LEFT JOIN tool_results t USING(tool_call_id)
      WHERE x.role_id=? AND e.execution_id=? AND x.status='completed' AND x.scope_kind='autonomy'
        AND CASE WHEN ? IS NULL THEN EXISTS (
          SELECT 1 FROM autonomy_evidence_policy a WHERE a.role_id=x.role_id AND a.execution_id=e.execution_id
            AND a.evidence_id=x.evidence_id AND a.proof_kind=? AND a.disposition IN ('priority','context_only'))
        ELSE EXISTS (SELECT 1 FROM experience_derivations d WHERE d.evidence_id=x.evidence_id
          AND d.target_kind='project_step' AND d.target_id=?) END`)
      .all(this.roleId, step.executionId, stepId ?? null, proof, stepId ?? null) as Proof[];
    const relevant = (text: string) => preferenceKey(text).includes(preferenceKey(title));
    return rows.filter(r => {
      if (step.result === "observed") {
        if (!r.source.startsWith("web-reading:")) return false;
        const projection = readWebEvidenceProjection(this.db, this.roleId, r.source);
        if (!projection || !webReadingCandidates(projection)?.fragments.some(f => relevant(f.text))) return false;
        const [model, tool] = JSON.parse(r.source.slice("web-reading:".length));
        const texts = this.db.prepare(`SELECT original_text FROM web_reading_deliveries WHERE role_id=? AND execution_id=?
          AND model_call_id=? AND tool_call_id=? AND accepted_at IS NOT NULL ORDER BY url,page_version,start_offset`)
          .pluck().all(this.roleId, step.executionId, model, tool);
        return texts.length && sha256(JSON.stringify(texts)) === r.hash;
      }
      if (!r.body || sha256(r.body) !== r.hash) return false;
      if (step.result === "planned") return !r.tool && r.body.includes(step.description);
      if (r.success !== "success" || !r.tool) return false;
      if (step.result === "attempted") return /workspace_(?:write|edit)$/u.test(r.tool) && relevant(r.body);
      return ["material", "app_material"].includes(r.tool) && (relevant(r.body) || (this.db.prepare(
        "SELECT files_json FROM material_revisions WHERE execution_id=? AND files_json NOT IN ('[]','{}')")
        .pluck().all(step.executionId) as string[]).some(relevant));
    }).map(r => r.id);
  }

  advance(input: Progress, now: string) {
    return this.db.transaction(() => {
      const p = this.store.list().find(row => row.id === input.projectId);
      if (!p || p.revision !== input.expectedRevision || !projectTransition(p.status, input.status, input.result, input.kind) ||
        activeProject(input.status) && !activeProject(p.status) && this.store.full()) return;
      const row = this.db.prepare(`SELECT r.digest,r.reason_code code FROM autonomy_records r JOIN executions x USING(execution_id,role_id)
        JOIN autonomy_activities a ON a.activity_id=r.activity_id
        WHERE r.role_id=? AND r.execution_id=? AND x.status='completed' AND a.wake_id NOT LIKE 'role-exchange:%'
        AND r.record_kind NOT IN ('peer_receipt','blank','operational')`)
        .get(this.roleId, input.executionId) as { digest: string; code: string } | undefined;
      if (!row || !input.description.trim() || projectAction(p.title, row.digest, input.result) !== input.description) return;
      const ids = this.supported(p.title, input);
      if (!ids.length) return;
      return this.store.append({ ...p, status: input.status, question: input.question.slice(0, 120), reviewAt: input.reviewAt ?? null },
        {
          id: randomUUID(), projectId: p.id, executionId: input.executionId, kind: input.kind, result: input.result,
          description: input.description.slice(0, 180), occurredAt: now, revision: p.revision + 1
        }, ids);
    }).immediate();
  }

  /** 回执决定最高事实层级，摘要只能表明想法。一次执行最多推进一条。 */
  record(executionId: string, now: string) {
    const row = this.db.prepare("SELECT digest,reason_code code FROM autonomy_records WHERE role_id=? AND execution_id=?")
      .get(this.roleId, executionId) as { digest: string; code: string } | undefined;
    if (!row?.digest) return;
    const [kind, result] = row.code === "DRAFT_COMMITTED" ? ["draft", "produced"] as const :
      row.code === "READING_ACCEPTED" ? ["read", "observed"] as const :
        row.code === "ATTEMPT_VERIFIED" ? ["attempt", "attempted"] as const : ["thought", "planned"] as const;
    const resume = /重新开始|接着做|继续尝试|恢复练习|重新捡起/u;
    let p = this.store.list().find(item => {
      const line = projectAction(item.title, row.digest, result);
      return line && (activeProject(item.status) || resume.test(line) && (item.status === "blocked" || item.status === "paused"));
    });
    if (!p) {
      const interest = /(?:^|[。！？\n])(?:我|自己)?(?:想(?:试试|学)([\p{L}]{2,14}?)(?=[。，！]|$)|对([\p{L}]{2,14}?)(?:很)?感兴趣)/u.exec(row.digest);
      const topic = interest?.[1] ?? interest?.[2];
      if (!topic) return;
      p = this.seed(topic, "自己想探索的方向", "还有什么值得试试？", now);
    }
    if (!p) return;
    const description = projectAction(p.title, row.digest, result);
    if (!description || description.length > 180) return;
    const resuming = resume.test(description);
    const nextQuestion = description.match(/[^。！？\n]{2,80}[？?]/u)?.[0];
    let status: ProjectStatus = p.status === "seed" || result === "planned" && p.status !== "working" ? "exploring" : "working";
    if (resuming && (p.status === "blocked" || p.status === "paused")) status = "resumed";
    else if (result === "planned" && /决定(?:暂时)?(?:先)?(?:暂停|搁置)/u.test(description)) status = "paused";
    else if (result === "planned" && /决定(?:放弃|不再继续)/u.test(description)) status = "abandoned";
    else if (result === "planned" && /决定重新考虑/u.test(description)) status = "reconsidered";
    else if (result === "attempted" && /卡住了|暂时无法继续/u.test(description)) status = "blocked";
    else if (p.status === "working" && result === "produced" && /(?:已定稿|决定收尾|最终稿已完成)/u.test(description)) status = "completed";
    const stepKind = status === "blocked" ? "blocked" : result === "planned" &&
      ["resumed", "paused", "abandoned", "reconsidered"].includes(status) ? "decision" :
      kind === "draft" && /改稿|修订/u.test(description) ? "revision" : kind;
    return this.advance({
      projectId: p.id, expectedRevision: p.revision, executionId, kind: stepKind, result, description, status,
      question: nextQuestion ?? "下次想核对或调整哪一点？", reviewAt: new Date(Date.parse(now) + 21_600_000).toISOString()
    }, now);
  }

  project(now: string, query?: string) {
    for (const p of this.store.list()) {
      if (!(activeProject(p.status) || query !== undefined && p.status === "completed") || (query === undefined ? p.reviewAt && p.reviewAt > now : !threadMatches(p.title, query))) continue;
      const last = this.store.last(p.id);
      if (last && (!projectAction(p.title, last.description, last.result) || !this.supported(p.title, last, last.id).length)) continue;
      if (last && !this.db.prepare(`SELECT 1 FROM experience_derivations d JOIN experience_references r USING(evidence_id)
        WHERE d.target_kind='project_step' AND d.target_id=? AND r.role_id=? AND r.scope_kind='autonomy'
        GROUP BY d.target_id HAVING min(r.status='completed')=1`).get(last.id, this.roleId)) continue;
      return JSON.stringify({
        兴趣: p.title, 缘由: p.motivation,
        上次: last ? {
          性质: ({ planned: "仅有念头", attempted: "尝试过", observed: "实际读过", produced: "留有草稿" })[last.result],
          摘记: last.result === "planned" ? "想继续了解" + p.title + "，没有已完成的行动依据" : last.description
        } : "只有兴趣，未证实行动", 疑问: p.question
      });
    }
  }
}
