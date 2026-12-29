import { qualifiesObservation } from "../../domain/dialogue-fact-classifier.js";
import { roomDateJump, scanPlayerInput, statedRoomTime } from "../../domain/player-input.js";
import type { RoomRecallSource } from "../../domain/room-turn.js";
import { startsLaterScene } from "./dialogue-continuity.js";

export const dateWord = /(?:(?:这|本|上上?|下下?)(?:个)?)?(?:周|星期|礼拜)[一二三四五六日天]/u;
export const clockTime = /(?:[零一二三四五六七八九十两\d]+[点时]|[0-2]?\d[:：][0-5]\d)/u;

/** 只有当棒已核实换场，才能越过当时的呼语读场记。历史检索不需要读取旧席位或整份账本。 */
export function sceneText(line: RoomRecallSource) {
  if (!line.startsScene || line.kind !== "user" || line.channel === "phone" ||
      /^\s*【场景[：:]/u.test(line.content) || startsLaterScene([line])) return line.content;
  return line.content.replace(/^\s*[@＠]?[^，,:：\s]+[，,:：\s]+/u, "");
}

/** 单写“【次日清晨】”也能换日。钟点和时段只能定位同日的镜头，不能自行推断跨日。 */
export function visitDay(content: string) {
  const time = statedRoomTime(content) ?? "";
  const day = time.match(dateWord)?.[0];
  if (roomDateJump(time)) return { day, time, tomorrow: false, jump: true };
  const nextDay = /^(?:次日|翌日|隔天|第二[天晚日])/u;
  if (day || nextDay.test(time)) return { day, time, tomorrow: !day };
  // “周末上午”能触发换场，但没有指明是哪一天，不能把每次换区都当作翌日。
  if (time || !startsLaterScene([{ content }])) return;
  const cue = content.trim().replace(/^(?:【场景[：:]\s*|[*＊（(【\s]*)(?:转眼间?[，,\s]*)?/u, "");
  return { day, time, tomorrow: nextDay.test(cue) };
}

/** 只在新的一天截断。行程可以接上出门前那段短信，未点名的失物不从手机另一端推断。 */
export function currentOuting(history: readonly RoomRecallSource[], arrival: ReturnType<typeof visitDay>, plans: boolean) {
  const lines = history.slice(plans ? -180 : -128);
  let from = 0, phoneSince = 0, currentDay: string | undefined, currentTime = "";
  const startDay = (visit: ReturnType<typeof visitDay>, i: number) => {
    if (!visit || (visit.jump ? !roomDateJump(visit.time, currentTime) : visit.day && visit.day === currentDay)) return;
    // “次日”只沿用明确说好明天的短信。跳过数天时，这些短信也属于旧行程。
    from = plans && !visit.jump && (visit.day || visit.tomorrow) ? phoneSince : i;
    if (plans && visit.tomorrow) {
      while (from < i && (lines[from]!.kind !== "user" ||
        !/明[儿天早晚日]|次日|翌日|隔天|第二天/u.test(lines[from]!.content))) from++;
    }
    currentDay = visit.day;
    currentTime = visit.time;
  };
  for (const [i, t] of lines.entries()) {
    if (t.channel === "phone") {
      if (!plans) from = i + 1;
      continue;
    }
    if (t.kind === "user") startDay(visitDay(sceneText(t)), i);
    phoneSince = i + 1;
  }
  startDay(arrival, lines.length);
  return lines.slice(from);
}

/** 存放、交接和取回只在同一分句内核实。问句、转述和打算不能证明实际移动。 */
export function actualPlacement(clause: string) {
  return /[放藏摆塞装收搁挂留夹寄存送扣搭]了?[在到进回给下好]|寄[存放]|交给|[取拿带][走回]|归还|还给/u.test(clause) &&
    !/[?？]|要不|决定|没[有把]|回想/u.test(clause) && !qualifiesObservation(clause, "");
}

/** 临走时往往想不起物件名称。仅在玩家自己询问遗漏时回看，不把“少拿点”“忘了说什么”当成找东西。 */
export function asksAboutBelongings(speech: string) {
  return /(?:少[拿带]|忘[拿带]|落下|漏[拿带])了?(?:什么|啥|东西|哪[件样个])|(?:有什么|有没有|还有什么|什么东西).{0,6}(?:没[拿带]|忘[拿带]|落下)/u.test(speech) &&
    !/(?:[你他她]们?|别人|有人|如果|假如|要是|别管|不想找|已经找[到回])/u.test(speech);
}

/** 只回看玩家写过的存放和取回动作。不能把上一次出门、计划寄放、别人拿着什么当作玩家遗失的证据。 */
export function belongings(lines: readonly RoomRecallSource[]) {
  const selected: RoomRecallSource[] = [];
  for (const t of lines) {
    if (t.kind !== "user") continue;
    if (scanPlayerInput(t.content).some(part => part.kind === "action" &&
        /^我(?!们)/u.test(part.text) && actualPlacement(part.text))) selected.push(t);
  }
  return selected.slice(-4);
}

/** 临时调整安排时，只在询问剩余时间或明确提到等候时回看。 */
export function weighsSchedule(speech: string) {
  if (/(?:改口|后悔|反悔)还?来得及|不用赶|不必赶|不赶时间/u.test(speech)) return false;
  return (/[？?吗呢]/u.test(speech) &&
    /来得及|赶得[回及上]|赶不[上及]|时间.{0,6}够|(?:还有|还剩|挤得出).{0,6}时间|会不会(?:迟到|耽误|太晚)/u.test(speech)) ||
    (clockTime.test(speech) && /下一[班批场轮]|要等/u.test(speech));
}

/** 只提供近期带时刻的玩家原话，保留明确的期限。场记时间和假设不作依据。 */
export function schedule(lines: readonly RoomRecallSource[]) {
  const candidates = lines.filter(t => {
    if (t.kind !== "user") return false;
    const body = sceneText(t).replace(/^\s*【场景[：:][^】]*】/u, "");
    return !/如果|假如|也许|要不|[？?]/u.test(body) &&
      (clockTime.test(body) || /取消|作废|延期|推迟|延后|改期/u.test(body));
  }).reverse();
  const deadline = candidates.find(t => /截止|最迟|赶在|之前|前(?:得|要|必须)/u.test(t.content));
  if (deadline) candidates.unshift(deadline);
  return [...new Set(candidates)].slice(0, 4).sort((a, b) => a.seq - b.seq);
}

/** 时间和证据的强度分开标记。次日只提供核对线索，不能靠相同的星期重启旧约。 */
export function continuityLabel(f: import("../../domain/room-continuity.js").ContinuityFact) {
  if (f.validity === "terminal") return "已变更或终止，不沿用旧约";
  if (f.validity === "conditional") return "跨日有条件延续，须核对日期";
  if (f.validity === "verify") return "上次所见，现状须核实";
  if (f.domain === "item") return { placed:"最后放置",held:"最后持有",offered:"仅递向，未确认接收",returned:"已归还" }[f.state];
  if (f.domain === "journey") return { preparing:"准备中",departed:"本人出发",arrived:"本人到达",split:"分头行动",
    reunited:"会合",day:"时间变化" }[f.state];
  if (f.state === "agreed") return "受邀者逐一确认，尚未证明履行或到场";
  if (f.state === "accepted") return "部分受邀者表态，仍待确认";
  return f.state === "responsibility" ? "本人认领" : "当时表态，不代他人确认或证明到场";
}
