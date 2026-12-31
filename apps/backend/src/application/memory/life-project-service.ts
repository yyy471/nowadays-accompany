import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  activeProject, newProjectTitle, personalProjectChoice, projectDecision, projectStepSummary, projectTransition,
  type LifeProject, type LifeProjectStep, type ProjectStatus, type ResultState, type StepKind
} from "../../domain/life-project.js";
import { threadMatches } from "../../domain/character-thread.js";
import { qualifiesObservation } from "../../domain/dialogue-fact-classifier.js";
import { preferenceKey } from "../../domain/learned-preference.js";
import { webReadingCandidates } from "../../domain/web-reading.js";
import { AutonomyRecordStore } from "../../storage/conversation/autonomy-record-store.js";
import { readWebEvidenceProjection } from "../../storage/conversation/web-reading.js";
import { sha256 } from "../../storage/memory/evidence.js";
import { LifeProjectStore } from "../../storage/memory/life-project-store.js";
import { hasCognitionDelivery, isMobileExecution } from "../../storage/role/mobile-history.js";

type Progress = {
  projectId: string; expectedRevision: number; executionId: string; status: ProjectStatus; kind: StepKind;
  description: string; result: ResultState; question: string; reviewAt?: string
};
const cardMotivation = "设定中的兴趣，尚无进展依据";
// 旧卡片候选没有回顾时间。只在第一次实际收到它时，去掉旧版自动生成的提问。
const legacyCardQuestion = "想从哪个小问题入手？";
const unusedCardSeed = (p: LifeProject) =>
  p.status === "seed" && p.revision === 1 && p.motivation === cardMotivation && p.question === legacyCardQuestion;

const actions: Record<ResultState, RegExp> = {
  observed: /阅读|读了|看了|看完|读完|读过|查阅|浏览|翻阅|研读|查了|看到|读到/u,
  produced: /写了|写出|起草|完成|做了|制作|画了|定稿|草稿|初稿|改稿|修订|写完/u,
  attempted: /试了|尝试|试着|动手|练习|卡住|做了|写了|修改|编辑/u,
  planned: /想|打算|计划|决定|考虑|感兴趣/u,
};

// 动作和结果分别核对。“没动手”否定动作，“动手后没做成”保留这次尝试。
const setback = /(?:卡住|失败|无法继续|(?:没(?:有)?|未)(?:能)?(?:成功|完成|继续|\p{L}?(?:成|完|好|出来?)))了?[。！!；;]?$/u;

// 摘要只提供候选句，进展等级必须另有同一项目、同次执行的原件支持。
function projectAction(title: string, digest: string, result: ResultState) {
  const topic = preferenceKey(title);
  const clauses = [...digest.matchAll(/[^。！？!?；;，,\n]+[。！？!?；;]?/gu)];
  for (const [i, clause] of clauses.entries()) {
    const line = clause[0].trim();
    if (!preferenceKey(line).includes(topic) || !actions[result].test(line)) continue;
    if (result === "planned") {
      const decision = projectDecision(line);
      // 放弃某次活动并不等于放弃整项兴趣。改变项目状态时要求对象完整一致。
      if (decision && preferenceKey(line.slice(decision.prefix.length + decision.marker.length)) !== topic) continue;
      if (personalProjectChoice(digest, line)) return line;
      continue;
    }
    const end = clause.index + clause[0].length;
    if (qualifiesObservation(digest.slice(0, end).replace(/\n/gu, "。"), digest.slice(end))) continue;
    const action = result === "attempted" ? line.replace(setback, "") : line;
    if (/[?？]|没|未|并不|不曾|(?:^|\s)若|想|决定|将要|希望|^(?:他|她|你|别人|对方|玩家)/u.test(action)) continue;
    // 否认动作本身会撤回前面的自述。失败只否定结果，不能据此抹掉实际尝试。
    if (/撤回|更正|收回|说错|当我没说|(?:没(?:有)?|未(?:曾)?|并非)(?:真的?|实际)?(?:动手|开始|试过|尝试|写过|读过|做过|看过)/u.test(digest.slice(end))) return;
    // 只接回紧跟动作、没有另起主语的结果。保存原文，不能拿另一件事的失败替它定性。
    const next = clauses[i + 1];
    if (result === "attempted" && next && !setback.test(line)) {
      const outcome = setback.exec(next[0].trim());
      if (outcome && /^(?:但是?|结果|还是|仍然?|又|却|暂时)*$/u.test(outcome.input.slice(0, outcome.index))) {
        return digest.slice(clause.index, next.index + next[0].length).trim();
      }
    }
    return line;
  }
}

