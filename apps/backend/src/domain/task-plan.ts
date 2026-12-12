import { z } from "zod";

const text = z.string().trim().min(1).max(500);
const fieldMap = z.record(z.string().min(1).max(100), z.union([z.string().max(500), z.boolean(), z.number().finite(), z.null()]))
  .refine(map => Object.keys(map).length > 0 && Object.keys(map).length <= 16);

export const planStepSchema = z.strictObject({
  key: z.string().regex(/^[\p{L}\p{N}_-]{1,48}$/u),
  goal: text,
  check: z.enum(["result", "readback", "probe", "review"]),
  tool: z.string().trim().min(1).max(128).optional(),
  target: fieldMap.optional(),
  expected: fieldMap.optional(),
}).superRefine((step, ctx) => {
  if (step.check === "review") {
    if (step.tool || step.expected || step.target) ctx.addIssue({code:"custom", message:"独立复核使用候选稿和步骤目标"});
  } else if (!step.tool || step.tool === "task_control") {
    ctx.addIssue({code:"custom", message:"工具步骤需要真实的工具名"});
  } else if (step.check !== "result" && (!step.expected || !step.target)) {
    ctx.addIssue({code:"custom", message:"回读或探测须指定目标参数及回执中应出现的字段"});
  }
});

export const taskPlanSchema = z.strictObject({
  action: z.literal("plan"),
  mode: z.enum(["planned", "reviewed"]),
  delivery: z.literal("text").optional(),
  continueUntil: z.literal("verified").optional(),
  steps: z.array(planStepSchema).min(1).max(16),
}).refine(p => new Set(p.steps.map(s => s.key)).size === p.steps.length, "步骤 key 不能重复")
  .refine(p => p.mode === "planned" || p.steps.some(s => s.check === "review"), "精修计划必须包含独立复核步骤")
  .refine(p => !p.delivery || p.steps.at(-1)?.check === "review", "正文交付必须以独立复核收尾");

export type TaskPlan = z.infer<typeof taskPlanSchema>;
export type TaskStep = TaskPlan["steps"][number];
export const taskReviewSchema = z.strictObject({
  decision: z.enum(["pass","revise","insufficient"]),
  feedback: z.string().trim().min(1).max(2000),
});
export type TaskReview = z.infer<typeof taskReviewSchema>;

/** 只匹配本次工具真实提供的顶层标量，拒绝缺失、原型字段和类型转换。 */
export function matchesFields(value: unknown, fields: TaskStep["expected"]): boolean {
  if (fields === undefined) return true;
  if (!value || typeof value !== "object") return false;
  return Object.entries(fields).every(([k,v]) => Object.hasOwn(value,k) && (value as Record<string,unknown>)[k] === v);
}
