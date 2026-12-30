import { containsReportedSpeech } from "./message-segments.js";

// 时间已由 due_at 核对。只剥离开头连续的时间和委托用语，保留事项本身的数量。
const reminderPrefix = /^(?:半小时后|一刻钟后|[零〇一二两三四五六七八九十百\d]+(?:分钟|小时|天|周)后|今天|明天|后天|今晚|明早|明晚|早上|上午|下午|晚上|中午|[零〇一二两三四五六七八九十\d]+点(?:[零〇一二两三四五六七八九十\d]+分|半)?|请|记得|提醒我?|帮我|到时(?:候)?|一下)+/u;
const normalize = (text: string) => text.normalize("NFKC").toLowerCase();
const matter = (text: string) => text.replace(reminderPrefix, "").replace(/提醒$/u, "");

export function scheduleTopic(text: string) {
  return matter(normalize(text).replace(/[\s\p{P}]/gu, "")).slice(0, 100);
}

// 共享词、标签、动作旁白都不能证明履约。用完整事项核对实际台词，兼容口语助词和宾语前置。
const particles = (text: string) => text.replace(/一下|(?<=\p{Script=Han})个(?=\p{Script=Han})/gu, "");
const negated = /(?:(?<!特)别|不用|无需|不必|不要|不需要|取消|没让你|不准|禁止)(?!忘|漏)|引述|转述|举例|假如|如果|原话/u;
const word = /[a-z0-9]/u;
// 保留相邻外文词、数字之间的分界。持久化的 topic_key 仍沿用旧格式。
const speechKey = (text: string) => normalize(text).replace(/[\s\p{P}]+/gu, (separator, index: number, source: string) =>
  word.test(source[index - 1] ?? "") && word.test(source[index + separator.length] ?? "") ? " " : "");

function includesMatter(line: string, subject: string) {
  // 编号和外文单词不能拿更长单词的一部分作证。
  for (let at = line.indexOf(subject); at >= 0; at = line.indexOf(subject, at + 1)) {
    if (word.test(subject[0]!) && word.test(line[at - 1] ?? "")) continue;
    if (word.test(subject.at(-1)!) && word.test(line[at + subject.length] ?? "")) continue;
    return true;
  }
  return false;
}

export function conveysReminder(intent: string, speech: string) {
  const subject = matter(speechKey(intent)).replace(/^(?:通知我|叫我|用户|自己|去)+/u, "");
  if (!subject) return false;
  const core = particles(subject);
  return speech.split(/[。！？!?\n；;]+/u).some(sentence => {
    const line = speechKey(sentence);
    if (!line || containsReportedSpeech(sentence) || negated.test(line.replace(subject, ""))) return false;
    // 分享自己的近况、复述别人的行动不代表向玩家提醒了同一件事。
    if (/^(?:刚才|今天|刚刚|昨晚|昨天|这次)?(?:我|他|她)(?!提醒你|催你|通知你)/u.test(line) &&
        !/你|记得|别忘|该.{1,20}了/u.test(line)) return false;
    if (includesMatter(line, subject)) return true;
    if (core.length < 2 || !/^\p{Script=Han}/u.test(core)) return false;
    const spoken = particles(line);
    if (includesMatter(spoken, core)) return true;
    // “动词 + 宾语”改成“把 + 宾语 + 动词”或“宾语，记得 + 动词”。必须同时保留动作和对象。
    for (const size of [1, 2]) {
      const verb = core.slice(0, size), object = core.slice(size);
      if (!object || !/^\p{Script=Han}+$/u.test(verb)) continue;
      const index = spoken.indexOf(object);
      if (index === -1) continue;
      const after = spoken.slice(index + object.length);
      if (spoken[index - 1] === "把" && after.startsWith(verb)) return true;
      const cue = /^(?:可?别忘了?|记得|该|要|赶紧|得|可以|请|快|先|去)+/u.exec(after);
      if (cue && after.slice(cue[0].length).startsWith(verb)) return true;
    }
    return false;
  });
}
