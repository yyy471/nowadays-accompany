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

export interface DialogueSpan { start: number; end: number }
const stance = /但是|不过|可是|然而|改口|改成|改为|改到|转而|反悔|撤回|取消|作废|拒绝|算了|并非|不是|别|不|没|未|只有|除非|如果|要是|条件|才(?:会|能)|反过来|而是|另一个|最终|最后|更正|其实|改主意|决定|改由|换成|instead|except|\b(?:not|never|no|but|unless|decline|cancel)\b/iu;
const conditional = /如果|倘若|要是|只要|除非|只有|前提|条件|假设|假如|一旦|否则|(?:转述|他说|她说|引述|例如|举例|原话)[：:]?|\b(?:if|unless)\b/iu;
const reversal = /反悔|撤回|改口|更正|取消|作废|不同意|没(?:有)?(?:同意|答应)|不去|别去|不许|不准|拒绝|说错|改由|而是|不要|禁止|\b(?:cancel|decline|withdraw|instead)\b/iu;
export const hasDialogueStanceRisk = (text: string) => stance.test(text) || conditional.test(text) || reversal.test(text);
const quoteEnd: Record<string, string> = { "“": "”", "「": "」", "『": "』", "‘": "’", '"': '"' };
const gap = "［中段省略］";

export const emotionalCause = /因为|所以|缘故|害怕|担心|在意|介意|犹豫|纠结|争执|生气|误会|误解|冲突|失望|道歉|对不起|抱歉|补偿|弥补|原谅|接受|和好|释怀|仍然|改口|撤回|拒绝|不答应/u;

/** 只标记需要回到原话的关系判断，不用这些词推算任何一方的态度、好感或后续选择。 */
export function relationshipConclusion(text: string) {
  return /原谅|谅解|释怀|和解(?!释|答|决)|和好(?=$|[了如吧啦后时。，、；？！\s])|重归于好|重修旧好|言归于好|冰释前嫌|尽释前嫌|握手言和|一笑泯恩仇/u.test(text) ||
    /不再来往|断绝来往|绝交|决裂|形同陌路/u.test(text) ||
    /(?:误会|误解).{0,8}(?:解开|澄清|消除|解除|化解)|(?:双方|两人|彼此|我们|咱们|他们|你我).{0,12}说开(?=$|[了过啦吧后。，、；？！\s])/u.test(text) ||
    /(?:关系|感情|信任|隔阂|芥蒂|心结).{0,10}(?:如初|恢复|修复|重建|缓和|变淡|破裂|恶化|好转|消除|解开|消失|不变|没变)|(?:恢复|修复|重建|挽回|失去).{0,6}(?:关系|信任)/u.test(text) ||
    /(?:用户|玩家|角色|对方|双方|两人).{0,15}(?:道歉|认错|赔罪|致歉|误会|误解|会错意|理解错|澄清)/u.test(text) ||
    /(?:双方|两人|彼此|我们|他们|用户|玩家|角色|对方).{0,15}(?:疏远|亲近|亲密|生分|介意|放下了(?=$|[。，；！\s])|翻篇|不生气|不再计较|不再追究|回到从前|和以前一样)/u.test(text);
}

