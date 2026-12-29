import { qualifiesObservation } from "../../domain/dialogue-fact-classifier.js";
import { quoteSpanAt } from "../../domain/dialogue-markup.js";
import { playerWords, publicRoomSceneText, scanPlayerInput, statedRoomTime } from "../../domain/player-input.js";
import type { RoomSeat } from "../../domain/room-turn.js";

type Member = Pick<RoomSeat, "roleId" | "name">;
const normalize = (text: string) => text.normalize("NFKC").toLowerCase().trim();
const silence = /^(?:请|麻烦)?(?:也|都|先|暂时|这次|这回){0,3}(?:(?:别|不要|不用|不必)再?(?:替.{0,8}|帮.{0,8})?(?:说话|发言|说(?:了|$)|开口|作答|回答|插话|接话|抢话|抢答|出声|回应|做主|拿主意)|听着|旁听|保持安静|等一下)/u;
const first = /^(?:请)?先(?:来)?(?:说|回答|作答|答|讲|发言|开口|谈)/u;
const following = /^(?:请)?(?:接着|随后|然后|再|最后|接下来)(?:来)?(?:说|回答|作答|答|讲|发言|开口|谈)/u;

/** 只允许已知成员的明确呼语出现在场记之前，不能从转述和假设的后半句截取日期。 */
export function afterRoomVocative(text: string, cast: readonly Member[]) {
  const lead = /^\s*[@＠]?([^，,:：\s]+)[，,:：\s]+/u.exec(text);
  return lead && cast.some(s => s.name === lead[1]) ? text.slice(lead[0].length) : undefined;
}

// 场记描述时空，仅排除明确的转述或回放。动作里的读写另作核对，不能用地名中的单字判定引用。
const reportedSpeech = /读出|朗读|念出|照念|朗诵|写道|写着|转告|复述|回想|想起|回放|播放|心想|默念|听见|听到/u;
function quotedAction(text: string) {
  return reportedSpeech.test(text) || playerWords(text).some(word => /^(?:读|写|在读|写下|录音)$/u.test(word));
}

// 两句台词之间常插入自己的动作。只拼接边界完整、说话人明确的直接台词，保留分句供各自点名。
function markedSpeech(original: string) {
  const spans = scanPlayerInput(original);
  if (!spans.length || !spans.every(p => p.marked)) return;
  const speech = spans.filter(p => p.kind === "speech");
  if (!speech.length) return "";
  if (spans.some(p => {
    if (p.kind === "speech") return false;
    if (p.kind !== "scene" && (p.kind !== "action" || !/^(?:我|i\b)/u.test(p.text))) return true;
    return qualifiesObservation(p.text, "") || (p.kind === "action" ? quotedAction(p.text) : reportedSpeech.test(p.text));
  })) return "";
  // “他当时说的是”（我顿了一下）“……”仍是转述，不能把后半句用作点名。
  if (speech.slice(0, -1).some(p => /[说问](?:过|了)?(?:我|我们|大家|你们)?\s*:\s*$/u.test(p.text) ||
      /(?:原话|写着|念道|(?:[他她]|别人|有人)(?:当时|刚才|那天|后来)?[说问](?:我|道)?|说过|问过|说的|问的|说道|问道)(?:的|是){0,2}[\s,:。…]*$/u.test(p.text))) return "";
  return speech.map(p => p.text).join("\n");
}

