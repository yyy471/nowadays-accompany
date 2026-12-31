import { holdsDirectly, type SceneLedgerPatch } from "../../../../domain/scene-ledger.js";
import type { SceneChange, SceneExtractionInput } from "./contract.js";
import { confirmedReleases, finalContactAction, hasActionEnding, indexEvidence, validEvidence, type Evidence } from "./evidence.js";

/** 内联场记也要从玩家原文核实动作、神态与持物。角色自己的正文、猜测或另一块场记都不能代作出处。 */
export function checkPlayerObservations(input: SceneExtractionInput, patches: SceneLedgerPatch[]) {
  if (!input.preset.enabledBuiltinGroups.has("present_and_spatial")) return;
  // 已有席位优先，保留手工别名。重列、移除后再加入或后续补丁都不能在同轮改写人物身份。
  const seats = new Map(input.scene.present.map(p => [p.name, p.kind]));
  if (!seats.has(input.roleName)) seats.set(input.roleName, "role");
  for (const profile of input.scene.characterProfiles) if (!seats.has(profile.name)) seats.set(profile.name, "npc");
  if (!seats.has("用户")) seats.set("用户", "protagonist");
  let evidence: Evidence | undefined;
  const playerEvidence = () => evidence ??= indexEvidence(input, new Map(input.userLines.map((line, i) => ["U" + (i + 1), line])));
  function observation(field: "action" | "mood" | "holding", value: string, ongoing?: boolean): SceneChange | undefined {
    const facts = playerEvidence();
    // 玩家可能放下后重新拿起。同一动作出现多次，以最后一次能核实的原文为准。
    for (const [source, line] of [...facts.sources].reverse()) {
      if (!line.includes(value)) continue;
      // 单有物名不能证明接过。把物名所在的玩家原句交给与辅助提取相同的持有人核验。
      if (field === "holding") {
        for (const part of facts.parts.get(source) ?? []) {
          const quote = line.slice(part.startOffset, part.endOffset);
          const change: SceneChange = { field, value, quote, source };
          if (validEvidence(input, change, facts)) return change;
        }
        continue;
      }
      const change = { field, value, quote: value, source, ongoing };
      if (validEvidence(input, change, facts)) return finalContactAction(input, change, facts);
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
        const previous = input.scene.present.find(p => p.name === person.name);
        // 手持清空与后台补写共用同物交出证据，关闭辅助提取的自定义预设也可直接核验。
        if (next.holding === "") {
          if (!confirmedReleases(input, playerEvidence()).some(x => x.person === previous)) delete next.holding;
        } else if (next.holding && !observation("holding", next.holding)) delete next.holding;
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
        } else if (next.action === "" || next.actionOngoing !== undefined) {
          if (!previous?.actionOngoing || next.actionOngoing === true || holdsDirectly(previous) ||
              !hasActionEnding(input, playerEvidence(), previous.action)) {
            delete next.action;
            delete next.actionOngoing;
          }
        }
        return next;
      });
    }
  }
}
