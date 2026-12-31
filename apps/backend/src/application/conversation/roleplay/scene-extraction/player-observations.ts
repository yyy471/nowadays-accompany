import type { SceneLedgerPatch } from "../../../../domain/scene-ledger.js";
import type { SceneExtractionInput } from "./contract.js";
import { finalContactAction, indexEvidence, validEvidence, type Evidence } from "./evidence.js";

/** 内联场记也要从玩家原文核实动作与神态。角色自己的正文、猜测或另一块场记都不能代作出处。 */
export function checkPlayerObservations(input: SceneExtractionInput, patches: SceneLedgerPatch[]) {
  if (!input.preset.enabledBuiltinGroups.has("present_and_spatial")) return;
  // 已有席位优先，保留手工别名。重列、移除后再加入或后续补丁都不能在同轮改写人物身份。
  const seats = new Map(input.scene.present.map(p => [p.name, p.kind]));
  if (!seats.has(input.roleName)) seats.set(input.roleName, "role");
  for (const profile of input.scene.characterProfiles) if (!seats.has(profile.name)) seats.set(profile.name, "npc");
  if (!seats.has("用户")) seats.set("用户", "protagonist");
  let evidence: Evidence | undefined;
  function observation(field: "action" | "mood", value: string, ongoing?: boolean) {
    evidence ??= indexEvidence(input, new Map(input.userLines.map((line, i) => ["U" + (i + 1), line])));
    for (const [source, line] of evidence.sources) {
      if (!line.includes(value)) continue;
      const change = { field, value, quote: value, source, ongoing };
      if (validEvidence(input, change, evidence)) return finalContactAction(input, change, evidence);
    }
  }
  for (const patch of patches) {
    for (const key of ["present", "upsertPresent"] as const) {
      if (!patch[key]) continue;
      patch[key] = patch[key].map(person => {
        const kind = seats.get(person.name) ?? person.kind ?? "npc";
        seats.set(person.name, kind);
        const next = { ...person, kind };
        if (kind !== "protagonist") {
          // 错认席位时，不能把另一人的情绪和动作挪给本人。实体位置与持物沿用各自的校验。
          if (person.kind && person.kind !== kind) {
            delete next.subtext;
            delete next.mood;
            delete next.action;
            delete next.actionOngoing;
          }
          return next;
        }
        delete next.subtext;
        if (next.mood && !observation("mood", next.mood)) delete next.mood;
        if (next.action) {
          const witnessed = observation("action", next.action, next.actionOngoing);
          if (witnessed) {
            next.action = witnessed.value;
            next.actionOngoing = witnessed.ongoing;
          } else {
            delete next.action;
            delete next.actionOngoing;
          }
        }
        return next;
      });
    }
  }
}
