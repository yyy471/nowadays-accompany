import type { SceneLedgerPatch, SceneMovingActor, ScenePresentKind } from "../../../../domain/scene-ledger.js";
import type { SceneExtractionInput } from "./contract.js";
import { beforeRelocation, indexEvidence, misplacedPosture, sightLine, spanAt, type Evidence } from "./evidence.js";

/** 内联值未必逐字照抄。只淘汰能定位且没有后续有效复现的旧站位，不把目光落点当站位。 */
function contradicted(evidence: Evidence, value: string, kind?: ScenePresentKind): boolean {
  if (!value || kind === "npc") return false;
  let found = false;
  let sourceIndex = 0;
  for (const [id, text] of evidence.sources) {
    const index = sourceIndex++;
    const actor = id === "R1" ? "role" : "protagonist";
    if (kind && kind !== actor) continue;
    for (const part of evidence.parts.get(id) ?? []) {
      for (let at = part.text.indexOf(value); at !== -1; at = part.text.indexOf(value, at + 1)) {
        found = true;
        const prefix = part.text.slice(0, at).split(/[。！？!?\n，,；;]/u).at(-1)!;
        if (sightLine.test(prefix + value)) continue;
        const start = part.startOffset + at;
        if (misplacedPosture(evidence, id, start, start + value.length)) continue;
        if (!beforeRelocation(spanAt(index, text, start, start + value.length), actor, evidence.places)) return false;
      }
    }
  }
  return found;
}

/**
 * 两条提交路径都从本轮正式原文重建迁移范围。它不属于模型补丁，也不跨回合继承。
 * 只有明确发生过换场前站位的同地点重入才清理旧值，单独重申地点仍然是幂等的。
 */
export function reconcileScenePlacement(input: SceneExtractionInput, patches: readonly SceneLedgerPatch[],
  publishedPlace?: SceneLedgerPatch) {
  const movements = new Map<SceneLedgerPatch, ReadonlySet<SceneMovingActor>>();
  if (!patches.some(p => p.timeAndScene?.location || p.timeAndScene?.subLocation ||
      p.spatialRelations || p.present?.some(e => e.position) || p.upsertPresent?.some(e => e.position))) {
    return { patches, movements };
  }
  const lines = new Map(input.userLines.map((text, i) => ["U" + (i + 1), text]));
  lines.set("R1", input.reply);
  const evidence = indexEvidence(input, lines);
  const checked = patches.map(patch => {
    const next = { ...patch };
    if (patch.timeAndScene && input.preset.enabledBuiltinGroups.has("time_and_scene")) {
      const movedActors = new Set<SceneMovingActor>();
      const time = next.timeAndScene = { ...patch.timeAndScene };
      for (const field of ["location", "subLocation"] as const) {
        const value = time[field];
        if (!value) continue;
        const matches = evidence.places.filter(p => lines.get(p.source)!.slice(p.valueStart, p.valueEnd).includes(value));
        const valid = matches.filter(place => place.arrival && place.actors.length && !place.actors.some(kind =>
          beforeRelocation(place, kind, evidence.places)));
        // 前台已发布的背景以演出记录为准，仍按本人移动证据收窄站位影响。
        if (patch !== publishedPlace && !valid.length && (matches.length || contradicted(evidence, value))) {
          delete time[field];
          delete time.backgroundCategory;
          continue;
        }
        for (const place of valid) {
          if (!place.isExplicitMovement) continue;
          for (const kind of place.actors) {
            if (value !== input.scene.timeAndScene[field] || evidence.places.some(p =>
              p.actors.includes(kind) && beforeRelocation(p, kind, [place]))) movedActors.add(kind);
          }
        }
      }
      movements.set(next, movedActors);
    }
    if (next.spatialRelations && contradicted(evidence, next.spatialRelations)) delete next.spatialRelations;
    for (const key of ["present", "upsertPresent"] as const) {
      if (!patch[key]) continue;
      next[key] = patch[key].map(person => {
        const kind = input.scene.present.find(entry => entry.name === person.name)?.kind ?? person.kind ??
          (person.name === input.roleName ? "role" : undefined);
        if (!person.position || !kind || !contradicted(evidence, person.position, kind)) return person;
        const { position: _old, ...rest } = person;
        return rest;
      });
    }
    return next;
  });
  return { patches: checked, movements };
}
