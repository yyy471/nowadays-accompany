import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  activeProject, newProjectTitle, personalProjectChoice, projectDecision, projectStepSummary, projectTransition,
  type LifeProject, type LifeProjectStep, type ProjectStatus, type ResultState, type StepKind
} from "../../domain/life-project.js";
import { threadMatches } from "../../domain/character-thread.js";
import { preferenceKey } from "../../domain/learned-preference.js";
import { webReadingCandidates } from "../../domain/web-reading.js";
import { readWebEvidenceProjection } from "../../storage/conversation/web-reading.js";
import { sha256 } from "../../storage/memory/evidence.js";
import { LifeProjectStore } from "../../storage/memory/life-project-store.js";
import { hasCognitionDelivery, isMobileExecution } from "../../storage/role/mobile-history.js";

type Progress = {
  projectId: string; expectedRevision: number; executionId: string; status: ProjectStatus; kind: StepKind;
  description: string; result: ResultState; question: string; reviewAt?: string
};
const cardMotivation = "设定中的兴趣，尚无进展依据";
const cardQuestion = "想从哪个小问题入手？";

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
      if (/^[\p{L}\d ]{2,24}$/u.test(title.trim())) this.seed(title.trim(), cardMotivation, cardQuestion, now);
    }
  }

  private supported(title: string, step: Pick<Progress, "result" | "description" | "executionId">, stepId?: string,
      newInterest = false) {
    const proof = { produced: "material_revision", observed: "accepted_reading", attempted: "workspace_result", planned: "note" }[step.result];
    const rows = this.db.prepare(`SELECT x.evidence_id id, x.source_id source, x.content_hash hash,
        coalesce(m.content,t.raw_response_json,t.adapted_result_json,t.error_json) body, c.tool_name tool,t.status success
      FROM experience_references x JOIN evidence_records e USING(evidence_id,role_id)
      LEFT JOIN messages m ON e.source_kind='message' AND m.message_id=x.source_id
        AND m.execution_id=e.execution_id AND m.window_id=e.window_id AND m.sender='assistant'
        AND m.status='completed' AND e.source_status='completed' AND m.deleted_at IS NULL
      LEFT JOIN tool_calls c ON e.source_kind='tool_result' AND c.tool_call_id=x.source_id AND c.execution_id=e.execution_id
      LEFT JOIN tool_results t USING(tool_call_id)
      WHERE x.role_id=? AND e.execution_id=? AND x.status='completed' AND x.scope_kind='autonomy'
        AND x.actor_id=x.role_id AND e.source_id=x.source_id
        AND (e.source_kind='message' OR e.source_kind='tool_result' AND e.source_status='success')
        AND EXISTS (SELECT 1 FROM autonomy_activities a JOIN windows w USING(window_id,role_id)
          JOIN execution_tasks et USING(task_id)
          WHERE a.role_id=x.role_id AND et.execution_id=e.execution_id AND et.relation IN ('initiates','continues')
            AND a.wake_id=x.scope_id AND a.window_id=e.window_id AND w.source='nowadays-autonomy')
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
      if (step.result === "planned") {
        if (r.tool || projectAction(title, r.body, "planned") !== step.description) return false;
        return newInterest ? newProjectTitle(r.body) === title : personalProjectChoice(r.body, step.description);
      }
      if (r.success !== "success" || !r.tool) return false;
      if (step.result === "attempted") return /workspace_(?:write|edit)$/u.test(r.tool) && relevant(r.body);
      return ["material", "app_material"].includes(r.tool) && (relevant(r.body) || (this.db.prepare(
        "SELECT files_json FROM material_revisions WHERE execution_id=? AND files_json NOT IN ('[]','{}')")
        .pluck().all(step.executionId) as string[]).some(relevant));
    }).map(r => r.id);
  }

  private committed(executionId: string) {
    // 执行已提交后才轮到活动收尾，不能把尚在收尾的有效原件漏掉。
    if (isMobileExecution(this.db, executionId) || hasCognitionDelivery(this.db, executionId)) return;
    return this.db.prepare(`SELECT r.digest,r.reason_code code FROM autonomy_records r JOIN executions x USING(execution_id,role_id)
      JOIN autonomy_activities a USING(activity_id,execution_id,role_id,window_id)
      JOIN windows w USING(window_id,role_id) JOIN autonomy_wakes wake USING(wake_id,activity_id,role_id)
      JOIN execution_tasks et ON et.task_id=a.task_id AND et.execution_id=x.execution_id
      JOIN tasks t ON t.task_id=a.task_id AND t.role_id=x.role_id
      WHERE r.role_id=? AND r.execution_id=? AND x.status='completed' AND w.source='nowadays-autonomy'
        AND (x.trigger_type='autonomous' AND et.relation IN ('initiates','continues')
          OR x.trigger_type='tool_result' AND t.origin='autonomous' AND et.relation='continues')
        AND a.wake_id NOT LIKE 'role-exchange:%' AND r.record_kind NOT IN ('peer_receipt','blank','operational')`)
      .get(this.roleId, executionId) as { digest: string; code: string } | undefined;
  }

  /** 摘要不单独建项。校验完原件和幂等性后，才在本次写入事务中释放卡片空位。 */
  private save(project: LifeProject | string, input: Omit<Progress, "projectId" | "expectedRevision">, now: string) {
    const title = typeof project === "string" ? project : project.title;
    const current = typeof project === "string" ? undefined : project;
    if (!projectTransition(current?.status ?? "seed", input.status, input.result, input.kind) ||
        this.store.recorded(input.executionId)) return;
    const decision = projectDecision(input.description)?.status;
    const changing = ["resumed", "paused", "abandoned", "reconsidered"].includes(input.status);
    if ((changing || input.kind === "decision") && decision !== input.status) return;
    if (changing && input.kind !== "decision" && (input.status !== "resumed" || input.result === "planned")) return;
    const ids = this.supported(title, input, undefined, !current);
    if (!ids.length) return;
    if (activeProject(input.status) && (!current || !activeProject(current.status)) && this.store.full()) {
      if (current && input.kind !== "decision") return;
      if (!this.store.releaseCardSeed(cardMotivation, cardQuestion)) return;
    }
    const p = current ?? this.store.seed(preferenceKey(title), title, "自己想探索的方向", "还有什么值得试试？", now);
    if (!p) throw new Error("LIFE_PROJECT_CAPACITY_CONFLICT");
    return this.store.append({ ...p, status: input.status, question: input.question.slice(0, 120), reviewAt: input.reviewAt ?? null },
      {
        id: randomUUID(), projectId: p.id, executionId: input.executionId, kind: input.kind, result: input.result,
        description: input.description.slice(0, 180), occurredAt: now, revision: p.revision + 1
      }, ids);
  }

  advance(input: Progress, now: string) {
    return this.db.transaction(() => {
      const p = this.store.list().find(row => row.id === input.projectId);
      if (!p || p.revision !== input.expectedRevision) return;
      const row = this.committed(input.executionId);
      if (!row || !input.description.trim() || projectAction(p.title, row.digest, input.result) !== input.description) return;
      return this.save(p, input, now);
    }).immediate();
  }

  /** 回执决定最高事实层级，摘要只能表明想法。一次执行最多推进一条。 */
  record(executionId: string, now: string) {
    return this.db.transaction(() => this.capture(executionId, now)).immediate();
  }

  private capture(executionId: string, now: string) {
    const row = this.committed(executionId);
    if (!row?.digest) return;
    const [kind, result] = row.code === "DRAFT_COMMITTED" ? ["draft", "produced"] as const :
      row.code === "READING_ACCEPTED" ? ["read", "observed"] as const :
        row.code === "ATTEMPT_VERIFIED" ? ["attempt", "attempted"] as const : ["thought", "planned"] as const;
    const projects = this.store.list();
    const p = projects.find(item => {
      const line = projectAction(item.title, row.digest, result);
      return line && (activeProject(item.status) || projectDecision(line) && (item.status === "blocked" || item.status === "paused"));
    });
    const reviewAt = new Date(Date.parse(now) + 21_600_000).toISOString();
    if (!p) {
      const title = newProjectTitle(row.digest);
      if (!title || projects.some(item => item.topic === preferenceKey(title))) return;
      const description = projectAction(title, row.digest, "planned");
      if (!description || description.length > 180) return;
      return this.save(title, { executionId, kind: "thought", result: "planned", status: "exploring",
        description, question: "还有什么值得试试？", reviewAt }, now);
    }
    const description = projectAction(p.title, row.digest, result);
    if (!description || description.length > 180) return;
    const decision = projectDecision(description)?.status;
    const nextQuestion = description.match(/[^。！？\n]{2,80}[？?]/u)?.[0];
    let status: ProjectStatus = p.status === "seed" || result === "planned" && p.status !== "working" ? "exploring" : "working";
    if (decision === "resumed" && (p.status === "blocked" || p.status === "paused" || p.status === "reconsidered")) status = "resumed";
    else if (result === "planned" && decision && decision !== "resumed") status = decision;
    else if (result === "attempted" && /卡住了|暂时无法继续/u.test(description)) status = "blocked";
    else if (p.status === "working" && result === "produced" && /(?:已定稿|决定收尾|最终稿已完成)/u.test(description)) status = "completed";
    const stepKind = status === "blocked" ? "blocked" : result === "planned" &&
      ["resumed", "paused", "abandoned", "reconsidered"].includes(status) ? "decision" :
      kind === "draft" && /改稿|修订/u.test(description) ? "revision" : kind;
    return this.save(p, {
      executionId, kind: stepKind, result, description, status,
      question: nextQuestion ?? "下次想核对或调整哪一点？", reviewAt
    }, now);
  }

  private verified(title: string, step: LifeProjectStep) {
    const record = this.db.prepare(`SELECT digest, (SELECT count(*) FROM experience_derivations
        WHERE target_kind='project_step' AND target_id=?) AS sources
      FROM autonomy_records r JOIN executions e USING(role_id,execution_id)
      WHERE r.role_id=? AND r.execution_id=? AND e.status='completed'`)
      .get(step.id, this.roleId, step.executionId) as { digest: string; sources: number } | undefined;
    return record && record.sources > 0 && projectAction(title, record.digest, step.result) === step.description &&
      this.supported(title, step, step.id).length === record.sources;
  }

  project(now: string, query?: string) {
    for (const p of this.store.list()) {
      if (query === undefined) {
        if (!activeProject(p.status) || p.reviewAt && p.reviewAt > now) continue;
      } else {
        if (!activeProject(p.status) && p.status !== "completed" && p.status !== "paused") continue;
        if (!threadMatches(p.title, query)) continue;
      }
      const last = this.store.last(p.id);
      if (last ? last.revision !== p.revision || !this.verified(p.title, last) : p.status !== "seed") continue;
      if (last?.kind === "decision" && projectDecision(last.description)?.status !== p.status) continue;
      if ((p.status === "paused" || p.status === "reconsidered") && last?.kind !== "decision") continue;
      // 只看最近一次行动。原件失效时不能跳过它，把更早的行动说成上一次。
      const prior = last?.result === "planned" ? this.store.last(p.id, "action") : undefined;
      if (prior && !this.verified(p.title, prior)) continue;
      return JSON.stringify({
        兴趣: p.title,
        ...(prior && { 此前行动: projectStepSummary(prior) }),
        上次: last ? projectStepSummary(last) : "只有兴趣，未证实行动",
        ...(last?.kind !== "decision" && !prior && { 缘由: p.motivation, 疑问: p.question })
      });
    }
  }
}
