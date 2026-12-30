import { z } from "zod";
import type { SceneLedgerPatch } from "../../../../domain/scene-ledger.js";
import {
  agreementSchema, changeSchema, extractedPatch, fieldGroups, goalEventSchema, legacyGoalSchema,
  type DiagnosticField, type ExtractionMetrics, type GoalEvent, type SceneChange, type SceneExtractionInput, type SceneExtractionResult,
} from "./contract.js";
import { beforeRelocation, confirmedReleases, evidenceSpan, finalContactAction, indexEvidence, validEvidence } from "./evidence.js";
import { projectGoals } from "./goals.js";
import { selectHeldItem } from "./handoff.js";
import { extractionSourcePlan } from "./prompt.js";
import { omittedRisks, sentQuote, windowEvidence, type ExtractionSourcePlan } from "./source-plan.js";
import { agreementText } from "../../../../domain/scene-agreement.js";

// 最外层拒绝多余键。两个区块单独检查类型与容量，避免一处失误吞掉另一组有效证据。
const response = z.strictObject({ changes: z.unknown().optional(), goals: z.unknown().optional(), agreement: z.unknown().optional() })
  .refine(r => r.changes !== undefined || r.goals !== undefined || r.agreement !== undefined);
const changes = z.array(z.unknown()).max(12).default([]);
const goals = z.array(z.unknown()).max(4).default([]);
const orderedFields = new Set<SceneChange["field"]>(["action", "position", "mood", "spatialRelations", "location", "subLocation", "attire", "npcArrive", "npcLeave"]);

/** 交出和持有更新同一个位置。人物之间、同一人物不同字段之间可以独立采信。 */
function changeKey({ field, source, name, value }: SceneChange): string {
  switch (field) {
    case "position": case "action": case "holding": case "release": case "mood":
      return (source === "R1" ? "role:" : "protagonist:") + (field === "release" ? "holding" : field);
    case "attire": return "role:attire";
    case "npcArrive": case "npcLeave": return "npcStatus:" + name;
    case "appearance": case "clothing": return field + ":" + name;
    case "note": return field + ":" + value;
    default: return field;
  }
}

// 一次性结束/瞬时动作即便模型误标 ongoing:true，也不应作为持续动作带入下一轮。
const endedOrInstantAction = /(?:松开|松手|放开|放手|撒开|撒手|抽回|抽出|收回|收手|移开|挪开|放下|搁下|收起|合上|关上|停下|停止|结束|转身离开|走开|离开|点头|点了一下头|点了点头|摇头|摇了摇头|眨眼|眨了眨眼|笑了笑|微微一笑|叹气|叹了口气|挥手|挥了挥手)/u;

function appendChange(patch: SceneLedgerPatch, change: SceneChange, input: SceneExtractionInput): boolean {
  const { field, value, name, ongoing } = change;
  switch (field) {
    case "location": case "subLocation": case "storyTime":
    case "weather": case "lightingAndEnv": case "fixedAppearance": {
      const scene = patch.timeAndScene ??= {};
      scene[field] = value;
      return true;
    }
    case "position": case "action": case "holding": case "release": case "mood": {
      const kind = change.source === "R1" ? "role" : "protagonist";
      const actor = input.scene.present.find(p => p.kind === kind)?.name ?? (kind === "role" ? input.roleName : "用户");
      if (input.scene.present.some(p => p.name === actor && p.kind !== kind)) return false;
      const present = patch.upsertPresent ??= [];
      const person = present.find(p => p.name === actor);
      if (person && person.kind !== kind) return false;
      const entry: (typeof present)[number] = person ?? { name: actor, kind };
      if (field === "release") entry.holding = "";
      else if (field === "action") {
        entry.action = value;
        const wasOngoing = input.scene.present.find(p => p.kind === kind)?.actionOngoing === true;
        if (ongoing === true && !endedOrInstantAction.test(value)) entry.actionOngoing = true;
        else if (ongoing !== undefined || (wasOngoing && endedOrInstantAction.test(value))) entry.actionOngoing = false;
      } else entry[field] = value;
      if (!person) present.push(entry);
      return true;
    }
    case "attire": {
      // 只有明确写明换回/穿回原装或原本衣服时才恢复 intact，排除“重新穿上借来的毛衣”等非原装衣物。
      if (/(?:换回|穿回)(?:了)?(?:原装|原本的|原来的|自己原来的|先前那套|原先那套)/u.test(change.quote)) {
        patch.roleAttire = { state: "intact" };
      } else {
        patch.roleAttire = { state: "modified", effectiveClothing: value };
      }
      return true;
    }
    case "npcArrive": case "npcLeave": {
      if (!name) return false;
      const status = field === "npcArrive" ? "present" : "offscreen";
      const profiles = patch.characterProfiles ??= [];
      const profile = profiles.find(p => p.name === name);
      if (!profile) profiles.push({ name, status });
      else profile.status = status;
      return true;
    }
    case "appearance": case "clothing": {
      if (!name) return false;
      const profiles = patch.characterProfiles ??= [];
      const profile = profiles.find(p => p.name === name);
      if (!profile) profiles.push({ name, [field]: value });
      else profile[field] = value;
      return true;
    }
    case "spatialRelations":
      patch.spatialRelations = value;
      return true;
    case "tone":
      patch.relationshipAndTone = { tone: value };
      return true;
    case "note": {
      if (input.scene.notes.includes(value)) return false;
      (patch.appendNotes ??= []).push(value);
      return true;
    }
  }
}

