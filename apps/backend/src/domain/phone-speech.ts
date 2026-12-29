import { isPhoneStageParenthetical } from "./dialogue-markup.js";
import { segmentMessage } from "./message-segments.js";

function stripLeadingPhoneStageParentheticals(line: string): string {
  let current = line;
  for (;;) {
    const match = /^([（(]([^）)\n]*)[）)]\s*)/u.exec(current);
    if (!match) return current;
    if (!isPhoneStageParenthetical(match[2] ?? "")) return current;
    current = current.slice(match[1]!.length);
  }
}

/** 兼容旧消息和截断的控制帧。过滤必须在分段、摘要截取和持久化之前执行。 */
export function stripPhoneControls(text: string) {
  return text
    .replace(/<(tool(?:_call|_result)?|system|control|channel|function_call|assistant)\b[^>]*(?:>[\s\S]*?(?:<\/\1\s*>|$)|$)/giu, "")
    .replace(/\[\[\s*(tool|system|channel|control|nd(?::[a-z0-9_-]+)?)\b[^\]]*\]\][\s\S]*?\[\[\s*\/\1\s*\]\]/giu, "")
    .replace(/\[\[\s*(?:nd:[a-z0-9_-]+|tool|system|channel|control)\s*\]\][\s\S]*$/giu, "")
    .replace(/\[\[\s*\/?(?:tool|system|channel|control|nd)\b[\s\S]*?(?:\]\]|$)/giu, "")
    .replace(/\[\/?(?:tool|system|channel|control)\b[^\]]*(?:\]|$)|【(?:系统|工具|控制)[^】]*(?:】|$)/giu, "")
    .replace(/<\/(?:tool(?:_call|_result)?|system|control|channel|function_call|assistant)\s*>/giu, "");
}

/** 短信在整条文案验收通过后才发布，避免半截演出标签进入气泡。 */
export function phoneSpeech(reply: string, options: { preserveChannelLabels?: boolean } = {}): string {
  const lines = stripPhoneControls(reply)
    .replace(/<(?:think|analysis|reasoning|narration|action|thought|subtext|stage)\b[^>]*>[\s\S]*?(?:<\/(?:think|analysis|reasoning|narration|action|thought|subtext|stage)\s*>|$)/giu, "")
    .replace(/<(?:sprite|outfit|emotion|voice|expression|performance)\b[^>]*(?:>|$)/giu, "")
    .replace(/\[\[\/?nd:[^\n]*?(?:\]\]|$)/giu, "")
    .split(/\r?\n/u);
  return lines.flatMap((line) => {
    const sourceText = options.preserveChannelLabels ? line : line.replace(/^\s*(?:\[短信\]|【短信】)\s*/u, "");
    const plain = stripLeadingPhoneStageParentheticals(sourceText)
      .replace(/^(?:【(?:旁白|心理|动作)】|(?:旁白|心理|动作)[：:]).*$/u, "")
      .replace(/^(?:[（(][^）)\n]*$|\*[^*\n]+$)/u, "")
      .replace(/\s+\*[^*\n]*$/u, "");
    const segments = segmentMessage(plain, "phone");
    const speech = segments.filter((segment) => segment.kind === "speech");
    const visible = speech.map((segment, index) => {
      const previous = speech[index - 1];
      const gap = previous === undefined ? "" : plain.slice(previous.endOffset, segment.startOffset);
      const space = /^\s+$/u.test(gap) ? gap : "";
      return space + segment.text;
    }).join("").trim();
    return visible || [];
  }).join("\n").trim();
}
