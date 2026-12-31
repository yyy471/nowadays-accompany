import { playerEvidenceSpans } from "./player-input.js";

// 仅接受第一人称/已完成态归来报备或纯开放问候（涵盖时段/周末/节日问候及各类语气助词），排除祈使命令与提问（Codex M10-2）。
const openGreetingClause = /^(?:(?:我|咱)(?:终于|刚|刚刚|今天)?(?:回来|回家|回到家|到家|下班|放学|忙完|起床|睡醒)[啦了]+[呀啊哦呐嘛]*|(?:终于|刚|刚刚)(?:回来|回家|回到家|到家|下班|放学|忙完|起床|睡醒)[啦了]+[呀啊哦呐嘛]*|(?:回来|回家|回到家|到家|下班|放学|忙完|起床|睡醒)[啦了]+[呀啊哦呐嘛]*|我来了[呀啊哦呐]*|刚醒[啦了]*[呀啊哦呐]*|(?:早|早安|早上好|午安|中午好|下午好|晚上好|晚安|嗨|哈喽|你好|您好|hi|hello|hey)[呀啊哦呐嘛啦]*|(?:周末|假期|新年|春节|元旦|中秋|国庆|圣诞|节日|过年|周一|周二|周三|周四|周五|周六|周日|星期[一二三四五六日天])(?:好|安|愉快|快乐)[呀啊哦呐嘛啦]*|在吗|在不在|在干嘛|干嘛呢|在忙吗|忙不忙|最近怎么样|今天怎么样|今天过得怎么样|过得怎么样|还好吗|好久不见|想你了[呀啊哦]*|我想你了[呀啊哦]*)$/iu;

/** 仅识别纯粹的归来、问候或开放寒暄，不在具体提问/命令/任务指令下硬插无关牵挂。 */
export function isOpenEndedDirectGreeting(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 32) return false;
  const clauses = trimmed.split(/[，,。！？!?~～…\s]+/u).filter(Boolean);
  if (!clauses.length || clauses.length > 3) return false;
  return clauses.every(clause => openGreetingClause.test(clause));
}

// 只辨认整句朝向本人的问候或邀请，不从日记内容判断情绪或推断倾诉意愿。
const checkIn = /^(?:那|说说)?(?:你|您)?(?:自己|这边|那边)?(?:刚才|这会儿|最近|这几天|这两天|今[天晚早]|昨[天晚夜]|现在)?(?:过得|感觉|心情|心里|还|都|一切)*(?:怎么样|怎样|如何|好不好|好吗|好么|好些了吗|怎么了|在想什么|有什么心事|有心事吗|有什么想说的|想聊聊吗|想说说吗|还好吧)[啊呀啦呢嘛吗么了]*$/u;

export function personalOpening(line: string) {
  const text = line.trim().replace(/[。！？!?~～…]+$/u, "");
  if (!text || text.length > 40) return;
  if (/^(?:那)?[你您](?:自己|这边|那边)?呢$/u.test(text) ||
      checkIn.test(text) && !/^(?:还?好不好|好吗|好么|怎么样|怎样|如何)[啊呀呢]*$/u.test(text)) return "asked";
  if (isOpenEndedDirectGreeting(text) && !/[?？]/u.test(line) && !/晚安|吗|在不在|在干嘛|忙不忙|干嘛呢/u.test(text)) return "return";
}

/** 问号区分报平安与询问。保留说话人的限制，不能把代读或转述拆成对角色本人的邀请。 */
export function personalSpeechLines(content: string, purpose: "opening" | "topic" = "opening") {
  const spans = playerEvidenceSpans(content, purpose === "topic" ? "topic" : "fact");
  if (purpose === "opening" && spans.some(p => p.kind !== "speech" && p.kind !== "action")) return [];
  return spans.filter(p => p.kind === "speech")
    .flatMap(p => p.text.split(/(?<=[，,。！？!?])|\n/u)).map(line => line.trim().replace(/[，,]$/u, "")).filter(Boolean);
}
