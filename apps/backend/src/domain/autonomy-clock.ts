export function addDaysToIsoDate(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + days));
  const year = String(dt.getUTCFullYear()).padStart(4, "0");
  const month = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const day = String(dt.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function localDateAndHourFromMs(
  ms: number,
  timeZone: string | undefined,
): { localDate: string; hour: number; minute: number; second: number } {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    ...(timeZone === undefined ? {} : { timeZone }),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(new Date(ms));
  const map = new Map<string, string>();
  for (const part of parts) {
    map.set(part.type, part.value);
  }
  const year = map.get("year") ?? "1970";
  const month = map.get("month") ?? "01";
  const day = map.get("day") ?? "01";
  const rawHour = Number(map.get("hour") ?? "0");
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(map.get("minute") ?? "0");
  const second = Number(map.get("second") ?? "0");
  return { localDate: `${year}-${month}-${day}`, hour, minute, second };
}

export function localDateHourMs(
  localDate: string,
  targetHour: number,
  timeZone: string | undefined,
): number {
  const dayOffset = Math.floor(targetHour / 24);
  const hour = ((targetHour % 24) + 24) % 24;
  const effectiveDate = dayOffset === 0 ? localDate : addDaysToIsoDate(localDate, dayOffset);
  const [y, m, d] = effectiveDate.split("-").map(Number);
  const desiredUtcMs = Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, hour, 0, 0);
  // 两步收敛把本地墙上时间映射回 UTC 毫秒，兼容夏令时切换。
  let estimateMs = desiredUtcMs;
  for (let i = 0; i < 2; i += 1) {
    const shown = localDateAndHourFromMs(estimateMs, timeZone);
    const [sy, sm, sd] = shown.localDate.split("-").map(Number);
    const shownAsUtc = Date.UTC(
      sy ?? 1970,
      (sm ?? 1) - 1,
      sd ?? 1,
      shown.hour,
      shown.minute,
      shown.second,
    );
    const diff = desiredUtcMs - shownAsUtc;
    if (diff === 0) {
      break;
    }
    estimateMs += diff;
  }
  return estimateMs;
}
