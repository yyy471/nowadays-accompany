import { QUOTE_PAIRS } from "./dialogue-markup.js";
import { WRITTEN_QUOTE_SUFFIXES } from "./message-segments.js";

export type SegmentFormat = "dialogue" | "markdown" | "literal" | "undecided";
export type StableBoundary = "line" | "sentence" | "quote" | "action";
const ACTION_CLOSE: Readonly<Record<string, string>> = { "（": "）", "(": ")", "【": "】" };

/** 只保存当前行的语法状态。lookahead 表示本字符尚未消费，最多保留闭引号及两个后继字。 */
export class SegmentStability {
  private readonly quotes: string[] = [];
  private readonly actions: string[] = [];
  private prefix = "";
  private previous = "";
  private lineOnly = false;
  private block = false;
  private blockPrefix = "";
  format: SegmentFormat = "undecided";

  /** 不能确定是行内格式还是演出标记时，整行交给兼容解析器。 */
  waitForLine() { this.lineOnly = true; }

  scan(text: string, i: number, final: boolean): StableBoundary | "lookahead" | undefined {
    const char = text[i]!;
    const next = text[i + 1];
    if (this.block) {
      // 一旦确认围栏或结构化首符，就不再检查块内的标点与演出指令。
      if (this.blockPrefix.length < 3) {
        this.blockPrefix += char;
        if (/^(?:`{3}|~{3})$/u.test(this.blockPrefix)) this.format = "markdown";
        if (/^\{\s*["}]/u.test(this.blockPrefix)) this.format = "literal";
      }
      return;
    }
    if (char === "\n" || char === "\r") {
      if (this.quotes.length || this.actions.length) {
        this.block = true;
        return;
      }
      this.prefix = this.previous = "";
      this.lineOnly = false;
      return "line";
    }

    // 表头、列表首项、标题或配置首行可能要等后续行才能确认，禁止按其中的句号提前发布。
    if (!this.quotes.length && !this.actions.length) {
      const head = this.prefix + char;
      if (char === "|" || (!this.prefix && !this.lineOnly && /[#[{`~<>]/u.test(char)) ||
          (char === ":" && /^[\w.-]+$/u.test(this.prefix)) || head === "---" ||
          (/[ \t]/u.test(char) && /^(?:[-+>]|\d+\)|(?:export +)?(?:async +)?function|(?:async +)?def)$/u.test(this.prefix)) ||
          (char === "." && /^\d+$/u.test(this.prefix) && /[ \t]/u.test(next ?? ""))) {
        this.block = true;
        this.blockPrefix = head;
        this.format = "undecided";
        return;
      }
      if ((char === ":" || char === "：") && /^(?:旁白|台词|对白)\s*$/u.test(this.prefix)) this.lineOnly = true;
    }
    if (this.lineOnly) return;

    if (this.quotes.length) {
      if (char === this.quotes.at(-1)) {
        if (this.quotes.length === 1) {
          const suffix = text.slice(i + 1, i + 4);
          if (!final && WRITTEN_QUOTE_SUFFIXES.some(word => word.startsWith(suffix) && word !== suffix)) {
            return "lookahead";
          }
          this.quotes.pop();
          this.previous = char;
          if (WRITTEN_QUOTE_SUFFIXES.some(word => suffix.startsWith(word))) return;
          return next === "\n" || next === "\r" ? undefined : "quote";
        }
        this.quotes.pop();
      } else if (QUOTE_PAIRS[char]) this.quotes.push(QUOTE_PAIRS[char]!);
      return;
    }

    if (char === "*" && !next && !final) return "lookahead";
    if (char === "*" && next === "*") {
      // 重音可紧贴星号动作的开头、结尾，未闭合前不能解释为两个动作。
      this.actions.length = 0;
      this.lineOnly = true;
      return;
    }
    if (this.actions.length) {
      if (char === this.actions.at(-1)) {
        this.actions.pop();
        if (!this.actions.length) {
          this.previous = char;
          return "action";
        }
      } else if (this.actions.at(-1) !== "*" && ACTION_CLOSE[char]) {
        this.actions.push(ACTION_CLOSE[char]!);
      }
      return;
    }
    if (char === "." && !next && !final) return "lookahead";
    if (this.prefix.length < 64 && (this.prefix || !/\s/u.test(char))) this.prefix += char;
    const previous = this.previous;
    this.previous = char;
    if (QUOTE_PAIRS[char]) {
      this.quotes.push(QUOTE_PAIRS[char]!);
    } else if (char === "*" && this.prefix === "*" && /[ \t]/u.test(next ?? "")) {
      this.block = true;
      this.format = "undecided";
    } else if (char === "*" || ACTION_CLOSE[char]) {
      this.actions.push(ACTION_CLOSE[char] ?? "*");
    } else if (char === '"' || char === "`" || char === "[" || (char === "_" && previous === "_")) {
      this.lineOnly = true;
    } else if (/[。！？!?]/u.test(char) || (char === "." && /\s/u.test(next ?? ""))) {
      return "sentence";
    }
  }
}
