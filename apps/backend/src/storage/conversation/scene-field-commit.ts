import {
  changedSceneFields, goalField, noteKey, personId, profileKey, sceneFields,
  type SceneFieldCommitResult, type SceneFieldSignal,
} from "../../domain/scene-field-overlay.js";
import { mergeSceneLedgerPatch, type SceneLedgerPatch, type WindowSceneState } from "../../domain/scene-ledger.js";
import type { SceneExtractionJob } from "./scene-extraction-store.js";
import { dependentFields, type SceneFieldStore } from "./scene-field-store.js";
import type { SceneAmendmentInput } from "./scene-ledger-amendment.js";

interface Unit extends SceneFieldSignal {
  write(target: SceneLedgerPatch): void;
}

/** 只拆分已过提取白名单的候选。每个单元持有它的全部写入，冲突时不能仅删掉其中一个属性。 */
function patchUnits(state: WindowSceneState, input: SceneAmendmentInput, protectedPositions: ReadonlySet<string>): Unit[] {
  const patch = input.patch;
  if (!patch) return [];
  const units: Unit[] = [];
  function add(key: string, write: Unit["write"], dependsOn: readonly string[] = [], clear = false) {
    units.push({ key, write, dependsOn, operation: clear ? "clear" : "replace" });
  }
  const allowed = input.allowedBuiltinGroups;
  if (patch.timeAndScene && allowed.has("time_and_scene")) {
    const { location, subLocation, fixedAppearance, ...time } = patch.timeAndScene;
    if (!input.chain[0]!.protectPlace && (location !== undefined || subLocation !== undefined)) {
      // 换场引发的陈设、光照和站位清理也是写操作，须和地点一起检查。
      const implicit = mergeSceneLedgerPatch(state, { timeAndScene: { location, subLocation } },
        { allowedBuiltinGroups: allowed, movedActors: input.movedActors }).state;
      const affected = changedSceneFields(state, implicit).filter(key => key !== "place");
      add("place", p => {
        p.timeAndScene = { ...p.timeAndScene, location, subLocation };
        if (protectedPositions.has("spatial")) p.spatialRelations = state.spatialRelations;
        for (const person of state.present) {
          if (!protectedPositions.has("position:" + personId(state, person))) continue;
          (p.upsertPresent ??= []).push({ name: person.name, kind: person.kind, position: person.position });
        }
      }, affected.filter(key => !protectedPositions.has(key)));
    }
    if (fixedAppearance !== undefined) add("fixedAppearance",
      p => { p.timeAndScene = { ...p.timeAndScene, fixedAppearance }; }, ["place"]);
    if (Object.keys(time).length) add("time", p => { p.timeAndScene = { ...p.timeAndScene, ...time }; },
      time.lightingAndEnv !== undefined ? ["place"] : []);
  }
  if (allowed.has("present_and_spatial")) {
    if (patch.roleAttire !== undefined &&
        (patch.roleAttire.state === "intact" || (patch.roleAttire.state === "modified" && patch.roleAttire.effectiveClothing))) {
      const safeAttire = patch.roleAttire.state === "intact"
        ? { state: "intact" as const }
        : { state: "modified" as const, effectiveClothing: patch.roleAttire.effectiveClothing };
      add("attire", p => { p.roleAttire = safeAttire; }, [], safeAttire.state === "intact");
    }
    for (const { name, kind, position, holding, action, actionOngoing, mood } of patch.upsertPresent ?? []) {
      if (!kind) continue;
      const id = personId(state, { name, kind });
      for (const [part, value] of [["position", position], ["holding", holding], ["action", action], ["mood", mood]] as const) {
        if (value === undefined) continue;
        const depends = id ? ["present:" + id] : [];
        if (part === "position") depends.push("place", "spatial");
        add(id ? part + ":" + id : "present", p => {
          const list = p.upsertPresent ??= [];
          const entry = list.find(e => e.name === name);
          if (entry) {
            entry[part] = value;
            if (part === "action" && actionOngoing !== undefined) entry.actionOngoing = actionOngoing;
          } else {
            list.push({ name, kind, [part]: value, ...(part === "action" && actionOngoing !== undefined ? { actionOngoing } : {}) });
          }
        }, depends, value === "");
      }
    }
    if (patch.spatialRelations !== undefined) add("spatial", p => { p.spatialRelations = patch.spatialRelations; },
      ["place", "position:role", "position:protagonist"]);
  }
  if (allowed.has("character_profiles")) for (const profile of patch.characterProfiles ?? []) {
    add(profileKey(profile.name), p => { (p.characterProfiles ??= []).push(profile); });
  }
  if (allowed.has("goals")) for (const goal of patch.upsertGoals ?? []) {
    add(goalField(state, goal), p => { (p.upsertGoals ??= []).push(goal); });
  }
  if (allowed.has("relationship_and_tone") && patch.relationshipAndTone) {
    const { tone, relationshipDynamics } = patch.relationshipAndTone;
    if (tone !== undefined) add("relationship:tone", p => { (p.relationshipAndTone ??= {}).tone = tone; });
    if (relationshipDynamics !== undefined) add("relationship:agreement", p => {
      (p.relationshipAndTone ??= {}).relationshipDynamics = relationshipDynamics;
    });
  }
  if (allowed.has("notes")) for (const note of patch.appendNotes ?? []) {
    add(noteKey(note), p => { (p.appendNotes ??= []).push(note); });
  }
  return units;
}

