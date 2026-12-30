import { AppError } from "./errors.js";
import { parseImportedWorldbook, worldbooksSchema, type Worldbook } from "./worldbook.js";

/** 只导出作者设定。运行时 ID、移动端授权和原图使用许可不随材料转移。 */
export function exportPortableWorldbook({ name, enabled, entries }: Worldbook) {
  return {
    format: entries.some(entry => entry.place || entry.visuals?.length) ? "nowadays-worldbook-v2" : "nowadays-worldbook-v1",
    book: {
      name, enabled,
      entries: entries.map(({ title, keywords, content, enabled, visibility, channels, activation, place, visuals,
        authorPriority, aliases, semanticPolicy, triggerMode, constant }) => ({
        title, keywords, content, enabled, visibility, channels, activation, place,
        authorPriority, aliases, semanticPolicy, triggerMode, constant,
        ...(visuals?.length && { visuals: visuals.map(v => ({ ...v, permission: "display" })) }),
      })),
    },
  };
}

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
  const entries = source.entries.map((entry, index) => {
    const raw=record(entry);
    const value:Record<string,unknown>={...(raw.triggerMode==="constant" || raw.constant===true || record(raw.activation).constant===true ? {keywords:[]} : {}),...raw};
    // 兼容作者使用的激活字段。仅归一化显式支持的条件，其余字段仍由严格材料格式校验。
    if (raw.use_regex===true || raw.selective===true) {
      const parsed=parseImportedWorldbook({fileName:file,data:{entries:[raw]}});
      const normalized=parsed.book?.entries[0];
      if (!normalized || parsed.disabledByRuleCount || parsed.skippedDetails.length || parsed.adjustedDetails.length)
        throw invalid("世界书激活规则无效",{file,index,diagnostics:parsed.disabledByRuleDetails});
      value.activation=normalized.activation;
      value.enabled=normalized.enabled;
      for (const key of ["use_regex","selective","secondary_keys","secondaryKeys","keysecondary","keySecondary",
        "selectiveLogic","selective_logic","disable","disabled"]) delete value[key];
    }
    return {...value,id:String(index)};
  });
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
