import { segmentMessage } from "../../domain/message-segments.js";

interface RhythmContext {
  author?: string;
  player?: string;
  story?: boolean;
  strong?: boolean;
  protectedTurn?: boolean;
}

const crisis = /救命|危险|追兵|枪声|火场|失火|急救|止血|伤口|呼吸困难|快跑|快躲|掩护|警报|坠落|追杀|脱险|暗号|口令|接头信号/u;
const confirm = /确认|授权|许可|转账|付款|支付|删[除掉]|清空|签署|发出去|发送给|提交订单|不可撤销|是否允许/u;
const unfinished = /(?:[，、：,—…]|\.{2,})[”’」』"）*\s]*$/u;
const gestures = [
  /轻(?:轻)?笑|笑了笑|浅笑/u, /抬(?:起|了抬|了)?头/u, /垂(?:下|了垂)?[眼眸]/u,
  /靠近|往前凑|凑近/u, /低(?:下|了低)?头/u, /偏(?:了偏|过)?头/u,
];
const devices = [
  /不是[^。！？\n]{1,50}而是/u, /没有[^。！？\n]{1,30}(?:只是|只把|反而)/u,
  /(?:与其|比起)[^。！？\n]{1,40}不如/u, /(?:话到嘴边|欲言又止|没有立刻回答|沉默了片刻)/u,
  /(?:先是|先)[^。！？\n]{1,36}然后[^。！？\n]{1,36}(?:再|最后)/u,
];

function features(reply: string, phone: boolean, story: boolean) {
  const text = reply.trim();
  // 长篇的首尾分别采样，截断的中段不用于判断末句。配角不代替本人触发问句或动作。
  const sample = text.length > 3200 ? text.slice(0, 2000) + "\n" + text.slice(-1200) : text;
  const parts = phone ? [{ text: sample, kind: "speech", otherSpeaker: undefined }]
    : segmentMessage(sample, story || /[“「『"]/u.test(sample) ? "story" : "chat");
  const first = parts[0];
  const last = parts.at(-1);
  const own = parts.filter(p => !p.otherSpeaker);
  const opening = first && !first.otherSpeaker ? first.text.replace(/^[“「『"*（\s]+/u, "") : "";
  const closing = last && !last.otherSpeaker ? last.text.trimEnd() : "";
  const spoken = own.filter(p => p.kind === "speech");
  const ownText = own.map(p => p.text).join("\n");
  const sentences = ownText.split(/[。！？!?\n]+/u).filter(Boolean);
  const mean = sentences.reduce((n, s) => n + s.length, 0) / Math.max(1, sentences.length);
  const paragraphs = sample.split(/\n+/u).filter(line => line.trim()).length;
  const action = first?.kind === "narration" && !first.otherSpeaker;
  const gesture = action ? gestures.findIndex(pattern => pattern.test(opening.slice(0, 22))) : -1;
  return {
    opening, closing, sample, gesture,
    prefix: opening.match(/^[\p{L}\p{N}]{4}/u)?.[0],
    startsWithAction: action && spoken.length > 0,
    question: last?.kind === "speech" && /[？?][”」』"’]*$/u.test(closing),
    short: own.length <= 1 && sample.replace(/[^\p{L}\p{N}]/gu, "").length <= 4,
    pace: [mean <= 10 ? 1 : mean <= 24 ? 2 : 3, Math.min(paragraphs, 4), Math.min(sentences.length, 5)].join("/"),
    device: devices.findIndex(pattern => pattern.test(ownText)),
    stalls: /(?:仍然|依旧|还在|又一次|再次|一如既往|重复着|回想起|像上次一样)/u.test(opening),
  };
}

/** 只对本轮给一条可丢弃的建议。作者资料和公开原话都只用于本地比对，不复述进提示。 */
export function recentRhythmHint(replies: readonly string[], phone: boolean, context: RhythmContext = {}): string {
  const { story = false, strong = false, author = "", player = "" } = context;
  if (context.protectedTurn || replies.length < 2 || crisis.test(player) || confirm.test(player) ||
      /接着(?:刚才|上句|说完)|继续说完|接上半句|说下去|别停/u.test(player) ||
      /寡言|惜字如金|惯用短答|只答一两个字|极少开口/u.test(author)) return "";
  const recent = replies.slice(-6).map(r => features(r, phone, story));
  const last = recent.at(-1)!;
  const three = recent.slice(-3);
  if (!last.opening || unfinished.test(last.sample) || three.some(t => crisis.test(t.sample) || confirm.test(t.closing)) ||
      three.every(t => t.short)) return "";
  // 作者明确的称谓、口头禅与关系用语既不计入模板，也不借结构提示间接压掉。
  const signature = (value: string) => {
    const phrase = value.split(/[，。！？!?,、：:\s]/u)[0]!.replace(/[”」』"’*]/gu, "");
    if (phrase.length === 1) return /口头禅|惯称|暗号|称呼/u.test(author) && author.includes(phrase);
    return phrase.length >= 2 && author.includes(phrase.slice(0, 8));
  };
  if (signature(last.opening) || signature(last.closing) ||
      (last.gesture >= 0 && gestures[last.gesture]!.test(author))) return "";
  const pair = recent.slice(-2);
  if (last.device >= 0 && pair.every(t => t.device === last.device) &&
      !devices[last.device]!.test(player + "\n" + author)) {
    return "近两次用了同一种过渡句式。若眼下没有新的缘由，这次可以直接落到人物的回应。";
  }
  if (three.length !== 3) return "";
  if (last.gesture >= 0 && gestures[last.gesture]!.test(player)) return "";
  const sameGesture = last.gesture >= 0 && three.every(t => t.gesture === last.gesture);
  const four = recent.slice(-4);
  const repeated = four.length === 4 && four.some(t => t.prefix && !author.includes(t.prefix) &&
    !player.includes(t.prefix) && four.filter(other => other.prefix === t.prefix).length >= 3);
  const samePace = three.every(t => t.pace === last.pace);
  if (story) {
    if (sameGesture || (three.every(t => t.stalls) && samePace && !strong)) {
      return "最近几段开头都在重走上一拍。若情节允许，可从上句造成的新变化接写，保留必要的意象和原有节奏。";
    }
    return "";
  }
  if (sameGesture || (repeated && (!strong || samePace && last.startsWithAction))) {
    return "近几轮开头有相同的过场。若这次没有新的用意，可以省去这一拍，人物惯用的说法照旧。";
  }
  if (strong) return "";
  if (three.every(t => t.startsWithAction)) return "最近都先铺动作再开口。若情境合适，这次可以先说话。";
  if (three.every(t => t.question)) return "最近三次都用问题收尾。若无需确认，说到自己的决定处也可以停。";
  return "";
}
