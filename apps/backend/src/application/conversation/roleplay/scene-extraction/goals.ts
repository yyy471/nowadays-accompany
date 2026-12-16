import { groundedGoal, type GoalEvidenceContext } from "../../../../domain/goal-evidence.js";
import type { SceneLedgerPatch } from "../../../../domain/scene-ledger.js";
import type { GoalEvent, SceneExtractionInput } from "./contract.js";

type GoalPatch = NonNullable<SceneLedgerPatch["upsertGoals"]>[number];

/**
 * 保留独立的目标证据，不从站位、气氛或动作字段推断进展。
 * 临时编号只用于核验发言人和原句。入库时由宿主重新对照真实消息序号。
 */
export function projectGoals(input: SceneExtractionInput, sources: ReadonlyMap<string, string>,
  events: readonly GoalEvent[], rejected: string[]): GoalPatch[] {
  if (!events.length) return [];
  if (!input.preset.enabledBuiltinGroups.has("goals")) {
    rejected.push("DISABLED_GROUP");
    return [];
  }
  const ids = [...sources.keys()];
  const lines: GoalEvidenceContext["lines"] = ids.map((id, index) =>
    ({ source: id === "R1" ? "self" : "user", sequence: index + 1, text: sources.get(id)! }));
  const context: GoalEvidenceContext = { lines, checkProgress: true, assisted: true };
  const verified: { patch: GoalPatch; sequence: number; offset: number; end: number }[] = [];
  for (const { title, quote, source, step } of events) {
    const line = lines[ids.indexOf(source)];
    const offset = line?.text.indexOf(quote) ?? -1;
    const matches = input.scene.goals.filter(goal => quote.includes(goal.title));
    const previous = matches[0];
    if (!line || offset < 0 || !quote.includes(title) || matches.length > 1 ||
        (previous && (previous.title !== title || previous.status === "completed"))) {
      rejected.push("INVALID_EVIDENCE");
      continue;
    }
    const patch: GoalPatch = { title, progress: quote, basis: quote, step, status: step === "done" ? "completed" : "active" };
    const checked = groundedGoal(previous, patch, context);
    if (!checked || checked === previous || checked.lastStep?.source !== line.source ||
        checked.lastStep.sequence !== line.sequence || checked.lastStep.step !== step ||
        checked.title !== title || checked.progress !== quote || checked.status !== patch.status) {
      rejected.push("INVALID_EVIDENCE");
      continue;
    }
    verified.push({ patch, sequence: line.sequence, offset, end: offset + quote.length });
  }
  // 一个题名只有一份轮末状态，一句原话也不能同时替多个目标证明进展。
  return verified.flatMap(entry => {
    if (verified.some(other => other !== entry && (other.patch.title === entry.patch.title ||
        (other.sequence === entry.sequence && other.offset < entry.end && entry.offset < other.end)))) {
      rejected.push("CONFLICTING_CHANGE");
      return [];
    }
    return [entry.patch];
  });
}