// 支持独立台词和第一人称动作后的台词。转述、书面引用、假设等不参与点名或临场提醒。
export function playerSpeech(text: string): string {
  const source = normalize(text);
  // 现场提交前另有公开稿过滤。这里也可能解析旧消息或整段引文，不能从心声里提取指令。
  if (publicRoomSceneText(source) !== source) return "";
  // 行首场记后可以直接说话。先剥离完整场记，里面的人名不能点人，也不能吞掉后面的呼语。
  const scene = /^【场景:([^】\n]+)】/u.exec(source);
  if (scene) {
    // 场记里的“下周三”是演出时间，和台词中的将来打算不同。明确的转述和排演仍不派给同伴。
    const frame = scene[1]!.replace(statedRoomTime(scene[0]) ?? "", "");
    if (qualifiesObservation(frame, "") || reportedSpeech.test(frame)) return "";
  }
  const original = scene ? source.slice(scene[0].length).trim() : source;
  const start = original.search(/[“「『"]/u);
  if (/^[(【*“「『"]/u.test(original)) {
    const marked = markedSpeech(original);
    if (marked !== undefined) return marked;
  }
  if (start > 0) {
    const end = original[start] === '"' ? original.indexOf('"', start + 1) + 1 :
      quoteSpanAt(original, start, original.length)?.end;
    const lead = original.slice(0, start).trim();
    const action = /(?:^|[。!?]\s*)(?:(?:我|i\b)[^。!?*]*[。!?]|\*(?:我|i\b)[^*]+\*)$/u.exec(lead);
    const direct = /^(?:我(?:说|问|答道|回答)|i (?:say|ask|reply))\s*[:,]$/u.test(lead);
    if (end === original.length && (direct || action && !qualifiesObservation(lead, "") &&
        !quotedAction(lead))) {
      // 只去掉紧邻台词的动作。早一分句若另有点名或静默要求，仍交给同一次消歧。
      const prefix = action?.index ? lead.slice(0, action.index + 1) : "";
      return prefix + original.slice(start + 1, -1);
    }
  }
  return /^[“「『"]([^”」』"]+)[”」』"]$/u.exec(original)?.[1] ??
    original.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, " ");
}

/** 只接受可消歧的直接呼语。称呼相同、转述、多人提问和单纯提到某人交给导演。 */
export function playerAddress(text: string, cast: readonly Member[]) {
  const aliases = new Map<string, string | null>();
  for (const member of cast) {
    const name = normalize(member.name);
    const names = [name];
    if (/^\p{Script=Han}{3,5}$/u.test(name)) {
      const chars = Array.from(name);
      names.push(chars.slice(0, 2).join(""), chars.slice(-2).join(""));
    }
    for (const key of names) {
      if (!key) continue;
      if (!aliases.has(key)) aliases.set(key, member.roleId);
      else if (aliases.get(key) !== member.roleId) aliases.set(key, null);
    }
  }
  const called = new Map<string, "first" | "following" | "unspecified">();
  const silent = new Set<string>();
  const names = [...aliases.keys()].sort((a, b) => b.length - a.length);
  const message = playerSpeech(text);
  let ambiguous = false, exclusive = false, restricted = false;
  for (const sentence of message.split(/[。!?;\n]+/u)) {
    // 逗号后可能接上一个人的问句，也可能另起一个呼语。分开核对，避免先读到的姓名吞掉后续要求。
    const parts = sentence.split(/[,、]+/u).map(part => part.trim()).filter(Boolean);
    const listed: string[] = [];
    let consumed = -1;
    for (const [index, item] of parts.entries()) {
      if (index === consumed) continue;
      const exclusion = /^(?:除了?|排除|不让)(.+?)(?:以外|之外|外|发言|说话|回答)?$/u.exec(item);
      if (exclusion) {
        const excluded = aliases.get(exclusion[1]!.replace(/^@/u, "").trim());
        if (excluded) { silent.add(excluded); continue; }
      }
      const final = /^(?:最后|接下来|然后|再由)\s*/u.test(item) && called.size > 0;
      const only = /^只(?:许|让|请|准|要|能由)/u.test(item);
      const clause = item.replace(/^(?:请问|请|我想问问?|我问|回复|答复|只让|只请|只许|只准|只要|只能由|最后|接下来|然后|再由)[:\s]*/u, "");
      const at = clause.startsWith("@");
      const address = at ? clause.slice(1).trimStart() : clause;
      const match = names.find(name => address.startsWith(name));
      if (!match) {
        const group = /^(?:你们|你俩|大家|各位|两位|所有人)(.+)$/u.exec(address);
        if (group && silence.test(group[1]!)) for (const member of cast) silent.add(member.roleId);
        listed.length = 0;
        continue;
      }
      const id = aliases.get(match);
      if (!id) { ambiguous = true; continue; }
      const rest = address.slice(match.length);
      if (final && !rest) { called.set(id,"following"); continue; }
      if (only) exclusive = true;
      const next = parts[index + 1] ?? "";
      if (!rest && !at && names.some(name => next.startsWith(name))) {
        listed.push(id);
        continue;
      }
      const spoken = (rest || next).replace(/^[:\s]+/u, "");
      if (!rest && next) consumed = index + 1;
      const request = spoken.replace(/^(?:你们|你俩|您二位|你|您)/u, "");
      const redirect = /^(?:请|先)?(?:换|让|听|我问的是|我想问的是)(.+)$/u.exec(request);
      if (redirect && names.some(name => aliases.get(name) !== id && redirect[1]!.startsWith(name))) {
        ambiguous = true;
        continue;
      }
      if (silence.test(request)) {
        if (/(?:替|帮)/u.test(request)) restricted = true;
        silent.add(id);
        if (/都|你们|你俩|您二位/u.test(spoken)) for (const earlier of listed) silent.add(earlier);
      } else if (!listed.length && !/^(?:你们|你俩|您二位|你和|你跟|大家)/u.test(spoken) && !rest.includes("@")) {
        const order = final ? "following" : first.test(request) ? "first" : following.test(request) ? "following" : "unspecified";
        if ((at && (!rest || /^[:\s]/u.test(rest))) || (!rest && spoken) || order !== "unspecified" ||
            /^(?::\s*\S|你|您|请|来答|来说|呢$)/u.test(rest) ||
            (only && /^(?:来)?(?:说|讲|答|回答|发言)/u.test(rest.trim()))) called.set(id, order);
      }
      listed.length = 0;
    }
  }
  const targets = ambiguous ? [] : [...called.keys()].filter(id => !silent.has(id));
  // 只有明确指定先后顺序时才直接排队，多人提问通常仍需要导演判断谁先接话。
  const ordered = targets.length > 1 && targets.every((id, i) => called.get(id) === (i ? "following" : "first"));
  const calledId = targets.length === 1 ? targets[0] : undefined;
  const kind = ordered ? "ordered" : calledId ? exclusive || /(?:其他人|别人|其余人)(?:都)?(?:别|不要|不许)/u.test(message)
    ? "exclusive" : called.get(calledId) === "first" ? "first" : "direct"
    : silent.size ? restricted ? "restricted" : "silent" : "open";
  return { called: calledId, targets, ordered, silent, kind } as const;
}

/** 只为临场提醒选取明确对本人说的部分。历史正文、导演选人和角色可见范围不变。 */
export function playerLineForActor(text: string, cast: readonly Member[], roleId: string): string {
  const message = playerSpeech(text);
  const { targets, silent } = playerAddress(message, cast);
  if (silent.has(roleId) || (targets.length && !targets.includes(roleId))) return "";
  if (!silent.size && targets.length <= 1) return message;
  // 一句话同时要求甲安静、乙开口时，不能把甲的要求加到乙身上。
  return message.split(/(?<=[。!?;\n])/u).filter(sentence => {
    const part = playerAddress(sentence, cast);
    return part.called === roleId && !part.silent.size;
  }).join("\n");
}
