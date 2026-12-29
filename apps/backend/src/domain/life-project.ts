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
export function projectTransition(from: ProjectStatus, to: ProjectStatus, result: ResultState, kind: StepKind) {
  if (!(projectGraph[from] as readonly string[]).includes(to)) return false;
  if (to === "completed" && result !== "produced" && result !== "observed") return false;
  if (to === "working" && from !== "working" && result === "planned") return false;
  return ({
    thought: ["planned"], decision: ["planned"], draft: ["produced"], revision: ["produced"],
    read: ["observed"], attempt: ["attempted"], blocked: ["attempted"]
  } as Record<StepKind, ResultState[]>)[kind].includes(result);
}
