import { z } from "zod";
import type { SceneLedgerPatch } from "../../../../domain/scene-ledger.js";
import {
  changeSchema, extractedPatch, fieldGroups, goalEventSchema, legacyGoalSchema,
  type DiagnosticField, type ExtractionMetrics, type GoalEvent, type SceneChange, type SceneExtractionInput, type SceneExtractionResult,
} from "./contract.js";
import { evidenceOffset, explicitHandoff, finalContactAction, indexEvidence, validEvidence } from "./evidence.js";
import { projectGoals } from "./goals.js";
import { turnSources } from "./prompt.js";

// 最外层拒绝多余键。两个区块单独检查类型与容量，避免一处失误吞掉另一组有效证据。
const response = z.strictObject({ changes: z.unknown().optional(), goals: z.unknown().optional() })
  .refine(r => r.changes !== undefined || r.goals !== undefined);
const changes = z.array(z.unknown()).max(12).default([]);
const goals = z.array(z.unknown()).max(4).default([]);
const orderedFields = new Set<SceneChange["field"]>(["action", "position", "spatialRelations", "location", "subLocation"]);

/** 交出和持有更新同一个位置。人物之间、同一人物不同字段之间可以独立采信。 */
function changeKey({ field, source, name, value }: SceneChange): string {
  switch (field) {
    case "position": case "action": case "holding": case "release":
      return (source === "R1" ? "role:" : "protagonist:") + (field === "release" ? "holding" : field);
    case "appearance": case "clothing": return field + ":" + name;
    case "note": return field + ":" + value;
    default: return field;
  }
}

function appendChange(patch: SceneLedgerPatch, change: SceneChange, input: SceneExtractionInput): boolean {
  const { field, value, name } = change;
  switch (field) {
    case "location": case "subLocation": case "storyTime":
    case "weather": case "lightingAndEnv": case "fixedAppearance": {
      const scene = patch.timeAndScene ??= {};
      scene[field] = value;
      return true;
    }
    case "position": case "action": case "holding": case "release": {
      const kind = change.source === "R1" ? "role" : "protagonist";
      const actor = input.scene.present.find(p => p.kind === kind)?.name ?? (kind === "role" ? input.roleName : "用户");
      if (input.scene.present.some(p => p.name === actor && p.kind !== kind)) return false;
      const present = patch.upsertPresent ??= [];
      const person = present.find(p => p.name === actor);
      if (person && person.kind !== kind) return false;
      const entry: (typeof present)[number] = person ?? { name: actor, kind };
      if (field === "release") entry.holding = "";
      else entry[field] = value;
      if (!person) present.push(entry);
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
  metrics: ExtractionMetrics = { candidateCount: 0, appliedFields: [], rejectedByField: {} }): SceneExtractionResult {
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
  const sources = turnSources(input);
  if (!sources) return fail("INPUT_UNAVAILABLE");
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
  const latestOffsets = new Map<string, number>();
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
    const key = changeKey(change.data);
    const { field } = change.data;
    if (orderedFields.has(field)) {
      if (!validEvidence(input, change.data, evidence)) {
        reject("INVALID_EVIDENCE", field);
        continue;
      }
      const offset = evidenceOffset(change.data, sources);
      const previous = latestOffsets.get(key);
      if (previous === undefined || offset > previous) {
        latestOffsets.set(key, offset);
        selected.set(key, change.data);
        if (previous !== undefined) reject("SUPERSEDED", field);
        continue;
      }
      if (offset < previous) {
        reject("SUPERSEDED", field);
        continue;
      }
    }
    if (selected.has(key)) {
      reject("CONFLICTING_CHANGE", field);
      selected.set(key, null);
    } else selected.set(key, change.data);
  }
  const goalFailures: string[] = [];
  const upsertGoals = projectGoals(input, sources, goalEvents, goalFailures);
  for (const code of goalFailures) reject(code, "goal");
  const patch = selected.size ? projectObservations(input, evidence, selected, reject, metrics) : {};
  if (upsertGoals.length) {
    patch.upsertGoals = upsertGoals;
    for (const _goal of upsertGoals) metrics.appliedFields.push("goal");
  }
  return { patch: Object.keys(patch).length ? patch : null, rejected };
}

function projectObservations(input: SceneExtractionInput, evidence: ReturnType<typeof indexEvidence>,
  selected: Map<string, SceneChange | null>, reject: (code: string, field: DiagnosticField) => void,
  metrics: ExtractionMetrics): SceneLedgerPatch {
  const { sources } = evidence;
  if (input.preset.enabledBuiltinGroups.has("present_and_spatial")) {
    for (const actor of input.scene.present) {
      if (!actor.holding || actor.kind === "npc") continue;
      const key = actor.kind + ":holding";
      const candidate = selected.get(key);
      if (candidate === null || candidate?.field === "release") continue;
      const source = actor.kind === "role" ? "R1" : "U" + input.userLines.length;
      const handoff = explicitHandoff(source, evidence);
      if (!handoff || !validEvidence(input, handoff, evidence)) continue;
      if (candidate) {
        // 仅纠正把这一句交出原物误标为持有的候选，保留真实持物和冲突的原处理。
        if (candidate.source !== source || candidate.value !== handoff.value ||
            !candidate.quote.includes(handoff.quote) || !sources.get(source)?.includes(candidate.quote) ||
            validEvidence(input, candidate, evidence)) continue;
        reject("INVALID_EVIDENCE", candidate.field);
      }
      selected.set(key, handoff);
    }
  }
  const patch: SceneLedgerPatch = {};
  const arrived = Math.max(-1, ...(["location", "subLocation"] as const).map(field => {
    const change = selected.get(field);
    return change && input.scene.timeAndScene[field] !== change.value ? evidenceOffset(change, sources) : -1;
  }));
  for (const change of selected.values()) {
    if (!change) continue;
    if (!orderedFields.has(change.field) && !validEvidence(input, change, evidence)) reject("INVALID_EVIDENCE", change.field);
    else if ((change.field === "position" || change.field === "spatialRelations") && evidenceOffset(change, sources) < arrived) {
      reject("BEFORE_RELOCATION", change.field);
    } else if (!appendChange(patch, finalContactAction(input, change, evidence), input)) reject("CONFLICTING_CHANGE", change.field);
    else metrics.appliedFields.push(change.field);
  }
  const validated = extractedPatch.safeParse(patch);
  if (validated.success) return validated.data;
  metrics.appliedFields.length = 0;
  reject("INVALID_PATCH", "response");
  return {};
}