export function parseSceneExtraction(input: SceneExtractionInput, text: string,
  metrics: ExtractionMetrics = { candidateCount: 0, appliedFields: [], rejectedByField: {} },
  plan = extractionSourcePlan(input)): SceneExtractionResult {
  const rejected: string[] = [];
  const reject = (code: string, field: DiagnosticField) => {
    rejected.push(code);
    metrics.rejectedByField[field] = (metrics.rejectedByField[field] ?? 0) + 1;
  };
  const fail = (code: string) => {
    reject(code, "response");
    return { patch: null, rejected };
  };
  if (text.length > 6144) return fail("OUTPUT_TOO_LARGE");
  if (!plan) return fail("INPUT_UNAVAILABLE");
  const { sources } = plan;
  let data: unknown;
  try {
    const raw = text.trim();
    data = JSON.parse(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(raw)?.[1] ?? raw);
  } catch {
    return fail("INVALID_JSON");
  }
  const parsed = response.safeParse(data);
  if (!parsed.success) return fail("INVALID_RESPONSE");
  const records = changes.safeParse(parsed.data.changes);
  const events = goals.safeParse(parsed.data.goals);
  metrics.candidateCount = [parsed.data.changes, parsed.data.goals].reduce<number>((count, items) =>
    count + (Array.isArray(items) ? items.length : 0), 0);
  if (!records.success) reject("INVALID_CHANGES", "response");
  if (!events.success) reject("INVALID_GOALS", "goal");
  const goalEvents: GoalEvent[] = [];
  for (const raw of events.data ?? []) {
    const event = goalEventSchema.safeParse(raw);
    if (event.success) goalEvents.push(event.data);
    else reject("INVALID_GOAL", "goal");
  }
  const selected = new Map<string, SceneChange | null>();
  const heldItems = new Map<string, SceneChange[]>();
  const latestSpans = new Map<string, ReturnType<typeof evidenceSpan>>();
  const evidence = indexEvidence(input, sources);
  for (const raw of records.data ?? []) {
    if (raw && typeof raw === "object" && "field" in raw && raw.field === "goal") {
      const event = legacyGoalSchema.safeParse(raw);
      if (event.success && goalEvents.length < 12) goalEvents.push(event.data);
      else reject("INVALID_GOAL", "goal");
      continue;
    }
    const change = changeSchema.safeParse(raw);
    if (!change.success) {
      const field = raw && typeof raw === "object" && "field" in raw && typeof raw.field === "string" &&
        Object.hasOwn(fieldGroups, raw.field) ? raw.field as SceneChange["field"] : "unknown";
      reject(change.error.issues.some(issue => issue.path[0] === "field") ? "UNKNOWN_FIELD" : "INVALID_CHANGE", field);
      continue;
    }
    if (!input.preset.enabledBuiltinGroups.has(fieldGroups[change.data.field])) {
      reject("DISABLED_GROUP", change.data.field);
      continue;
    }
    if (!sentQuote(plan, change.data.source, change.data.quote)) {
      reject("INVALID_EVIDENCE", change.data.field);
      continue;
    }
    if (!windowEvidence(plan, change.data.field, change.data, input)) {
      reject("WINDOW_UNCERTAIN", change.data.field);
      continue;
    }
    const key = changeKey(change.data);
    const { field } = change.data;
    if (field === "holding" || field === "release") {
      const group = heldItems.get(key);
      if (group) group.push(change.data);
      else heldItems.set(key, [change.data]);
      continue;
    }
    if (orderedFields.has(field)) {
      if (!validEvidence(input, change.data, evidence)) {
        reject("INVALID_EVIDENCE", field);
        continue;
      }
      const span = evidenceSpan(change.data, sources);
      const previous = latestSpans.get(key);
      const order = previous ? span.sourceIndex - previous.sourceIndex || span.valueStart - previous.valueStart : 1;
      if (order > 0) {
        latestSpans.set(key, span);
        selected.set(key, change.data);
        if (previous !== undefined) reject("SUPERSEDED", field);
        continue;
      }
      if (order < 0) {
        reject("SUPERSEDED", field);
        continue;
      }
    }
    if (selected.has(key)) {
      reject("CONFLICTING_CHANGE", field);
      selected.set(key, null);
    } else selected.set(key, change.data);
  }
  // 持物先按固定人物顺序结算，使补丁的人物顺序和采纳字段也不依赖候选排列。
  const observations = new Map<string, SceneChange | null>();
  for (const key of ["role:holding", "protagonist:holding"]) {
    const group = heldItems.get(key);
    if (group) observations.set(key, selectHeldItem(input, evidence, group, reject));
  }
  for (const [key, change] of selected) observations.set(key, change);
  const goalFailures: string[] = [];
  const grounded = goalEvents.filter(event => {
    if (windowEvidence(plan, "goal", event, input)) return true;
    reject(sentQuote(plan,event.source,event.quote) ? "WINDOW_UNCERTAIN" : "INVALID_EVIDENCE", "goal");
    return false;
  });
  const upsertGoals = projectGoals(input, sources, grounded, goalFailures);
  for (const code of goalFailures) reject(code, "goal");
  const patch: SceneLedgerPatch = observations.size ? projectObservations(input, evidence, observations, reject, metrics, plan) : {};
  if (upsertGoals.length) {
    patch.upsertGoals = upsertGoals;
    for (const _goal of upsertGoals) metrics.appliedFields.push("goal");
  }
  if (plan.clipped) {
    const groups = input.preset.enabledBuiltinGroups;
    const fields: DiagnosticField[] = (Object.keys(fieldGroups) as SceneChange["field"][]).filter(field =>
      groups.has(fieldGroups[field]) && !metrics.appliedFields.includes(field));
    if (groups.has("goals") && !metrics.appliedFields.includes("goal")) fields.push("goal");
    if (groups.has("relationship_and_tone") && parsed.data.agreement == null) fields.push("relationshipDynamics");
    for (const field of omittedRisks(plan, fields)) {
      if (!metrics.rejectedByField[field]) reject("WINDOW_UNCERTAIN", field);
    }
  }
  if (parsed.data.agreement != null) {
    metrics.candidateCount++;
    const agreement = agreementSchema.safeParse(parsed.data.agreement).data;
    if (agreement && plan.clipped && sentQuote(plan,agreement.source,agreement.quote) && sentQuote(plan,"R1",agreement.reply) &&
        (!windowEvidence(plan,"relationshipDynamics",agreement,input) ||
         !windowEvidence(plan,"relationshipDynamics",{source:"R1",quote:agreement.reply},input))) {
      reject("WINDOW_UNCERTAIN","relationshipDynamics");
      return { patch: Object.keys(patch).length ? patch : null, rejected };
    }
    const text = agreement && input.preset.enabledBuiltinGroups.has("relationship_and_tone") &&
      sentQuote(plan, agreement.source, agreement.quote) &&
      (!plan.clipped || sentQuote(plan, "R1", agreement.reply)) &&
      agreementText({ ...input, reply: sources.get("R1")!, previous: input.scene.relationshipAndTone.relationshipDynamics }, agreement);
    if (agreement && text) {
      patch.relationshipAndTone = { ...patch.relationshipAndTone, relationshipDynamics: text };
      metrics.appliedFields.push("relationshipDynamics");
      return { patch, agreement, rejected };
    }
    reject("INVALID_AGREEMENT", "relationshipDynamics");
  }
  return { patch: Object.keys(patch).length ? patch : null, rejected };
}