/** 正文信号只能预估范围。新识别出的具体人物、便签或目标仍以入队版本为上界，不能借回包刷新基线。 */
export function selectFieldCommit(store: SceneFieldStore, job: SceneExtractionJob, state: WindowSceneState,
  input: SceneAmendmentInput) {
  const place = input.patch?.timeAndScene;
  const withinLocation = place?.subLocation !== undefined && place.subLocation !== state.timeAndScene.subLocation &&
    (place.location === undefined || place.location === state.timeAndScene.location);
  const protectedPositions = new Set(withinLocation ? store.anchors(job.windowId,
    ["spatial", ...state.present.map(person => "position:" + personId(state, person))])
    .filter(anchor => anchor.manualRevision > job.version).map(anchor => anchor.key) : []);
  const units = patchUnits(state, input, protectedPositions);
  const targets = new Set(units.map(u => u.key));
  store.register(job, units, input.now);
  const rows = store.rows(job.messageId);
  const edges = store.dependencies(job.messageId);
  const keys = [...rows.map(row => row.key), ...edges.map(edge => edge.dependency)];
  const anchors = new Map(store.anchors(job.windowId, keys).map(a => [a.key, a]));
  const blocked = new Set<string>();
  for (const anchor of anchors.values()) {
    if (anchor.status === "locked" || anchor.manualRevision > job.version || anchor.sourceSequence > job.sequence ||
        (anchor.revision > job.version && !anchor.sourceMessageId)) blocked.add(anchor.key);
  }
  for (const row of rows) {
    const anchor = anchors.get(row.key);
    if (row.status !== "pending" || row.windowId !== job.windowId || row.sequence !== job.sequence ||
        row.stageEntryId !== job.stageEntryId || row.presetVersion !== job.presetVersion ||
        row.definitionRevision !== job.definitionRevision || row.baseRevision > job.version ||
        row.baseManualRevision !== (anchor?.manualRevision ?? 0) ||
        row.baseRevision > (anchor?.revision ?? 0)) blocked.add(row.key);
  }
  const conflicts = dependentFields(blocked, edges, targets);
  const patch: SceneLedgerPatch = {};
  for (const unit of units) if (!conflicts.has(unit.key)) unit.write(patch);
  const result: SceneFieldCommitResult = {
    applied: [], skipped: [], conflicts: [], resultingVersion: input.expectedVersion,
    // 原文有有效候选，但每个写入都输给新版本时，应与模型明确报告无变化区分。
    stale: targets.size > 0 && [...targets].every(key => conflicts.has(key)),
  };
  for (const { key, status } of rows) {
    if (status === "invalidated") result.skipped.push(key);
    else if (conflicts.has(key)) {
      store.mark(job.messageId, "conflict", input.now, key);
      result.conflicts.push(key);
    } else if (!targets.has(key)) result.skipped.push(key);
  }
  return { patch, result, targets };
}

/** 只把正式合并实际采信的字段标为已写入。目标的原话、说话人和步骤仍由账本使用正式序号复核。 */
export function finishFieldCommit(store: SceneFieldStore, job: SceneExtractionJob, before: WindowSceneState,
  after: WindowSceneState, selected: ReturnType<typeof selectFieldCommit>, version: number, now: string) {
  const { targets, result } = selected;
  const changed = new Set(changedSceneFields(before, after));
  // 后轮重申相同值或明确空手也会推进来源。目标则必须通过证据核验并实际落入新步骤。
  const saved = sceneFields(after);
  const confirmed = new Set(changed);
  result.resultingVersion = version;
  for (const key of targets) {
    if (result.conflicts.includes(key) || result.skipped.includes(key)) continue;
    if (!changed.has(key)) {
      const emptyHands = key.startsWith("holding:") && saved.has("present:" + key.slice("holding:".length));
      if (key !== "goals" && !key.startsWith("goal:") && (saved.has(key) || emptyHands)) confirmed.add(key);
      result.skipped.push(key);
      continue;
    }
    result.applied.push(key);
    store.mark(job.messageId, "applied", now, key);
  }
  const source = { windowId: job.windowId, version, now, messageId: job.messageId, sequence: job.sequence };
  store.record(source, confirmed);
  store.rewriteTrust(source, [...confirmed].map(key => ({ key, sourceSequence: job.sequence, status: "confirmed", reason: "SCENE_CONFIRMED" })));
  return result;
}
