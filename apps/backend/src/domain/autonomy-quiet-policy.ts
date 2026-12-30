import { addDaysToIsoDate, localDateAndHourFromMs, localDateHourMs } from "./autonomy-clock.js";

export function clockNumber(s: string) {
  if (/^\d+$/u.test(s)) return Number(s);
  const digit = (v: string) => "零一二三四五六七八九".indexOf(v.replace("两", "二").replace("〇", "零"));
  if (s.includes("十")) {
    const [tens, units] = s.split("十");
    return (tens ? digit(tens) : 1) * 10 + (units ? digit(units) : 0);
  }
  return digit(s);
}

export class AutonomyQuietPolicy {
  constructor(private readonly zone?: string) { }
  quiet(at: string | number) {
    return localDateAndHourFromMs(typeof at === "number" ? at : Date.parse(at), this.zone).hour < 7;
  }
  concernQuiet(at: string) {
    return this.quiet(at) || localDateAndHourFromMs(Date.parse(at), this.zone).hour === 23;
  }
  next(at: number, concern = false) {
    const local = localDateAndHourFromMs(at, this.zone);
    if (concern && local.hour === 23) return localDateHourMs(local.localDate, 31, this.zone);
    return local.hour < 7 ? localDateHourMs(local.localDate, 7, this.zone) : at;
  }
  permits(now: string, reminder?: { origin: string; dueAt: string }, original?: string, createdAt?: string) {
    if (!this.quiet(now)) return true;
    const due = Date.parse(reminder?.dueAt ?? "");
    if (!reminder || !Number.isFinite(due) || due > Date.parse(now) || !this.quiet(due)) return false;
    if (reminder.origin === "desktop_user") return true;
    if (reminder.origin !== "direct_user" || !original) return false;
    const text = original.normalize("NFKC").replace(/\s+/gu, "");
    if (/[?？]|一点(?:儿|也|都|点|不|儿也)|上午|中午|下午|明晚|大约|左右|差不多|可能|或者|改天/u.test(text)) return false;
    const start = Date.parse(createdAt ?? "");
    const when = localDateAndHourFromMs(due, this.zone);
    if (when.localDate !== localDateAndHourFromMs(Date.parse(now), this.zone).localDate) return false;
    const relative = text.match(/(半小时|一刻钟|([零〇一二两三四五六七八九十\d]+)(分钟|小时))后/u);
    if (relative) {
      const minutes = relative[1] === "半小时" ? 30 : relative[1] === "一刻钟" ? 15 :
        clockNumber(relative[2]!) * (relative[3] === "小时" ? 60 : 1);
      return minutes > 0 && Number.isFinite(start) && Math.floor((start + minutes * 60000) / 60000) === Math.floor(due / 60000);
    }
    const times = [...text.matchAll(/(?<![\d零〇一二两三四五六七八九十])(\d{1,2}):(\d{2})(?!\d)|([零〇一二两三四五六七八九十\d]{1,3})(?:点|时)(半|一刻|三刻|[零〇一二两三四五六七八九十\d]{1,3}分)?(?![零〇一二两三四五六七八九十\d分刻])/gu)];
    if (times.length !== 1) return false;
    const [, hh, mm, chineseHour, part] = times[0]!;
    let hour = clockNumber(hh ?? chineseHour!);
    const minute = mm ? Number(mm) : !part ? 0 : part === "半" ? 30 : part === "一刻" ? 15 :
      part === "三刻" ? 45 : clockNumber(part.slice(0, -1));
    const night = /凌晨|半夜|午夜|深夜|夜里|清晨|早上|明早/u.test(text);
    if (hour === 12 && /凌晨|半夜|午夜|夜里|晚上/u.test(text)) hour = 0;
    // 裸写“一点”不能说明是凌晨，24 小时制时刻或零点则不含歧义。
    if (!night && hour !== 0 && !hh?.startsWith("0")) return false;
    if (when.hour !== hour || when.minute !== minute || when.second !== 0) return false;
    const [whenY, whenM, whenD] = when.localDate.split("-").map(Number) as [number, number, number];
    // 明确写出具体日期（如 11月8日 / 2026-11-08）或星期（如 周五 / 下周三）时，必须与实际 dueAt 的本地日期一致。
    const isoDate = text.match(/(\d{4})-(\d{1,2})-(\d{1,2})/u);
    const cnDate = text.match(/(?:(\d{4})年)?([零〇一二两三四五六七八九十\d]{1,2})月([零〇一二两三四五六七八九十\d]{1,3})[日号]/u);
    if (isoDate) {
      if (Number(isoDate[1]) !== whenY || Number(isoDate[2]) !== whenM || Number(isoDate[3]) !== whenD) return false;
      return !Number.isFinite(start) || start < due;
    }
    if (cnDate) {
      const y = cnDate[1] ? Number(cnDate[1]) : undefined;
      const m = clockNumber(cnDate[2]!);
      const d = clockNumber(cnDate[3]!);
      if ((y !== undefined && y !== whenY) || m !== whenM || d !== whenD) return false;
      return !Number.isFinite(start) || start < due;
    }
    const weekdayMatch = text.match(/(下)?(?:周|星期|礼拜)([一二三四五六日天])/u);
    if (weekdayMatch) {
      const targetDay = "日一二三四五六".indexOf(weekdayMatch[2]!.replace("天", "日"));
      const actualDay = new Date(Date.UTC(whenY, whenM - 1, whenD)).getUTCDay();
      if (targetDay < 0 || actualDay !== targetDay) return false;
      if (Number.isFinite(start)) {
        if (start >= due) return false;
        const from = localDateAndHourFromMs(start, this.zone);
        const [fy, fm, fd] = from.localDate.split("-").map(Number) as [number, number, number];
        const diffDays = Math.round((Date.UTC(whenY, whenM - 1, whenD) - Date.UTC(fy, fm - 1, fd)) / 86_400_000);
        if (weekdayMatch[1] === "下" && diffDays < 1) return false;
        if (diffDays > 14) return false;
      }
      return true;
    }
    if (!Number.isFinite(start)) return !/今天|明天|明早|后天|今晚/u.test(text);
    const from = localDateAndHourFromMs(start, this.zone);
    const offset = /后天/u.test(text) ? 2 : /明天|明早/u.test(text) ? 1 : /今天/u.test(text) ? 0 :
      hour * 60 + minute <= from.hour * 60 + from.minute ? 1 : 0;
    return start < due && when.localDate === addDaysToIsoDate(from.localDate, offset);
  }
}
