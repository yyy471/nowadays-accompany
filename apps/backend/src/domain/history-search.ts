import { z } from "zod";

// 字面匹配，空白分隔的关键词须全部出现。查询只在本次请求中使用。
export const historySearchSchema = z.object({
  query: z.string().trim().max(512).transform(text =>
    [...new Set(text.toLocaleLowerCase("zh-CN").split(/\s+/u).filter(Boolean))]).pipe(z.array(z.string()).max(32)),
  before: z.number().int().positive().safe().optional(),
  limit: z.number().int().positive().max(80).default(40),
  channel: z.enum(["scene", "phone"]).optional()
});
export type HistorySearch = z.infer<typeof historySearchSchema>;
export const roomHistorySearchSchema = historySearchSchema.extend({
  speaker: z.string().min(1).max(180).optional(),
  day: z.tuple([z.string().datetime(), z.string().datetime()]).optional()
}).strict().refine(input => input.query.length > 0 || input.speaker || input.day);
export type RoomHistorySearch = z.infer<typeof roomHistorySearchSchema>;
