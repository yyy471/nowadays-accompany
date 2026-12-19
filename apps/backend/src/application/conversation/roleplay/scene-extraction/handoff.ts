import type { SceneLedgerPatch } from "../../../../domain/scene-ledger.js";
import type { SceneChange, SceneExtractionInput } from "./contract.js";
import { confirmedReleases, evidenceSpan, indexEvidence, validEvidence, type Evidence } from "./evidence.js";
import { turnSources } from "./prompt.js";

// 交出旧物后又有新的抓持时，整段末态不能简单清空。此前确实出现的交接与新持物
// 同时报送仍须保守拒绝。这里的前缀仅用于否决冲突，绝不用于生成交出补丁。
function earlierHandoff(input: SceneExtractionInput, evidence: Evidence, change: SceneChange, held: SceneChange): boolean {
  if (change.source !== held.source) return false;
  // 按宿主原文中新持物所在句划界，避免截短的交出引文掩盖句尾的疑问、否定或撤回。
  const at = evidenceSpan(held, evidence.sources).valueStart;
  const prior = evidence.sources.get(held.source)!.slice(0, at).replace(/[^。！？!?\n]*$/u, "");
  if (!prior) return false;
  const sources = new Map(evidence.sources);
  sources.set(held.source, prior);
  return validEvidence(input, change, { ...evidence, sources });
}

/** 每个持有人只结算一次。先逐条核实来源和整轮末态，不能让无原文依据的候选抢占字段。 */
export function selectHeldItem(input: SceneExtractionInput, evidence: Evidence, group: readonly SceneChange[],
  reject: (code: string, field: SceneChange["field"]) => void): SceneChange | null {
  const holds = group.filter(c => c.field === "holding");
  const releases = group.filter(c => c.field === "release");
  const held = holds.filter(c => validEvidence(input, c, evidence));
  const cleared = releases.filter(c => validEvidence(input, c, evidence));
  // 同一原句的交出误报成持有，也要按真正的交出重新核验。只处理本人原物，不反推接收人。
  const release = cleared[0] ?? holds.map(c => ({ ...c, field: "release" as const }))
    .find(c => validEvidence(input, c, evidence));
  const active = held[0];
  if (held.length > 1 || (active && (release || releases.some(c => earlierHandoff(input, evidence, c, active)))) ||
      (!held.length && !release && holds.length && releases.length)) {
    reject("CONFLICTING_CHANGE", held.length > 1 ? "holding" : "release");
    return null;
  }
  // 发布事务已经核清并移除同一件物品，后台复核作为幂等确认，不再将这一组当作坏补丁。
  if (release && !input.scene.present.find(p => p.kind === (release.source === "R1" ? "role" : "protagonist"))?.holding) {
    return null;
  }
  for (const change of holds) if (!held.includes(change)) reject("INVALID_EVIDENCE", "holding");
  for (const change of releases) if (!cleared.includes(change)) reject("INVALID_EVIDENCE", "release");
  return active ?? release ?? null;
}

/**
 * 清除明确交出的原持物属于正式原文可以独立证明的变化，不取决于提取器是否另报位置。
 * 发布时和后台补写时各读取相应的最新前态。没有接过的证据就不写接收方。
 */
export function reconcileHeldItems(input: SceneExtractionInput, patches: readonly SceneLedgerPatch[]): readonly SceneLedgerPatch[] {
  if (!input.preset.enabledBuiltinGroups.has("present_and_spatial") ||
      !input.scene.present.some(actor => actor.kind !== "npc" && actor.holding)) return patches;
  const sources = turnSources(input);
  if (!sources) return patches;
  const changes = confirmedReleases(input, indexEvidence(input, sources)).flatMap(({ person }) => {
    // 同人重列会沿用手持。已离场、改身份或手中已有新内容的都不重写。
    if (patches.some(patch => patch.removePresentNames?.includes(person.name) ||
        (patch.present && !patch.present.some(p => p.name === person.name)) ||
        [...(patch.present ?? []), ...(patch.upsertPresent ?? [])].some(p =>
          p.name === person.name && (p.holding !== undefined || (p.kind && p.kind !== person.kind))))) return [];
    return [{ name: person.name, kind: person.kind, holding: "" }];
  });
  if (!changes.length) return patches;
  // 后台每轮只入账一个补丁。合并同人的不同字段，避免新增重复条目或丢失站位。
  const last = patches.at(-1);
  const upsertPresent = [...(last?.upsertPresent ?? [])];
  for (const change of changes) {
    const i = upsertPresent.findIndex(p => p.name === change.name);
    if (i < 0) upsertPresent.push(change);
    else upsertPresent[i] = { ...upsertPresent[i], ...change };
  }
  return [...patches.slice(0, -1), { ...last, upsertPresent }];
}
