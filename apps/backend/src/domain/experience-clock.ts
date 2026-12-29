import { compareFactTime } from "./memory-fact.js";

/** 空串保留剧情域。时间指纹只描述坐标，现实中的毫秒流逝不使候选自动过期。 */
export interface ExperienceClockSnapshot {
  timeDomain: "real_utc" | "story";
  timelineKey: string;
  at: string;
  fingerprint: string;
}
export function experienceClock(now: string, storyTime?: string, scope = ""): ExperienceClockSnapshot {
  const timelineKey = storyTime !== undefined ? "story:" + scope : "real";
  return {
    timeDomain: storyTime !== undefined ? "story" : "real_utc", timelineKey, at: storyTime ?? now,
    fingerprint: JSON.stringify([scope, timelineKey, storyTime ?? null])
  };
}
export function atOrBeforeStory(source: string | undefined, current: string | undefined) {
  if (current === undefined || source === undefined) return true;
  if (!current.trim() || !source.trim()) return false;
  const order = compareFactTime("story", source, current);
  return order !== null && order <= 0;
}
