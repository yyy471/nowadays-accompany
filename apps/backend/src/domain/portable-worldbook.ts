import { AppError } from "./errors.js";
import { parseImportedWorldbook, worldbooksSchema } from "./worldbook.js";

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function invalid(message: string, details?: unknown): AppError {
  return new AppError(400, "ROLE_MODULE_IMPORT_INVALID_SOURCE", message, details);
}

/** 官方制作脚本与正式目录导入共用严格校验，独立第三方导入仍保留兼容提示。 */
export function parsePortableWorldbook(raw: unknown, id: string, file: string) {
  const data = record(raw);
  const source = record(data.book);
  if (!Array.isArray(source.entries) || "id" in source || source.entries.some(entry => "id" in record(entry))) {
    throw invalid("世界书材料须声明条目且不能包含运行时 ID", { file });
  }
  const entries = source.entries.map((entry, index) => ({ ...record(entry), id: String(index) }));
  const result = worldbooksSchema.safeParse([{ ...source, id, entries }]);
  if (!result.success) throw invalid("材料格式错误", { file, issues: result.error.issues.slice(0, 10) });
  const [book] = result.data;
  const expected = entries.some(entry => "place" in entry || "visuals" in entry) ? "nowadays-worldbook-v2" : "nowadays-worldbook-v1";
  if (data.format !== expected || Object.keys(data).length !== 2) throw invalid("世界书材料版本不匹配", { file });
  const parsed = parseImportedWorldbook({ fileName: file, data });
  if (!parsed.book || parsed.skippedDetails.length || parsed.adjustedDetails.length ||
      parsed.disabledByRuleCount || parsed.importedCount !== book!.entries.length) {
    throw invalid("世界书材料存在无法原样导入的条目", { file });
  }
  for (const entry of book!.entries) for (const v of entry.visuals ?? []) v.permission = "display";
  return { book: book!, data };
}
