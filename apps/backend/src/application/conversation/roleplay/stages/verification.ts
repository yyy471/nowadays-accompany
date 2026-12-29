import { maxStageEvidenceSequences, minimumStageEvents } from "../../../../domain/stage-evidence-contract.js";
import { stageRuleScope, type StageEvidenceMessage, type StageEvidenceRule } from "./evidence.js";
import { retracts, usableStageQuote } from "./evidence-source.js";
import { stageSources } from "./evidence-speech.js";
import {
  approvedProof, readStageAnswer, stageCriteria, stageSourceRanges, type StageActor, type StageProof, type StageQuote, type StageRejection,
} from "./verification-contract.js";

export interface StageProofScope {
  rules: readonly StageEvidenceRule[];
  /** 已送审规则决定可批准的边，完整出边只用于防止借用另一分支的证据。 */
  alternatives?: readonly StageEvidenceRule[];
  roleName?: string;
  /** 额外限制只作用于正证。多人现场用原始棒次核对受话人与在场资格。 */
  permitsEvidence?: (rule: StageEvidenceRule, item: StageQuote, span: Readonly<Span>) => boolean;
  messages: readonly StageEvidenceMessage[];
  freshAfterSequence: number;
  stageEnteredAfterSequence: number;
  anchorSequence: number;
  receipts: readonly { id: string; anchorSequence: number; tool: string; value: string }[];
}

/** 候选集与原文只来自本批送审材料。诊断保留序号和原因，绝不存模型转述或原文。 */
export interface ProofDiagnostic {
  modelApproved: boolean | null;
  modelRuleId: string | null;
  proposedEvidenceSequences: number[];
  hostSupported: boolean | null;
  rejectionCode: string | null;
  eventCount?: number;
  requiresReceipt?: boolean;
}

export type ProofDecision =
  | { approved: false; reason?: StageRejection }
  | { approved: true; ruleId: string; evidenceMessageIds: string[]; proof: StageProof };

interface Span {
  source: string;
  start: number;
  end: number;
}

function locate(text: string, quote: string, source: string, ranges: StageEvidenceMessage["visibleRanges"]):
    Span | "QUOTE_MISMATCH" | "AMBIGUOUS_QUOTE" {
  let match: Span | undefined;
  for (const [from, to] of ranges ?? [[0, text.length]]) {
    const start = text.indexOf(quote, from);
    if (start === -1 || start + quote.length > to) continue;
    const next = text.indexOf(quote, start + 1);
    if (match || (next >= 0 && next + quote.length <= to)) return "AMBIGUOUS_QUOTE";
    match = { source, start, end: start + quote.length };
  }
  return match ?? "QUOTE_MISMATCH";
}