function projectObservations(input: SceneExtractionInput, evidence: ReturnType<typeof indexEvidence>,
  selected: Map<string, SceneChange | null>, reject: (code: string, field: DiagnosticField) => void,
  metrics: ExtractionMetrics, plan: ExtractionSourcePlan): SceneLedgerPatch {
  for (const { person, change } of confirmedReleases(input, evidence)) {
    const key = person.kind + ":holding";
    if (selected.has(key)) continue;
    // 原文可在发布时独立结算放置。解析阶段只补全有接收方的交接，不借错误的代演候选新增放置。
    if (!/[交递](?:给你|到你手[中里上])$/u.test(change.quote)) continue;
    selected.set(key, change);
  }
  const patch: SceneLedgerPatch = {};
  for (const change of selected.values()) {
    if (!change) continue;
    if (change.field !== "holding" && change.field !== "release" &&
        !orderedFields.has(change.field) && !validEvidence(input, change, evidence)) reject("INVALID_EVIDENCE", change.field);
    else if ((change.field === "position" || change.field === "spatialRelations") &&
        beforeRelocation(evidenceSpan(change, evidence.sources), change.source === "R1" ? "role" : "protagonist", evidence.places)) {
      reject("BEFORE_RELOCATION", change.field);
    } else {
      // 补出的交接或后续收手同样不能从未投递的段落引入新证据。
      const resolved = finalContactAction(input, change, evidence);
      if (plan.clipped && !windowEvidence(plan, resolved.field, resolved, input)) reject("WINDOW_UNCERTAIN", resolved.field);
      else if (!appendChange(patch, resolved, input)) reject("CONFLICTING_CHANGE", change.field);
      else metrics.appliedFields.push(change.field);
    }
  }
  const validated = extractedPatch.safeParse(patch);
  if (validated.success) return validated.data;
  metrics.appliedFields.length = 0;
  reject("INVALID_PATCH", "response");
  return {};
}
