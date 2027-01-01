import { QUOTE_PAIRS } from "./dialogue-markup.js";
import { actionSpeechSource, performedSpeech, publicRoomSceneText, scanPlayerInput } from "./player-input.js";

const conditional = /假如|假设|要是|如果|举(?:个)?例|比如说|万一|打个比方/u;

/** 原话的条件可能放在后半句，单看拆开的前半句不能确认同意。 */
export function conditionalSentences(speech: string) {
  return speech.split(/[。；;！!\n]+/u).filter(s => conditional.test(s) || /只要|前提是|条件是/u.test(s));
}
const reported = /听说|据说|转述|复述|引用|原话|写着|写道|消息说|说我|问我|(?:他|她|有人|别人|小\p{Script=Han})说/u;
const thirdParty = /同事|朋友|室友|同学|家人|妈妈|爸爸|妹妹|哥哥|姐姐|弟弟|老板|别人|^[他她]|[他她](?:叫|让|问|说|提醒|通知)/u;
const reportLead = /(?:转述|原话是|写着|写道|[^我]说|[对跟]我说|告诉我|发来消息)[：:，,\s]*$/u;
const reportTail = /^\s*(?:[，,]\s*)?(?:这句(?:话)?)?是?(?:他|她|朋友|同事|老板|别人|小\p{Script=Han})(?:说[的道]?|的原话)(?=[，,。；;！!\s]|$)/u;
const pairs: Readonly<Record<string, string>> = { ...QUOTE_PAIRS, "‘": "’", '"': '"' };

// 故事中可先写第一人称动作或交代说话对象，再接台词。只用于判定说话人，不构成任何授权。
const playerNarration = /^我(?:[^。！？“”\n]{1,46}[，,]\s*|(?:对|向|跟|朝)[^。！？，,“”\n]{1,20})(?:说|问|回答|答道|说道|问道|喊道)[：:，,]$/u;

/** 只解包独立台词。先屏蔽整段引述和嵌套引号，避免其中的标点把后半段变成本人原话。 */
function playerSpeech(text: string, storyLines?: ReadonlySet<number>) {
  const parts: string[] = [], closing: string[] = [];
  let start = 0, directStart = -1, attributed = false;
  const visible = () => !closing.length || directStart >= 0 && closing.length === 1;
  for (const { 0: mark, index } of text.matchAll(/\*[^*]+\*|[“”「」『』‘’"]/gu)) {
    const before = text.slice(start, index);
    start = index + mark.length;
    const wasVisible = visible();
    if (wasVisible) parts.push(before);
    if (!closing.length && /[。；;！!\n]/u.test(before)) attributed = false;
    if (mark.startsWith("*")) {
      if (!wasVisible) continue;
      parts.push(storyLines && !/[“「『‘"]/u.test(mark) ? mark : "，");
      const cue = actionSpeechSource(mark.slice(1, -1));
      attributed ||= reportLead.test(before) || conditional.test(mark) || cue === "uncertain" ||
        /代读|念出|模仿/u.test(mark) || (!cue && (reported.test(mark) || /[^我*]说/u.test(mark)));
    } else if (mark === closing.at(-1)) {
      closing.pop();
      if (wasVisible) {
        // 后置的“她说”也约束引号内的全部分句。
        const tail = text.slice(start);
        if (reportTail.test(tail)) parts.length = directStart;
        else if (storyLines) parts.push(mark);
        if (!storyLines && !/^\s*[?？]/u.test(tail)) parts.push("，");
        directStart = -1;
      } else if (visible()) {
        // 引述保留空引号作为边界，区别于“朋友说，……”这种尚未结束的转述。
        parts.push(mark, "，");
      }
    } else if (pairs[mark]) {
      if (!closing.length) {
        const ownLine = storyLines && (storyLines.has(index + 1) || playerNarration.test(before.trim()));
        if (!ownLine) attributed ||= reportLead.test(before) ||
          !/(?:^|[。；;！!？?\n])(?:我(?:说|说道|回答)[：:，,]?)?$/u.test(before.trimEnd());
        if (!attributed) directStart = parts.length;
      }
      closing.push(pairs[mark]!);
      if (wasVisible) parts.push(visible() && !storyLines ? "，" : mark);
    } else return "";
  }
  return closing.length ? "" : parts.join("") + text.slice(start);
}

/** 故事只遮去转引。保留原动作和台词的标点，避免将问句中的引文切成独立的决定。 */
export function storyChoiceSource(text: string) {
  if (!/[“「『‘"]/u.test(text)) return text;
  const input = publicRoomSceneText(text);
  const lines = performedSpeech(input, "restriction") ?? [];
  return playerSpeech(input, new Set(lines.filter(p => p.kind === "speech" && p.marked).map(p => p.from)));
}

/** 明确拒绝需要核对整段本人台词，正向证据则必须来自同一条有效分句。 */
export function directPlayerClauses(text: string, purpose: "general" | "contact" = "general") {
  // 现场输入器既支持圆括号也支持星号。心声不能委托行动，普通动作不能遮掉紧随其后的拒绝。
  let input = publicRoomSceneText(text);
  let restrictionsOnly = false;
  if (/[（(【]/u.test(input)) {
    let parts = performedSpeech(input);
    if (!parts && purpose === "contact") {
      parts = performedSpeech(input, "restriction");
      restrictionsOnly = !!parts;
    }
    if (parts) {
      // 普通场记不充当引述人。先核实整句可分离，再保留动作、后置的说话人及附带条件。
      input = parts.map(p => p.kind === "action" ? "*" + p.text + "*" :
        p.marked ? "“" + p.text + "”" : p.text).join("");
    } else if (!scanPlayerInput(input).some(p => p.kind === "speech")) input = "";
  }
  const speech = playerSpeech(input);
  const clauses: string[] = [];
  for (const sentence of speech.split(/[。；;！!\n]+/u)) {
    for (const part of sentence.split(/[，,]+|而且|但是|另外/u)) {
      const clause = part.trim();
      // 假设的后件也受前提约束，不能在逗号处恢复授权。之前的陈述仍然有效。
      if (conditional.test(clause) || reportLead.test(clause)) break;
      if (!clause || /[“「『‘"]/u.test(clause) || reported.test(clause) || thirdParty.test(clause)) continue;
      clauses.push(clause);
    }
  }
  return { speech, clauses, restrictionsOnly };
}
