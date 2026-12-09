import { MESSAGE_CHANNEL_LABELS } from "./model.js";

const labels = Object.values(MESSAGE_CHANNEL_LABELS);

/** 用户在当前消息写出字面标记时，由其排版要求决定正文，不把该字面量当内部提示剥除。 */
export function mentionsReplyChannelLabel(text: string): boolean {
  return labels.some((label) => text.includes(label));
}

/** 剥除每段模型输出开头复写的独立渠道标签。第一个普通字符出现时立刻放行。 */
export class ReplyChannelHeaderParser {
  private pending = "";
  private complete = false;
  strippedChars = 0;

  push(chunk: string): { text: string } {
    if (this.complete) return { text: chunk };
    this.pending += chunk;
    for (;;) {
      const head = this.pending.trimStart();
      const indent = this.pending.length - head.length;
      if (indent > 16) return this.release();
      if (labels.some((label) => label.startsWith(head))) return { text: "" };
      const label = labels.find((candidate) => head.startsWith(candidate));
      if (label === undefined) return this.release();

      const after = head.slice(label.length);
      const newline = /^[ \t]*(?:\r\n|\n|\r(?=[^\n]))/u.exec(after)?.[0];
      if (newline === undefined) {
        return /^[ \t]{0,16}\r?$/u.test(after) ? { text: "" } : this.release();
      }
      const consumed = indent + label.length + newline.length;
      this.strippedChars += consumed;
      this.pending = this.pending.slice(consumed);
    }
  }

  flush(): { text: string } {
    const tail = this.pending.trimStart();
    if (labels.some((label) => tail.startsWith(label) && /^[ \t]*\r?$/u.test(tail.slice(label.length)))) {
      this.strippedChars += this.pending.length;
      this.pending = "";
    }
    return this.release();
  }

  private release(): { text: string } {
    const text = this.pending;
    this.pending = "";
    this.complete = true;
    return { text };
  }
}