/** 模型可按原义拆项，但不得自造、漏项或用另一条出边的条件顶替。 */
function triggerParts(rule: StageEvidenceRule, proof: StageProof): (StageActor | undefined)[] | null {
  // 只允许条件边界的引号、连接标点和空白差异。数字、否定、占位符及内部标点均保留。
  const edge = /^[\s，,。.;；、！？!?：“”‘’「」『』"'()（）]+|[\s，,。.;；、！？!?：“”‘’「」『』"'()（）]+$/gu;
  // 只统一相邻分句之间的连接标点。小数、数字分隔、引号和括号内部均按原文核验。
  const normalize = (value: string) => value.replace(edge, "").replace(/(?<![\d])\s*[，,；;、]\s*(?![\d])/gu, "，");
  const criteria = stageCriteria(rule);
  let remaining = normalize(rule.trigger);
  const parts: (StageActor | undefined)[] = [];
  for (const check of proof.criteriaChecks) {
    const part = normalize(check.criterion);
    if (check.criterionId) {
      const source = criteria.find(c => c.criterionId === check.criterionId);
      if (!source || normalize(rule.trigger.slice(source.start, source.end)) !== part ||
          normalize(rule.trigger.slice(source.start)) !== remaining) return null;
    }
    if (!part || !remaining.startsWith(part)) return null;
    if (check.speechAct && !part.includes(check.speechAct)) return null;
    // 按作者原句识别主语，模型不能将主语拆成两截以改变归属。
    const subject = namedSubject(remaining);
    const tail = remaining.slice(part.length);
    if (subject && subject !== namedSubject(part) ||
        /(?:不|未|没有|从未|不得|必须|至少|除非|禁止|不能|亲自|当面)$/u.test(part) && tail && !/^[，。]/u.test(tail) ||
        /[\p{Script=Latin}\d]$/u.test(part) && /^[\p{Script=Latin}\d]/u.test(tail) ||
        /\d$/u.test(part) && /^[.,]\d/u.test(tail)) return null;
    parts.push(subject);
    remaining = tail.replace(edge, "");
  }
  return !remaining ? parts : null;
}

function namedSubject(criterion: string): StageActor | undefined {
  const text = criterion.replace(/^(?:(?:并且?|而且|同时|随后|然后|且|及|由|当|若|在|如果|以及|and\b|then\b)\s*)+/iu, "");
  if (/^(?:角色(?!的|卡)|\{\{char\}\}(?!的)|(?:the )?character\b(?!['’]s))/iu.test(text)) return "role";
  if (/^(?:(?:用户|玩家|主角|\{\{user\}\})(?!的)|(?:the )?(?:user|player)\b(?!['’]s))/iu.test(text)) return "user";
  return undefined;
}

function actorMatches(item: StageQuote, turn: StageEvidenceMessage) {
  if (item.receiptId) return item.actor === "environment" && item.purpose === "direct_action" &&
    turn.sender === "assistant" && turn.status === "completed" && turn.channel === "scene";
  if (item.actor === "role") return turn.sender === "assistant" && turn.status === "completed";
  if (item.actor === "user") return turn.sender === "user" && item.purpose === "direct_action";
  return turn.sender === "user" && turn.channel === "scene" && item.purpose === "direct_action";
}

function containsRequired(actors: ReadonlySet<StageActor>, scope: StageEvidenceRule["actorScope"]) {
  return scope === "mutual" ? actors.has("user") && actors.has("role")
    : scope === undefined || actors.has(scope);
}

function checkProof(input: StageProofScope, rule: StageEvidenceRule, proof: StageProof):
    StageRejection | { ids: string[]; count: number } {
  if (proof.unresolvedContradiction || proof.excluded || (rule.exclude && proof.excluded !== false)) {
    return "UNRESOLVED_CONTRADICTION";
  }
  const parts = triggerParts(rule, proof);
  if (!parts) return "CRITERION_MISMATCH";
  for (const check of proof.criteriaChecks) {
    for (const clause of check.criterion.split(/[，,；;、。\n]/u)) {
      const actor = namedSubject(clause.trim());
      if (actor && !check.requiredActors.includes(actor)) return "ACTOR_MISMATCH";
    }
  }
  const covered = new Set<number>();
  const source = new Map(input.messages.map(turn => [turn.sequence, turn]));
  const originals = stageSources(input.messages, input.roleName, rule.trigger);
  const cited = new Set<string>();
  const used: Span[] = [];
  const scope = stageRuleScope(rule, input.alternatives ?? input.rules);
  const latest = Math.max(input.freshAfterSequence, input.stageEnteredAfterSequence);
  const freshText: string[] = [];
  const positives: StageQuote[] = [];
  let lastPositive = 0;
  let count = 0;
  for (const event of proof.events) {
    const actors = new Set<StageActor>();
    const conditions = proof.criteriaChecks.map(() => new Set<StageActor>());
    const isNew = event.relationToPrior === "new_event" && !event.contradictingSequences.length;
    if (event.contradictingSequences.some(seq => !source.has(seq))) return "INVALID_EVIDENCE_SEQUENCE";
    const spans: Span[] = [];
    for (const item of event.evidence) {
      const turn = source.get(item.sequence);
      if (!turn || item.sequence > input.anchorSequence) return "INVALID_EVIDENCE_SEQUENCE";
      const receipt = item.receiptId ? input.receipts.find(row => row.id === item.receiptId &&
        row.anchorSequence === item.sequence) : undefined;
      if (item.receiptId && !receipt) return "INVALID_EVIDENCE_SEQUENCE";
      const hostRange = item.sourceRangeId && stageSourceRanges(turn).find(r => r.sourceRangeId === item.sourceRangeId);
      if (item.sourceRangeId && (!hostRange || receipt)) return "QUOTE_MISMATCH";
      const located = receipt
        ? locate(receipt.value, item.quote, "receipt:" + receipt.id, undefined)
        : locate(turn.content, item.quote, turn.message_id, hostRange ? [[hostRange.start, hostRange.end]] : turn.visibleRanges);
      if (typeof located === "string") return located;
      if (item.criterionIndexes.some(index => !conditions[index])) return "CRITERION_MISMATCH";
      if (item.purpose === "contradiction") return "UNRESOLVED_CONTRADICTION";
      if (!isNew) continue;
      cited.add(turn.message_id);
      if (item.purpose === "background") continue;
      if (!actorMatches(item, turn) || input.permitsEvidence?.(rule, item, located) === false) return "ACTOR_MISMATCH";
      if (scope.inPerson && turn.channel !== "scene") return "CHANNEL_MISMATCH";
      if (item.sequence <= input.stageEnteredAfterSequence) return "STALE_EVIDENCE";
      if (item.criterionIndexes.some(index => !proof.criteriaChecks[index]!.requiredActors.includes(item.actor))) {
        return "ACTOR_MISMATCH";
      }
      // “你……”可以是当事人的一句回应。只在同事件同条件另有用户在先的直接原话时采纳，不能转作用户正证。
      const pairedResponse = item.actor === "role" && item.purpose === "response" && item.criterionIndexes.every(index =>
        parts[index] !== "role" && event.evidence.some(q => q.actor === "user" && q.purpose === "direct_action" &&
          q.sequence < item.sequence && q.criterionIndexes.includes(index)));
      if (!receipt) {
        const origin = originals.get(item.sequence)!;
        if (!usableStageQuote(turn, located, scope, { source: origin, roleName: input.roleName, pairedResponse,
          declarations: item.actor === "user" || item.actor === "role"
            ? item.criterionIndexes.map(i => proof.criteriaChecks[i]!) : [],
          stanceResponse: item.actor === "role" && item.purpose === "response" })) return "HOST_UNSUPPORTED";
        if (origin.corrections.some(c => c.by > item.sequence && c.start < located.end &&
            located.start < c.end)) return "UNRESOLVED_CONTRADICTION";
      }
      positives.push(item);
      if (used.some(span => span.source === located.source && located.start < span.end && span.start < located.end)) {
        return "EVIDENCE_OVERLAP";
      }
      spans.push(located);
      for (const index of item.criterionIndexes) conditions[index]!.add(item.actor);
      actors.add(item.actor);
      lastPositive = Math.max(lastPositive, item.sequence);
      if (item.sequence > latest) freshText.push(item.quote);
    }
    if (!isNew) continue;
    if (!spans.length) return "INSUFFICIENT_EVENTS";
    if (!containsRequired(actors, rule.actorScope)) return "ACTOR_MISMATCH";
    // 不同条件可由不同事件完成。同一条件要求的各方必须在本件事内齐全，不能拿另一件事的参与者来补。
    for (const [index, actual] of conditions.entries()) {
      if (!actual.size) continue;
      const subject = parts[index];
      if (subject && !actual.has(subject)) return "ACTOR_MISMATCH";
      if (proof.criteriaChecks[index]!.requiredActors.some(actor => !actual.has(actor))) return "ACTOR_MISMATCH";
      covered.add(index);
    }
    // 表态和行动均为核心正证，不能把一条旧答复配给两件新鲜的事。
    used.push(...spans);
    count++;
  }
  if (count < minimumStageEvents(rule)) return "INSUFFICIENT_EVENTS";
  // positives 只含已逐字核验、锚点匹配并计入门槛的正证。不能拿背景、旧提名或同场其他回执占位。
  if (proof.requiresReceipt && !positives.some(item => item.receiptId)) return "RECEIPT_REQUIRED";
  if (!freshText.length) return "STALE_EVIDENCE";
  if (!rule.actorScope && scope.bilateral && scope.involvesUser && scope.involvesRole &&
      !(positives.some(q => q.actor === "user") && positives.some(q => q.actor === "role"))) return "ACTOR_MISMATCH";
  if (covered.size !== proof.criteriaChecks.length) return "ACTOR_MISMATCH";
  if (scope.differentBranch(freshText.join("\n"))) return "BRANCH_MISMATCH";
  for (const turn of input.messages) {
    if (turn.sequence > lastPositive && retracts(turn, scope)) return "UNRESOLVED_CONTRADICTION";
  }
  if (cited.size > maxStageEvidenceSequences(rule)) return "INVALID_EVIDENCE_SEQUENCE";
  return { ids: [...cited], count };
}

/** 主线只走结构化契约，缺证时绝不退回仅序号的复核。 */
export function verifyStageProof(text: string, input: StageProofScope, trace?: ProofDiagnostic): ProofDecision | null {
  const reject = (code: StageRejection, retry = false): ProofDecision | null => {
    if (trace) {
      trace.rejectionCode = code;
      if (trace.modelApproved) trace.hostSupported = false;
    }
    return retry ? null : { approved: false };
  };
  const answer = readStageAnswer(text);
  if (!answer || typeof answer.approved !== "boolean") return reject("INVALID_JSON", true);
  if (trace) {
    trace.modelApproved = answer.approved;
    if (typeof answer.requiresReceipt === "boolean") trace.requiresReceipt = answer.requiresReceipt;
  }
  if (!answer.approved) return reject("MODEL_REJECTED");
  const rule = input.rules.find(r => r.ruleId === answer.ruleId);
  if (!rule) return reject("INVALID_PROOF", true);
  if (trace) trace.modelRuleId = rule.ruleId;
  const parsed = approvedProof.safeParse(answer);
  if (!parsed.success) return reject("INVALID_PROOF", true);
  const proof = parsed.data;
  const indexes = new Set(proof.events.flatMap(e => e.evidence.map(q => q.sequence)));
  if (trace) trace.proposedEvidenceSequences = [...indexes].slice(0, maxStageEvidenceSequences(rule));
  if (proof.evidenceSequences?.some(n => !indexes.has(n))) return reject("INVALID_EVIDENCE_SEQUENCE", true);
  const result = checkProof(input, rule, proof);
  if (typeof result === "string") {
    // 锚后待答消息存在于材料里，只能反证。模型乱填不存在的编号属于协议错误，可有界重试。
    const invalid = result === "INVALID_EVIDENCE_SEQUENCE" &&
      [...indexes].some(n => !input.messages.some(turn => turn.sequence === n));
    return reject(result, invalid);
  }
  if (trace) {
    trace.hostSupported = true;
    trace.rejectionCode = null;
    trace.eventCount = result.count;
  }
  return { approved: true, ruleId: rule.ruleId, evidenceMessageIds: result.ids, proof };
}
