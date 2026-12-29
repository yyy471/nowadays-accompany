import { stripPhoneControls } from "./phone-speech.js";
import type { MobileMessage } from "./mobile.js";

const graphemes = new Intl.Segmenter("zh", { granularity: "grapheme" });
const control = /[<>{}\u0000-\u0009\u000b-\u001f\u007f\u200b\u202a-\u202e\u2066-\u2069]|\[\[|【(?:工具|系统|控制)|\[(?:tool|system|channel|control)/iu;

// 所有偏移都是 JS/Kotlin 共用的 UTF-16 下标。正式正文始终只有一份。
export function segmented(m: MobileMessage): MobileMessage {
  if (m.sender !== "role") return m;
  const text = stripPhoneControls(m.text).trim() || "[消息不可用]";
  if (text !== m.text) {
    const { segments, segmentsVersion, ...message } = m;
    m = { ...message, text };
  }
  if (text.length > 8192 || /[\uD800-\uDFFF]/u.test(text) || control.test(text)) return m;
  const cuts = [0];
  for (const { segment, index } of graphemes.segment(text)) {
    if (cuts.length === 4) break;
    if (index && /[。！？!?…\n]/u.test(text[index - 1]!) &&
        !/^[\s。！？!?…"”’」]/u.test(segment) && text.slice(cuts.at(-1), index).trim()) cuts.push(index);
  }
  if (cuts.length < 2 || !text.slice(cuts.at(-1)).trim()) return m;
  return { ...m, segmentsVersion: 1, segments: cuts.map((startOffset, ordinal) => {
    const endOffset = cuts[ordinal + 1] ?? text.length;
    return { segmentId: m.messageId + "-" + m.revision + "-" + ordinal, ordinal, startOffset, endOffset,
      pauseAfterMs: endOffset === text.length ? 0 : Math.min(800, 280 + (endOffset - startOffset) * 16) };
  }) };
}
