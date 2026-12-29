import { z } from "zod";
import type { Agreement } from "../../../../domain/scene-agreement.js";
export { agreementSchema, type Agreement } from "../../../../domain/scene-agreement.js";
import type { BuiltinSceneGroupKey, ResolvedDialoguePreset } from "../../../../domain/dialogue-preset.js";
import { goalStepSchema } from "../../../../domain/goal-evidence.js";
import { sceneLedgerPatchSchema, type SceneLedgerPatch, type WindowSceneState } from "../../../../domain/scene-ledger.js";

export interface SceneExtractionInput {
  readonly roleName: string;
  readonly userLines: readonly string[];
  readonly reply: string;
  readonly scene: WindowSceneState;
  readonly preset: ResolvedDialoguePreset;
}

export interface SceneExtractionResult {
  readonly patch: SceneLedgerPatch | null;
  /** 双方原话只在本次执行中核验，不进入诊断。 */
  readonly agreement?: Agreement;
  /** 只返回固定错误码，不把原文、模型输出或校验器错误带回诊断。 */
  readonly rejected: readonly string[];
  /** 有明确字段归属的拒绝只影响该字段。缺省表示未能解析响应。 */
  readonly rejectedFields?: readonly DiagnosticField[];
  /** 可选的细分拒绝诊断原因（如超长或超预算），不改变既有 rejected 错误码契约。 */
  readonly diagnosticReason?: string;
}

// 共用同一份字段表生成提示和检查写权。其余键（包括潜台词、身份、授权和阶段）一概不接收。
export const fieldGroups = {
  storyTime: "time_and_scene", location: "time_and_scene", subLocation: "time_and_scene",
  fixedAppearance: "time_and_scene", weather: "time_and_scene", lightingAndEnv: "time_and_scene",
  position: "present_and_spatial", action: "present_and_spatial", mood: "present_and_spatial",
  holding: "present_and_spatial", release: "present_and_spatial", spatialRelations: "present_and_spatial",
  attire: "present_and_spatial",
  appearance: "character_profiles", clothing: "character_profiles",
  npcArrive: "character_profiles", npcLeave: "character_profiles",
  tone: "relationship_and_tone", note: "notes",
} as const satisfies Record<string, BuiltinSceneGroupKey>;

export type ExtractionField = keyof typeof fieldGroups;

export type DiagnosticField = ExtractionField | "relationshipDynamics" | "goal" | "unknown" | "response";
export interface ExtractionMetrics {
  candidateCount: number;
  appliedFields: DiagnosticField[];
  rejectedByField: Partial<Record<DiagnosticField, number>>;
}

const shortText = z.string().trim().min(1).max(96).regex(/^[^\p{C}<>\[\]{}]+$/u);
const step = goalStepSchema.extract(["intent", "proposal", "accepted", "started", "done", "changed", "declined"]);
const source = z.string().regex(/^(?:U[1-9]\d?|R1)$/u);
const title = shortText.min(2).max(48);
export const goalEventSchema = z.strictObject({ title, source, quote: shortText.min(2), step });
export type GoalEvent = z.infer<typeof goalEventSchema>;

// 仅用于读取旧输出。统一投影后与新格式使用同一条证据校验路径。
export const legacyGoalSchema = goalEventSchema.omit({ title: true }).extend({
  field: z.literal("goal"), value: title,
}).transform(({ source, quote, step, value }) => ({ title: value, source, quote, step }));
export const changeSchema = z.strictObject({
  field: z.enum(Object.keys(fieldGroups) as ExtractionField[]),
  source,
  quote: shortText.min(2),
  value: shortText,
  name: shortText.max(80).optional(),
  ongoing: z.boolean().optional(),
}).refine(c => (c.field === "appearance" || c.field === "clothing" || c.field === "npcArrive" || c.field === "npcLeave") === !!c.name)
  .refine(c => c.ongoing === undefined || c.field === "action");
export type SceneChange = z.infer<typeof changeSchema>;

// 辅助调用边界和宿主提交前共用。领域补丁为兼容旧卡会忽略未知键，这里必须连同嵌套越权一起拒绝。
const time = sceneLedgerPatchSchema.shape.timeAndScene.unwrap().pick({
  storyTime: true, location: true, subLocation: true, fixedAppearance: true, weather: true, lightingAndEnv: true,
}).strict();
const person = z.strictObject({
  name: shortText.max(80), kind: z.enum(["role", "protagonist"]),
  action: shortText.optional(), actionOngoing: z.boolean().optional(),
  position: shortText.optional(), holding: z.union([shortText, z.literal("")]).optional(),
  mood: shortText.optional(),
}).refine(p => p.action || p.position || p.holding !== undefined || p.mood);
const profile = z.strictObject({
  name: shortText.max(80), appearance: shortText.optional(), clothing: shortText.optional(),
  status: z.enum(["present", "offscreen"]).optional(),
}).refine(p => p.appearance || p.clothing || p.status);
const roleAttirePatch = z.strictObject({
  state: z.enum(["intact", "modified"]),
  effectiveClothing: shortText.optional(),
}).refine(a => a.state === "intact" || !!a.effectiveClothing);
const goal = z.strictObject({
  title, progress: shortText, basis: shortText.min(2),
  status: z.enum(["active", "completed"]), step,
}).refine(g => g.progress === g.basis && g.basis.includes(g.title) && (g.status === "completed") === (g.step === "done"));

export const extractedPatch = z.strictObject({
  roleAttire: roleAttirePatch.optional(),
  timeAndScene: time.refine(t => Object.keys(t).length && Object.values(t).every(v => shortText.safeParse(v).success)).optional(),
  upsertPresent: z.array(person).min(1).max(2).optional(),
  spatialRelations: shortText.optional(),
  characterProfiles: z.array(profile).min(1).max(12).optional(),
  upsertGoals: z.array(goal).min(1).max(12).optional(),
  relationshipAndTone: z.strictObject({ tone: shortText }).optional(),
  appendNotes: z.array(shortText).min(1).max(12).optional(),
});
