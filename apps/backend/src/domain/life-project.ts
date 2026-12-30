import { classifyDialogueFact } from "./dialogue-fact-classifier.js";

export const projectGraph = {
  seed: ["exploring", "paused", "abandoned"],
  exploring: ["exploring", "working", "blocked", "paused", "reconsidered", "abandoned"],
  working: ["working", "completed", "blocked", "paused", "reconsidered", "abandoned"],
  blocked: ["resumed", "reconsidered", "abandoned"], paused: ["resumed", "reconsidered", "abandoned"],
  reconsidered: ["exploring", "resumed", "abandoned"], resumed: ["exploring", "working", "paused", "blocked", "abandoned"],
  completed: [], abandoned: [],
} as const;
export type ProjectStatus = keyof typeof projectGraph;
export type StepKind = "thought" | "draft" | "read" | "attempt" | "blocked" | "revision" | "decision";
export type ResultState = "planned" | "attempted" | "observed" | "produced";
export interface LifeProject {
  id: string; topic: string; title: string; motivation: string; status: ProjectStatus;
  question: string; reviewAt: string | null; revision: number;
}
export interface LifeProjectStep {
  id: string; projectId: string; executionId: string; kind: StepKind; description: string;
  result: ResultState; occurredAt: string; revision: number;
}
export function activeProject(status: ProjectStatus) {
  return ["seed", "exploring", "working", "resumed", "reconsidered"].includes(status);
}

const decisions = [
  ["paused", /决定(?:暂时)?(?:先)?(?:暂停|搁置)/u],
  ["abandoned", /决定(?:放弃|不再继续)/u],
  ["reconsidered", /决定重新考虑/u],
  ["resumed", /(?:决定|打算|想)?(?:重新开始|接着做|继续尝试|恢复练习|重新捡起)/u],
] as const;

/** 这里只识别候选变化。提交前仍须核对整条原件和本人意愿。 */
export function projectDecision(line: string) {
  for (const [status, pattern] of decisions) {
    const match = pattern.exec(line);
    if (match) return { status, marker: match[0], prefix: line.slice(0, match.index) };
  }
}

/** 回执只证明本步的动作。保留本人当时提到的细节，单列为未经核实的自述。 */
export function projectStepSummary(step: LifeProjectStep) {
  if (step.kind === "decision") {
    const decision = projectDecision(step.description);
    return {
      性质: decision?.marker.startsWith("决定") ? "自己当时的决定" : "当时的打算",
      摘记: decision?.status === "reconsidered" ? "重新考虑是否继续" : decision?.marker
    };
  }
  if (step.result === "planned") return { 性质: "仅有念头" };
  const receipt = {
    attempted: { 性质: "尝试过", 回执: "工作区写入或编辑成功" },
    observed: { 性质: "实际读过", 回执: "读到相关网页片段" },
    produced: { 性质: "留有草稿", 回执: "保存过材料版本" }
  }[step.result];
  return { ...receipt, 未经核实的自述: step.description };
}

/** 新意向与已有项目的改口都要看完整原话，不能把引语、假设或已收回的决定单独摘出来。 */
export function personalProjectChoice(note: string, line?: string) {
  const decision = line && projectDecision(line);
  if (line && decision) {
    // “决定不再继续”本身是肯定的决定。仅豁免本人作出的这一处，保留前后的否定、引述与反悔。
    if (!/^(?:我|自己)?(?:今天|这次|现在|还是|已经|已|刚刚?|终于|最终|正式|就){0,3}$/u.test(decision.prefix)) return false;
    const after = note.slice(note.indexOf(line) + line.length);
    if (/(?:改了?主意|改变主意|反悔|收回|当我没说|(?:还想|想|仍然|还是|打算|决定)(?:再|继续|接着|坚持))/u.test(after)) return false;
    note = note.replace(line, () => line.replace(decision.marker, "决定"));
    if (projectDecision(note)) return false;
  }
  const { statement } = classifyDialogueFact({
    speaker: "assistant", channel: "scene", form: "speech", quote: note.replace(/\n/gu, "。")
  }, false);
  // “还没动手”不否定想法，“不想再试”才否定想法。
  return (statement === "intention" || statement === "statement") &&
    !/[‘’'「」『』“”"《》]|复述|原句|例句|举例|比方|算了|作罢|搁置|暂停|放弃|别当真|才怪|开玩笑|反话|收回|变卦|反悔|撤销|仍然继续|还是继续/u.test(note) &&
    !/不|并非|没(?:有)?(?:想|打算|兴趣|决定)|未决定|无意|未必|别(?:再|学|试)/u.test(note);
}

export function newProjectTitle(note: string) {
  const interest = /(?:^|[。！？!\n])\s*(?:我|自己)?(?:想(?:试试|学)([\p{L}]{2,14})|对([\p{L}]{2,14}?)(?:很)?感兴趣)(?=[。，,！!；;]|$)/u.exec(note);
  const title = interest?.[1] ?? interest?.[2];
  return title && !/[吗呢么]$/u.test(title) && personalProjectChoice(note) ? title : undefined;
}

export function projectTransition(from: ProjectStatus, to: ProjectStatus, result: ResultState, kind: StepKind) {
  if (!(projectGraph[from] as readonly string[]).includes(to)) return false;
  if (to === "completed" && result !== "produced" && result !== "observed") return false;
  if (to === "working" && from !== "working" && result === "planned") return false;
  return ({
    thought: ["planned"], decision: ["planned"], draft: ["produced"], revision: ["produced"],
    read: ["observed"], attempt: ["attempted"], blocked: ["attempted"]
  } as Record<StepKind, ResultState[]>)[kind].includes(result);
}
