import { z } from "zod";
import type { SceneLedgerPatch } from "../../../../domain/scene-ledger.js";
import {
  changeSchema, extractedPatch, fieldGroups, goalEventSchema, legacyGoalSchema,
  type GoalEvent, type SceneChange, type SceneExtractionInput, type SceneExtractionResult,
} from "./contract.js";
import { explicitHandoff, indexEvidence, validEvidence } from "./evidence.js";
import { projectGoals } from "./goals.js";
import { turnSources } from "./prompt.js";

// 最外层拒绝多余键。两个区块单独检查类型与容量，避免一处失误吞掉另一组有效证据。
const response = z.strictObject({ changes: z.unknown().optional(), goals: z.unknown().optional() })
  .refine(r => r.changes !== undefined || r.goals !== undefined);
const changes = z.array(z.unknown()).max(12).default([]);
const goals = z.array(z.unknown()).max(4).default([]);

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

export function parseSceneExtraction(input: SceneExtractionInput, text: string): SceneExtractionResult {
  const fail = (code: string) => ({ patch: null, rejected: [code] });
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
  const rejected: string[] = [];
  const records = changes.safeParse(parsed.data.changes);
  const events = goals.safeParse(parsed.data.goals);
  if (!records.success) rejected.push("INVALID_CHANGES");
  if (!events.success) rejected.push("INVALID_GOALS");
  const goalEvents: GoalEvent[] = [];
  for (const raw of events.data ?? []) {
    const event = goalEventSchema.safeParse(raw);
    if (event.success) goalEvents.push(event.data);
    else rejected.push("INVALID_GOAL");
  }
  const selected = new Map<string, SceneChange | null>();
  for (const raw of records.data ?? []) {
    if (raw && typeof raw === "object" && "field" in raw && raw.field === "goal") {
      const event = legacyGoalSchema.safeParse(raw);
      if (event.success && goalEvents.length < 12) goalEvents.push(event.data);
      else rejected.push("INVALID_GOAL");
      continue;
    }
    const change = changeSchema.safeParse(raw);
    if (!change.success) {
      rejected.push(change.error.issues.some(issue => issue.path[0] === "field") ? "UNKNOWN_FIELD" : "INVALID_CHANGE");
      continue;
    }
    if (!input.preset.enabledBuiltinGroups.has(fieldGroups[change.data.field])) {
      rejected.push("DISABLED_GROUP");
      continue;
    }
    const key = changeKey(change.data);
    if (selected.has(key)) {
      rejected.push("CONFLICTING_CHANGE");
      selected.set(key, null);
    } else selected.set(key, change.data);
  }
  const upsertGoals = projectGoals(input, sources, goalEvents, rejected);
  const patch = selected.size ? projectObservations(input, sources, selected, rejected) : {};
  if (upsertGoals.length) patch.upsertGoals = upsertGoals;
  return { patch: Object.keys(patch).length ? patch : null, rejected };
}

function projectObservations(input: SceneExtractionInput, sources: ReadonlyMap<string, string>,
  selected: Map<string, SceneChange | null>, rejected: string[]): SceneLedgerPatch {
  const evidence = indexEvidence(input, sources);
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
        rejected.push("INVALID_EVIDENCE");
      }
      selected.set(key, handoff);
    }
  }
  const patch: SceneLedgerPatch = {};
  for (const change of selected.values()) {
    if (!change) continue;
    if (!validEvidence(input, change, evidence)) rejected.push("INVALID_EVIDENCE");
    else if (!appendChange(patch, change, input)) rejected.push("CONFLICTING_CHANGE");
  }
  const validated = extractedPatch.safeParse(patch);
  if (validated.success) return validated.data;
  rejected.push("INVALID_PATCH");
  return {};
}
