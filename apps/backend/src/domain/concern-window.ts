import { addDaysToIsoDate, localDateAndHourFromMs, localDateHourMs } from "./autonomy-clock.js";
import { clockNumber } from "./autonomy-quiet-policy.js";

const day = /下周[一二三四五六日天]|后天|明天|明日|明早|明晚|今天|今日|今晚|今早/u;
const period = /凌晨|早上|上午|中午|下午|傍晚|晚上|明早|明晚|今晚|今早/u;
const clock = /(\d{1,2}):(\d{2})|([零〇一二两三四五六七八九十\d]{1,3})(?:点|时)(半|一刻|三刻|[零〇一二两三四五六七八九十\d]{1,3}分?)?/u;
const minute = 60_000;
const hour = 60 * minute;

export function hasConcernTime(text: string) {
  return day.test(text) || period.test(text) || clock.test(text);
}

// 遇见范围外的日期只能放弃定位，不能从中抽出一个钟点安到今天。
const unsupportedDay = /昨[天日晚上]|前天|大后天|上周|下下周|周末|星期|礼拜|(?<!下)周[一二三四五六日天]|(?:本|这|上|下)个?(?:月|周(?![一二三四五六日天]))|[明去后]年|[零〇一二两三四五六七八九十\d](?:月|号|日|年)|\d+[-/.]\d+/u;
export function unsupportedConcernDate(text: string) {
  return unsupportedDay.test(text);
}

/** 并列日程各自有钟点时，只沿用已明说的日期，不继承上一项的时段。 */
export function sharedConcernDate(earlier: string, later: string) {
  if (day.test(later) || unsupportedDay.test(later)) return "";
  // 只改钟点时也保留无法定位的日期限定，交给上层撤掉旧安排。
  return earlier.match(unsupportedDay)?.[0] ?? earlier.match(day)?.[0].replace(/[早晚]$/u, "天") ?? "";
}

// 只投影近期关心的机会。时段的中心值沿用旧调度刻度，不是玩家给出的准确时间，更不是完成时间。
export function concernWindow(observed: number, eventText?: string, zone?: string) {
  if (!eventText) return { eligible: observed + 45 * minute, expires: observed + 24 * hour, event: null };
  const text = eventText.normalize("NFKC").replace(/\s+/gu, "");
  const { localDate } = localDateAndHourFromMs(observed, zone);
  const weekday = /下周([一二三四五六日天])/u.exec(text)?.[1];
  const days = weekday ? 7 - (new Date(localDate + "T00:00Z").getUTCDay() + 6) % 7 +
    "一二三四五六日".indexOf(weekday.replace("天", "日"))
    : /后天/u.test(text) ? 2 : /明天|明早|明晚|明日/u.test(text) ? 1 : 0;
  const date = addDaysToIsoDate(localDate, days);
  const at = (h: number) => localDateHourMs(date, h, zone);
  const detail = text.replace(day, "");
  const time = detail.match(clock);
  const earliest = observed + 30 * minute;
  // 超出支持范围的日期、多个钟点和非法时间不能退化成“今天九点”。
  if (unsupportedConcernDate(text) ||
    day.test(detail) || time && clock.test(detail.slice(time.index! + time[0].length))) return;
  if (!time && !period.test(text)) {
    if (!day.test(text)) return;
    return { eligible: Math.max(earliest, at(7)), expires: at(24), event: null };
  }
  const evening = /晚/u.test(text), afternoon = /下午/u.test(text);
  let h = time ? clockNumber(time[1] ?? time[3]!) : afternoon ? 15 : evening ? 19 :
    /中午/u.test(text) ? 12 : /凌晨/u.test(text) ? 3 : 9;
  const part = time?.[2] ?? time?.[4];
  const m = !part ? 0 : part === "半" ? 30 : part === "一刻" ? 15 : part === "三刻" ? 45 :
    clockNumber(part.replace(/分$/u, "").replace(/^[零〇](?=.)/u, ""));
  if (h < 0 || h > 23 || m < 0 || m > 59) return;
  if ((afternoon || evening || /中午/u.test(text) && h <= 3) && h < 12) h += 12;
  // 裸写“两点”没有午前午后依据。保留当天可用窗口，静默中的早时刻不能挤掉午后那一种可能。
  if (time?.[3] && !period.test(text) && h > 0 && h < 12) {
    return { eligible: Math.max(earliest, at(h < 7 ? h + 12 : h) + (m - 90) * minute),
      expires: at(h + 12) + m * minute + 6 * hour, event: null };
  }
  const event = at(h) + m * minute;
  const shown = localDateAndHourFromMs(event, zone);
  if (shown.localDate !== date || shown.hour !== h || shown.minute !== m) return;
  return { eligible: Math.max(earliest, event - 90 * minute), expires: event + 6 * hour,
    event: /大约|大概|左右|差不多|前后/u.test(text) ? null : event };
}
