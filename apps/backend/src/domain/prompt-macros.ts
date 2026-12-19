/**
 * 全系统统一模板宏与注释解析器（DL-240 / DL-235）：
 * - 统一剥离酒馆/作者注释宏 `{{// ...}}`，绝不将其送入模型上下文；
 * - 统一替换 `{{char}}`（当前角色名）、`{{user}}` / `((user))`（用户称呼，未设置回退为「你」）与
 *   基于冻结本地时钟的日期/时间宏（`{{date}}`、`{{time}}`、`{{weekday}}`、`{{today}}`）。
 */

export interface PromptMacroContext {
  roleName: string;
  userName?: string;
  localDate?: string;
  localTime?: string;
  weekday?: string;
}

/** 剥离模板中的注释，注释内部可以引用其它宏作为示例。 */
export function stripPromptComments(text: string): string {
  const openings = /\{\{\s*\/\//gu;
  const braces = /\{\{|\}\}/gu;
  const kept: string[] = [];
  let offset = 0;
  for (let opening = openings.exec(text); opening !== null; opening = openings.exec(text)) {
    kept.push(text.slice(offset, opening.index));
    braces.lastIndex = openings.lastIndex;
    let depth = 1;
    for (let brace = braces.exec(text); brace !== null; brace = braces.exec(text)) {
      depth += brace[0] === "{{" ? 1 : -1;
      if (depth === 0) break;
    }
    if (depth !== 0) return kept.join("");
    offset = openings.lastIndex = braces.lastIndex;
  }
  kept.push(text.slice(offset));
  return kept.join("");
}

/** 含时钟的材料随本轮投递，注释中的示例不影响稳定分层。 */
export function hasPromptClock(text: string): boolean {
  return /\{\{\s*(?:time|date|today|weekday)\s*\}\}/iu.test(stripPromptComments(text));
}

/** 渲染文本中的统一模板宏并剥离注释。 */
export function renderPromptMacros(
  text: string,
  ctx: PromptMacroContext,
): string {
  const withoutComments = stripPromptComments(text);
  const userLabel =
    typeof ctx.userName === "string" && ctx.userName.trim().length > 0
      ? ctx.userName.trim()
      : "你";
  return withoutComments.replace(
    /\{\{\s*(char|user|date|today|time|weekday)\s*\}\}|\(\(\s*user\s*\)\)/giu,
    (match, rawMacro: string | undefined) => {
      if (!rawMacro) return userLabel;
      switch (rawMacro.toLowerCase()) {
        case "char":
          return ctx.roleName;
        case "user":
          return userLabel;
        case "date":
        case "today":
          return ctx.localDate ?? match;
        case "time":
          return ctx.localTime ?? match;
        case "weekday":
          return ctx.weekday ?? match;
        default:
          return match;
      }
    },
  );
}