/** 展示按码点计，回查区间使用 UTF-16。只在成对引号之外选取完整分句，遇到歧义宁可回查。 */
export function selectDialogueSpans(text: string, limit = 65, policy: "dialogue" | "compaction" = "dialogue") {
  const unknown = () => ({ spans: [] as DialogueSpan[], display: "原文未展开，结论待核对", truncated: true, stancePreserved: false });
  const size = (value: string) => Array.from(value).length;
  if (size(text) <= limit) return { spans: [{ start: 0, end: text.length }], display: text, truncated: false, stancePreserved: true };
  const clauses: DialogueSpan[] = [];
  const quotes: string[] = [];
  let start = 0;
  const endAt = (end: number) => {
    if (end > start) clauses.push({ start, end });
    start = end;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quotes.at(-1) === ch) {
      quotes.pop();
      if (!quotes.length && !/[，,。！？!?；;]/u.test(text[i + 1] ?? "")) endAt(i + 1);
    } else if (quoteEnd[ch]) quotes.push(quoteEnd[ch]!);
    else if (/[”」』’]/u.test(ch)) return unknown();
    else if (!quotes.length && /[，,。！？!?；;\n]/u.test(ch) &&
        !(ch === "," && /\d/u.test(text[i - 1] ?? "") && /\d/u.test(text[i + 1] ?? ""))) endAt(i + 1);
    else if (!quotes.length && i > start && /[但不然可]/u.test(ch) && /^(?:但是|然而|不过|可是)/u.test(text.slice(i, i + 2))) endAt(i);
  }
  if (quotes.length) return unknown();
  endAt(text.length);
  const fragment = (span: DialogueSpan) => text.slice(span.start, span.end);
  const chosen = new Set<number>();
  const render = () => {
    const spans: DialogueSpan[] = [];
    for (const index of [...chosen].sort((a, b) => a - b)) {
      const part = clauses[index]!;
      if (spans.at(-1)?.end === part.start) spans.at(-1)!.end = part.end;
      else spans.push({ ...part });
    }
    const display = (spans[0]?.start ? "…" : "") + spans.map(fragment).join(gap) +
      (spans.at(-1)?.end === text.length ? "" : "…");
    return { spans, display, truncated: true, stancePreserved: true };
  };
  const add = (index: number) => {
    if (chosen.has(index)) return true;
    chosen.add(index);
    if (size(render().display) <= limit) return true;
    chosen.delete(index);
    return false;
  };
  // 不把“如果……才行”或他人引语剪成无条件的本人承诺。保留最后转折及其后续决定。
  const last = clauses.length - 1;
  // 后面的无关否定不能挤掉中间的撤回。关键立场无法一起保留时整条回查。
  for (let i = 0; i <= last; i++) {
    const clause = fragment(clauses[i]!);
    if (!reversal.test(clause)) continue;
    if (!add(i)) return unknown();
    if (i > 0 && /^(?:而是|改由)/u.test(clause) && !add(i - 1)) return unknown();
  }
  let pivot = last;
  while (pivot >= 0 && !stance.test(fragment(clauses[pivot]!))) pivot--;
  if (pivot >= 0) {
    if (!add(pivot)) return unknown();
    let left = pivot;
    while (left > 0 && !/[。！？!?\n]$/u.test(fragment(clauses[left - 1]!))) {
      left--;
      const before = fragment(clauses[left]!);
      if ((conditional.test(before) || /[：:]$/u.test(before) || /^(而是|改为|改成|改由)/u.test(fragment(clauses[left + 1]!))) &&
          !add(left)) return unknown();
    }
    if (pivot < last && !/[。！？!?\n]$/u.test(fragment(clauses[pivot]!)) && !add(pivot + 1)) return unknown();
  }
  if (policy === "compaction") {
    // 优先取可核对的金额与成对的起因、转折或修复。联动分句放不下就不把结论单独摘出。
    for (let i = last; i >= 0; i--) {
      const part = fragment(clauses[i]!);
      if (stance.test(part) || /金额|转账|付款|退款|[0-9]+\s*(?:万|千|元|块)/u.test(part)) add(i);
    }
    for (let i = last; i >= 0; i--) {
      const part = fragment(clauses[i]!);
      if (!emotionalCause.test(part)) continue;
      const pair = /因为|担心|犹豫|冲突|对不起|道歉|补偿/u.test(part) ? i + 1 : i - 1;
      const first = chosen.has(i);
      if (!add(i)) continue;
      if (pair >= 0 && pair <= last && !add(pair) && !first) chosen.delete(i);
    }
  }
  // 终句与关键立场都完整时，才允许补充前提。过长、无分界的高风险原件只给定位。
  if (!add(last) && (policy !== "compaction" || !chosen.size)) return unknown();
  let tail = 0;
  for (let i = last; i >= 0; i--) {
    const length = size(fragment(clauses[i]!));
    if (tail + length > limit * 0.52 || !add(i)) break;
    tail += length;
  }
  let head = 0;
  for (let i = 0; i < last; i++) {
    const length = size(fragment(clauses[i]!));
    if (head + length > limit * 0.28 || !add(i)) break;
    head += length;
  }
  for (const i of chosen) {
    if (i && !chosen.has(i - 1) && (conditional.test(fragment(clauses[i - 1]!)) ||
        /[：:]$/u.test(fragment(clauses[i - 1]!))) && !add(i - 1)) return unknown();
  }
  return render();
}
