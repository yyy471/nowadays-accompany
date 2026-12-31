import { factTime } from "../../../../domain/memory-fact.js";
import { anchorSceneDay, mentionedSceneClocks, sceneClockField, sceneDatePrefix } from "../../../../domain/player-input.js";
import type { SceneLedgerPatch } from "../../../../domain/scene-ledger.js";
import type { SceneExtractionInput } from "./contract.js";
import { indexEvidence, validEvidence } from "./evidence.js";

// 只比较同一幕的日内坐标。沿用事实库对中文时段与数字钟点的换算，不据此推算日期。
function minutes(clock: string) {
  const time = clock.trim() && /^T(\d\d):(\d\d)$/u.exec(factTime("story", clock));
  return time ? Number(time[1]) * 60 + Number(time[2]) : undefined;
}

/** 内联补丁也要区分当前时刻和话中提到的时间。沿用辅助场记的原文、引语和在场判断。 */
function inlineTime(input: SceneExtractionInput, value: string, previous: string) {
  if (!value || value === previous) return value || undefined;
  const date = sceneDatePrefix(value);
  const before = sceneDatePrefix(previous);
  const clock = value.slice(date.length).trim();
  const changedDay = date && date !== before && (!!previous || /次日|翌日|隔天|后/u.test(date));
  const from = minutes(previous.slice(before.length)), to = minutes(clock);
  // 允许一幕内自然走过几分钟。倒退、换日或精确钟点跳过整小时需要出处，粗略时段不当作读数。
  const jump = from !== undefined && to !== undefined && (to < from ||
    (to - from >= 60 && /[点时:：]/u.test(clock) && /[点时:：]/u.test(previous)));
  const lines = new Map(input.userLines.map((text, i) => ["U" + (i + 1), text]));
  lines.set("R1", input.reply);
  let evidence;
  for (const [source, text] of lines) {
    // “下午四点”与“16:00”指向同一钟点。核对原话，不能用换算后的写法绕开预约与引语判断。
    const quotes = new Set([value, ...(!changedDay && clock ? [clock] : [])]);
    if (!changedDay && to !== undefined) {
      for (const ref of mentionedSceneClocks(text)) if (minutes(ref) === to) quotes.add(ref);
    }
    for (const quote of quotes) {
      if (!text.includes(quote)) continue;
      evidence ??= indexEvidence(input, lines);
      if (validEvidence(input, { field: "storyTime", value: quote, quote, source }, evidence)) return value;
    }
  }
  if (!evidence && !changedDay && !jump && !/明[天早晚日]|后天|昨[天晚日]/u.test(value)) return value;
}

/** 一轮只入账末次更正。玩家本轮的场记优先，未获支持的时钟不影响同块里的天气与地点。 */
export function reconcileSceneTime(input: SceneExtractionInput, patches: SceneLedgerPatch[],
  stated: string | undefined, external: boolean, reset: boolean) {
  let candidate: string | undefined;
  for (const patch of patches) {
    if (patch.timeAndScene?.storyTime === undefined) continue;
    const { storyTime, ...other } = patch.timeAndScene;
    patch.timeAndScene = other;
    candidate = storyTime;
  }
  const last = input.scene.timeAndScene.storyTime;
  const previous = reset ? "" : last;
  const accepted = stated ? anchorSceneDay(stated, last)
    : external || candidate === undefined ? candidate : inlineTime(input, candidate, previous);
  if (accepted === undefined) return;
  const storyTime = !sceneDatePrefix(accepted) && sceneClockField(accepted)
    ? sceneDatePrefix(previous) + accepted : accepted;
  patches.push({ timeAndScene: { storyTime } });
}