function projectChange(from: ProjectStatus, result: ResultState, description: string): Pick<Progress, "status" | "kind"> {
  if (result === "planned") {
    const decision = projectDecision(description)?.status;
    if (decision && (decision !== "resumed" || ["paused", "blocked", "reconsidered"].includes(from))) {
      return { status: decision, kind: "decision" };
    }
    return { status: from === "working" ? "working" : "exploring", kind: "thought" };
  }
  if (result === "attempted" && setback.test(description)) return { status: "blocked", kind: "blocked" };
  const status = from === "seed" ? "exploring" : "working";
  if (result === "produced") {
    const final = from === "working" && /(?:已定稿|最终稿已完成)[。！!；;]?$/u.test(description);
    return { status: final ? "completed" : status, kind: /改稿|修订/u.test(description) ? "revision" : "draft" };
  }
  return { status, kind: result === "observed" ? "read" : "attempt" };
}

type Proof = { id: string; source: string; hash: string; body: string | null; tool: string | null; success: string | null };

export class LifeProjectService {
  private readonly store: LifeProjectStore;
  constructor(private readonly db: Database.Database, private readonly roleId: string) {
    this.store = new LifeProjectStore(db, roleId);
  }
  seed(title: string, motivation: string, question: string, now: string) {
    const topic = preferenceKey(title);
    if (!topic || title.length > 60 || !motivation.trim()) return;
    return this.db.transaction(() => this.store.seed(topic, title, motivation.slice(0, 120), question.slice(0, 120), now)).immediate();
  }

  /** 只提取作者明列的兴趣名词。卡片和时间流逝都不产生项目步骤。 */
  fromCard(now: string) {
    if (this.store.full()) return;
    const raw = this.db.prepare("SELECT definition_text FROM roles WHERE role_id=?").pluck().get(this.roleId) as string;
    const interests = raw.split(/示例|例句|世界书|<START>/iu)[0]!.match(/^(?:个人)?(?:兴趣|爱好|兴趣爱好)[：:]\s*([^\n。]{2,80})/mu)?.[1];
    for (const title of interests?.split(/[、,，]/u) ?? []) {
      if (/^[\p{L}\d ]{2,24}$/u.test(title.trim())) this.seed(title.trim(), cardMotivation, "", now);
    }
  }

  private supportedByNote(title: string, step: Pick<Progress, "result" | "description" | "executionId">, newInterest = false) {
    if (step.result !== "planned") return false;
    const row = this.committed(step.executionId);
    return !!row && projectAction(title, row.digest, "planned") === step.description &&
      (!newInterest || newProjectTitle(row.digest) === title) &&
      new AutonomyRecordStore(this.db, this.roleId).verifiedNote(step.executionId, row.digest);
  }

  private localDraft(title: string, step: Pick<Progress, "result" | "description" | "executionId">) {
    if (step.result !== "produced") return false;
    const row = this.committed(step.executionId);
    return row?.code === "DRAFT_COMMITTED" && projectAction(title, row.digest, "produced") === step.description &&
      this.store.hasLocalDraft(step.executionId, title);
  }

  /** 私记的来源就是本步的执行。转移和本机读回都不能为它拼接外部证据或提升行动等级。 */
  verifiedPrivateStep(title: string, step: Pick<LifeProjectStep, "id" | "executionId" | "kind" | "description" | "result" | "revision">) {
    if (!Number.isSafeInteger(step.revision) || step.revision < 2 || !step.description || step.description.length > 180) return false;
    const decision = projectDecision(step.description)?.status;
    if (step.kind === "decision") {
      if (!decision || step.revision === 2 && decision === "resumed") return false;
    } else if (step.kind !== "thought" || decision && decision !== "resumed") return false;
    return !this.db.prepare("SELECT 1 FROM experience_derivations WHERE target_kind='project_step' AND target_id=?")
      .get(step.id) && this.supportedByNote(title, step);
  }

