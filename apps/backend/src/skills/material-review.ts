import { z } from "zod";
import { AppError } from "../domain/errors.js";

export const judgmentSchema = z.strictObject({
  pass: z.boolean(),
  issues: z.array(z.string().trim().min(1).max(800)).max(12),
}).refine(x => x.pass === (x.issues.length === 0));

export type Judgment = z.infer<typeof judgmentSchema>;

export interface Rehearsal {
  stageId: string;
  question: string;
  answer: string;
}

const dialogue = z.strictObject({ user: z.string().trim().min(1).max(800), role: z.string().trim().min(1).max(800) });
const pair = z.strictObject({ positive: dialogue, negative: dialogue }).refine(
  p => p.positive.user !== p.negative.user || p.positive.role !== p.negative.role);
export interface TransitionTest {
  stageId: string;
  examples: z.infer<typeof pair>;
  decisions: (string | null)[];
}

export interface MaterialReview {
  brief?: string;
  outline?: Judgment;
  stages?: Record<string, Judgment>;
  collection?: Judgment;
  trials?: Rehearsal[];
  transitions?: TransitionTest[];
  verdict?: Judgment;
  approvedDigest?: string;
}

function decode<T>(text: string, schema: z.ZodType<T>): T {
  const plain = text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/iu, "$1");
  try {
    return schema.parse(JSON.parse(plain));
  } catch {
    throw new AppError(409, "MATERIAL_REVIEW_INVALID", "审稿结论或试演用例不完整，请按当前稿次继续复审");
  }
}

export const parseJudgment = (text: string) => decode(text, judgmentSchema);
export const parseCases = (text: string) => decode(text, pair);

// 同一稿次中的每个位置只允许替换一次，避免前一次修改把后续目标挤到别的段落。
export const editsSchema = z.array(z.strictObject({
  first: z.number().int().positive(), last: z.number().int().positive(),
  content: z.string().max(100000),
})).min(1).max(64);

export function editLines(source: string, edits: z.infer<typeof editsSchema>) {
  const lines = source.split("\n");
  let next = lines.length + 1;
  for (const { first, last, content } of [...edits].sort((a, b) => b.first - a.first)) {
    if (last < first || last >= next) throw new AppError(400, "MATERIAL_EDIT_RANGE", "行号重叠或越界，请读回最新稿件");
    lines.splice(first - 1, last - first + 1, ...(content === "" ? [] : content.split("\n")));
    next = first;
  }
  const result = lines.join("\n");
  if (result.length > 400000) throw new AppError(400, "MATERIAL_EDIT_SIZE", "单个文件过长");
  return result;
}
