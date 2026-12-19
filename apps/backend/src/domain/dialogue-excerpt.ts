/** 不让截断后的半句话看起来像完整结论。日期、消息来源及中断标记由外层保留。 */
export function projectDialogueExcerpt(text: string, limit: number) {
  if (text.length <= limit) return { display: text, source: text };
  const marker = "［中段省略］";
  if (limit <= marker.length) return { display: limit > 0 ? "…" : "", source: "" };
  // 计数与调用方一致用 UTF-16，但边界不切开代理对。首尾留给前提和末尾的改口。
  const left = Math.floor((limit - marker.length) / 2);
  const right = text.length - (limit - marker.length - left);
  const start = text.slice(0, left).replace(/[\uD800-\uDBFF]$/u, "");
  const end = text.slice(right).replace(/^[\uDC00-\uDFFF]/u, "");
  // 标记只用于展示。检索不能命中标记本身，也不能把两端原文拼成一个词。
  return { display: start + marker + end, source: start + "\n" + end };
}

export function boundedDialogueExcerpt(text: string, limit: number): string {
  return projectDialogueExcerpt(text, limit).display;
}