  private supported(title: string, step: Pick<Progress, "result" | "description" | "executionId">,
      { stepId, newInterest = false, readDecision = false }: { stepId?: string; newInterest?: boolean; readDecision?: boolean } = {}) {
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
            AND a.evidence_id=x.evidence_id AND (a.proof_kind=? AND a.disposition IN ('priority','context_only')
              OR ? AND e.source_kind='message' AND a.reason_code='LEGACY_ACTIVITY'
                AND a.disposition IN ('review_required','normal')))
        ELSE EXISTS (SELECT 1 FROM experience_derivations d WHERE d.evidence_id=x.evidence_id
          AND d.target_kind='project_step' AND d.target_id=?) END`)
      .all(this.roleId, step.executionId, stepId ?? null, proof, Number(readDecision), stepId ?? null) as Proof[];
    // 内部工具不产生外部消息边。只在能够直接核验同次私记或实际增写的原稿时允许空边。
    if (stepId === undefined && !rows.length && (this.supportedByNote(title, step, newInterest) ||
        this.localDraft(title, step))) return [];
    const relevant = (text: string) => preferenceKey(text).includes(preferenceKey(title));
    const ids = rows.filter(r => {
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
    return ids.length ? ids : undefined;
  }

  private committed(executionId: string, readDecision = false) {
    // 执行已提交后才轮到活动收尾，不能把尚在收尾的有效原件漏掉。
    if (isMobileExecution(this.db, executionId) || hasCognitionDelivery(this.db, executionId)) return;
    return this.db.prepare(`SELECT r.digest,r.reason_code code FROM autonomy_records r JOIN executions x USING(execution_id,role_id)
      JOIN autonomy_activities a USING(activity_id,role_id,window_id)
      JOIN windows w USING(window_id,role_id) JOIN autonomy_wakes wake USING(wake_id,activity_id,role_id)
      JOIN execution_tasks et ON et.task_id=a.task_id AND et.execution_id=x.execution_id
      JOIN tasks t ON t.task_id=a.task_id AND t.role_id=x.role_id
      WHERE r.role_id=? AND r.execution_id=? AND (a.execution_id=x.execution_id OR ?)
        AND x.status='completed' AND w.source='nowadays-autonomy'
        AND (x.trigger_type='autonomous' AND et.relation IN ('initiates','continues')
          OR x.trigger_type='tool_result' AND t.origin='autonomous' AND et.relation='continues')
        AND a.wake_id NOT LIKE 'role-exchange:%' AND r.record_kind NOT IN ('peer_receipt','blank','operational','personal_scene')`)
      .get(this.roleId, executionId, Number(readDecision)) as { digest: string; code: string } | undefined;
  }

  /** 同次动手和随后改口各认各的来源。行动仍只记一次，决定只影响是否还想继续。 */
  private laterDecision(title: string, step: Pick<Progress, "executionId" | "description" | "result">, readDecision = false) {
    if (step.result === "planned") return;
    // 旧段只有在已核验同一步行动后才可回读伴随的改口，不进入新建、记忆整理或投递。
    const row = this.committed(step.executionId, readDecision);
    if (!row) return;
    const description = projectAction(title, row.digest, "planned");
    const status = description && projectDecision(description)?.status;
    if (!description || !status || status === "resumed" || row.digest.indexOf(description) <
        row.digest.indexOf(step.description) + step.description.length) return;
    const decision = { executionId: step.executionId, description, result: "planned", kind: "decision", status } as const;
    if (this.supported(title, decision, { readDecision })) return decision;
  }

  /** 摘要不单独建项。校验完原件和幂等性后，才在本次写入事务中释放卡片空位。 */
  private save(project: LifeProject | string, input: Omit<Progress, "projectId" | "expectedRevision">, now: string) {
    const title = typeof project === "string" ? project : project.title;
    const current = typeof project === "string" ? undefined : project;
    if (input.description.length > 180 || !projectTransition(current?.status ?? "seed", input.status, input.result, input.kind) ||
        this.store.recorded(input.executionId)) return;
    const ids = this.supported(title, input, { newInterest: !current });
    if (!ids) return;
    if (activeProject(input.status) && (!current || !activeProject(current.status)) && this.store.full()) {
      if (current && input.kind !== "decision") return;
      if (!this.store.releaseCardSeed(cardMotivation, legacyCardQuestion)) return;
    }
    const p = current ?? this.store.seed(preferenceKey(title), title, "自己想探索的方向", "", now);
    if (!p) throw new Error("LIFE_PROJECT_CAPACITY_CONFLICT");
    const later = this.laterDecision(title, input);
    const actionStatus = !ids.length && input.status === "completed" ? "working" : input.status;
    const status = later && projectTransition(p.status, later.status, later.result, later.kind) ? later.status : actionStatus;
    const reviewAt = activeProject(status) ? input.reviewAt ?? null : null;
    return this.store.append({ ...p, status, question: input.question.slice(0, 120), reviewAt },
      {
        id: randomUUID(), projectId: p.id, executionId: input.executionId, kind: input.kind, result: input.result,
        description: input.description, occurredAt: now, revision: p.revision + 1
      }, ids);
  }

  advance(input: Progress, now: string) {
    return this.db.transaction(() => {
      const p = this.store.list().find(row => row.id === input.projectId);
      if (!p || p.revision !== input.expectedRevision) return;
      const row = this.committed(input.executionId);
      if (!row || !input.description.trim() || projectAction(p.title, row.digest, input.result) !== input.description) return;
      const change = projectChange(p.status, input.result, input.description);
      if (input.status !== change.status || input.kind !== change.kind) return;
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
    const results: ResultState[] = row.code === "DRAFT_COMMITTED" ? ["produced", "planned"] :
      row.code === "READING_ACCEPTED" ? ["observed", "planned"] :
        row.code === "ATTEMPT_VERIFIED" ? ["attempted", "planned"] : ["planned"];
    const projects = this.store.list();
    const reviewAt = new Date(Date.parse(now) + 21_600_000).toISOString();
    for (const result of results) {
      for (const p of projects) {
        if (!activeProject(p.status) && (result !== "planned" || !["blocked", "paused"].includes(p.status))) continue;
        const description = projectAction(p.title, row.digest, result);
        if (!description) continue;
        const change = projectChange(p.status, result, description);
        if (!activeProject(p.status) && change.kind !== "decision") continue;
        const step = this.save(p, { executionId, ...change, result, description,
          question: unusedCardSeed(p) ? "" : p.question, reviewAt }, now);
        if (step) return step;
      }
    }
    const title = newProjectTitle(row.digest);
    if (!title || projects.some(item => item.topic === preferenceKey(title))) return;
    const description = projectAction(title, row.digest, "planned");
    if (!description) return;
    return this.save(title, { executionId, kind: "thought", result: "planned", status: "exploring",
      description, question: "", reviewAt }, now);
  }

  /** 回看和迁移均从宿主原件反查，不能从当前项目的状态倒推经历。 */
  verifiedStep(title: string, step: LifeProjectStep) {
    const record = this.db.prepare(`SELECT digest, (SELECT count(*) FROM experience_derivations
        WHERE target_kind='project_step' AND target_id=?) AS sources
      FROM autonomy_records r JOIN executions e USING(role_id,execution_id)
      WHERE r.role_id=? AND r.execution_id=? AND e.status='completed'`)
      .get(step.id, this.roleId, step.executionId) as { digest: string; sources: number } | undefined;
    if (!record) return false;
    if (!record.sources) return this.verifiedPrivateStep(title, step) ||
      (step.kind === "draft" || step.kind === "revision") && this.localDraft(title, step);
    return projectAction(title, record.digest, step.result) === step.description &&
      this.supported(title, step, { stepId: step.id })?.length === record.sources;
  }

  private pendingReview: LifeProject | undefined;
  private reviewed: LifeProject | undefined;

  /** 单聊按眼前话题回看。独处时，例行回顾可带入一个想法，专门安排的事情只带入相关经历。 */
  project(now: string, focus?: string | { intent: string; reflection: boolean }) {
    this.pendingReview = undefined;
    const direct = typeof focus === "string";
    const review = !direct && (!focus || focus.reflection);
    const query = direct ? focus : focus?.intent ?? "";
    // 自己作过选择的事优先于卡片里的兴趣，同级保留原顺序。
    const candidates = this.store.list().filter(p => {
      if (direct) return p.status !== "abandoned" && threadMatches(p.title, query);
      if (!activeProject(p.status) || p.reviewAt && p.reviewAt > now) return false;
      if (!review) return threadMatches(p.title, query);
      // 同一唤醒内的工具续轮只复核原来那一项，不能顺次列出所有兴趣。
      return this.reviewed ? p.id === this.reviewed.id && p.revision === this.reviewed.revision : !!p.reviewAt || unusedCardSeed(p);
    }).sort((a, b) => Number(a.status === "seed") - Number(b.status === "seed"));
    for (const p of candidates) {
      const last = this.store.last(p.id);
      if (last ? last.revision !== p.revision || !this.verifiedStep(p.title, last) : p.status !== "seed") continue;
      // 原件被撤销时也会标为 blocked。只有本人确实尝试过并遇阻才可回看。
      if (p.status === "blocked" && last?.kind !== "blocked") continue;
      if (last?.kind === "decision" && projectDecision(last.description)?.status !== p.status) continue;
      const combined = (p.status === "paused" || p.status === "reconsidered") && last?.kind !== "decision";
      const later = combined && last ? this.laterDecision(p.title, last, true) : undefined;
      if (combined && later?.status !== p.status) continue;
      // 只看最近一次行动。原件失效时不能跳过它，把更早的行动说成上一次。
      const prior = later ? last : last?.result === "planned" ? this.store.last(p.id, "action") : undefined;
      if (prior && prior !== last && !this.verifiedStep(p.title, prior)) continue;
      const latest = later ?? last;
      if (!direct && (p.reviewAt || unusedCardSeed(p))) this.pendingReview = p;
      return JSON.stringify({
        兴趣: p.title,
        ...(prior && { 此前行动: projectStepSummary(prior) }),
        ...(!prior && latest?.kind === "decision" && { 行动依据: "只记下了决定，是否动手、是否有成品都未证实" }),
        上次: latest ? projectStepSummary(latest) : "只有兴趣，未证实行动"
      });
    }
  }

  accepted() {
    if (!this.pendingReview) return;
    this.store.considered(this.pendingReview, unusedCardSeed(this.pendingReview));
    this.reviewed = this.pendingReview;
    this.pendingReview = undefined;
  }
}
