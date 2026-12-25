import { z } from "zod";
import { entryPoint, type ImportReference } from "./novel-events.js";
import { modelIdentity } from "./model-directory.js";
import { writingSelection, type WritingStyle } from "./writing-style.js";
import type { StoryCosts, StoryPlan } from "./story.js";

export const readingOptions = z.object({
  mode: z.enum(["separate", "blend", "none"]),
  focus: z.array(z.enum(["all", "dialogue", "narrative", "action"])).min(1).max(8),
  entry: entryPoint.optional(),
  wholeStyle: z.boolean().default(false),
}).strict();
export type ReadingOptions = z.infer<typeof readingOptions>;
export const extractionSettings = readingOptions.extend({
  model: modelIdentity,
  writing: writingSelection.optional(),
}).strict();
export type ExtractionSettings = z.infer<typeof extractionSettings>;
export type ResumeInfo = { id: string; completed: number; ready: boolean };
export const extractionRequest = extractionSettings.extend({
  requestId: z.uuid(),
  calls: z.int().positive(),
}).strict();
export type ExtractionRequest = z.infer<typeof extractionRequest>;

export const writingTrial = z.object({
  requestId: z.uuid(),
  model: modelIdentity,
  mode: z.enum(["short", "scene", "story"]),
  text: z.string().trim().min(1).max(12000),
  character: z.string().trim().max(8000).default(""),
  next: z.string().trim().max(1200).default(""),
  length: z.int().min(100).max(8000).default(600),
  choices: z.array(writingSelection.nullable()).min(1).max(2),
}).strict();
export type WritingTrial = z.infer<typeof writingTrial>;
export type WritingStep = { label: string; current: number; total: number; reused: boolean };
export type StyleExtractionQualitySummary = {
  cardId: string;
  grade: "good" | "partial" | "minimal";
  warnings: string[];
};
export type Extraction = {
  cards: WritingStyle[];
  quality?: StyleExtractionQualitySummary[];
  story?: { plan: StoryPlan; ref: ImportReference };
};
export type TrialResult = { texts: string[] };
export type Metered<T> = T & { costs: StoryCosts };
export function trialParts(input: Pick<WritingTrial, "length" | "mode">) {
  return input.mode === "story" ? Math.ceil(input.length / 2000) : 1;
}
export function trialCalls(input: Pick<WritingTrial, "length" | "mode" | "choices">) {
  const parts = trialParts(input);
  return parts * input.choices.length + Number(parts > 1);
}
