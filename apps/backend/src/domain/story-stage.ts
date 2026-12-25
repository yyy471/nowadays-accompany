import { sameBrush } from "./illustration-style.js";
import type { Artwork, StageCut, StoryTurn, TurnHeader } from "./story.js";
import type { StoryPatch } from "./story-writing.js";

/** 演出行号只转换一次。玩家原文也占一行，场记从第一行新正文开始计数。 */
export function stageCuts(patch: StoryPatch, turn: StoryTurn): StageCut[] {
  const offset = Number(!!turn.action) - 1;
  return (patch.cuts ?? []).filter(c => c.line + offset < turn.frames.length)
    .map(({ line, place, people, environment }) => ({
      frame: line + offset, ...(place && { place }), ...(people && { people }), ...(environment && { environment }),
    }))
    .sort((a, b) => a.frame - b.frame);
}

// 场记漏标昼夜切换时，以明确的时段为兜底。普通分钟流逝不影响复用。
function light(clock: string) {
  if (/夜|晚间|凌晨|午夜|黑暗/u.test(clock)) return "night";
  if (/黄昏|傍晚|日落|暮色|夕阳/u.test(clock)) return "dusk";
  if (/清晨|黎明|破晓|日出|拂晓/u.test(clock)) return "dawn";
  if (/白天|白日|上午|中午|下午|正午|午后|早上/u.test(clock)) return "day";
  return "";
}

interface Stage {
  place: string;
  people: string[];
  clock: string;
  backdrop: number;
  pose: number;
}
type SceneImage = Pick<Artwork, "turnId" | "frame" | "display">;

/** 只处理读到的转换。重访可以用空镜，但不让曾经离场的角色随旧合影重新出现。 */
export function stageTimeline(turns: TurnHeader[]) {
  const marks = new Map<string, { frame: number; stage: Stage }[]>();
  const states = new Map<string, TurnHeader>();
  let stage: Stage = { place: "", people: [], clock: "", backdrop: 0, pose: 0 };
  let daylight = "";
  for (const turn of turns) {
    states.set(turn.id, turn);
    const entries = [{ frame: -1, stage }];
    const cuts = turn.cuts ?? [];
    const at = turn.arrival ?? cuts.find(c => c.place)?.frame ?? 0;
    const positions = new Set([0, at, ...cuts.map(c => c.frame)]);
    const changedLight = light(turn.clock);
    const lightCut = cuts.find(c => c.environment)?.frame ?? at;
    const castCut = cuts.some(c => c.people !== undefined);
    for (const frame of [...positions].sort((a, b) => a - b)) {
      const here = cuts.filter(c => c.frame === frame);
      const place = here.find(c => c.place)?.place ?? (frame === at ? turn.place : stage.place);
      const people = here.find(c => c.people)?.people ?? (frame === at && !castCut ? turn.people : stage.people);
      const relight = frame === lightCut && !!changedLight && !!daylight && daylight !== changedLight;
      const environment = relight || here.some(c => c.environment);
      const changed = stage.place !== place || environment || here.some(c => !c.people) ||
        (frame === at && turn.arrival !== undefined);
      stage = {
        place, people, clock: frame >= lightCut ? turn.clock : stage.clock,
        backdrop: stage.backdrop + Number(environment),
        pose: stage.pose + Number(changed),
      };
      entries.push({ frame, stage });
    }
    daylight = changedLight || daylight;
    marks.set(turn.id, entries);
  }
  function at(id: string, frame: number) {
    const entries = marks.get(id);
    if (!entries) return;
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i]!.frame <= frame) return entries[i]!.stage;
    }
    return;
  }
  // 只判断后台是否需要新图。前台可在等待绘制时继续显示上一张原图。
  function valid(art: SceneImage, target: TurnHeader, frame: number) {
    const from = states.get(art.turnId);
    if (!from || !sameBrush(from.artStyle, target.artStyle) || from.sequence > target.sequence ||
      (from.id === target.id && art.frame > frame)) return false;
    const there = at(from.id, art.frame);
    const here = at(target.id, frame);
    if (!there || !here || there.place !== here.place || there.backdrop !== here.backdrop) return false;
    const view = art.display;
    if (view?.kind === "environment") return true;
    if (there.pose !== here.pose) return false;
    if (view?.kind === "moment" && (from.id !== target.id || frame > (view.through ?? art.frame))) return false;
    const cast = view?.subjects ?? there.people;
    // 不能只比较起终点。离开又回来的同伴不能让旧的同框姿势重新生效。
    for (let i = from.sequence; cast.length && i <= target.sequence; i++) {
      const t = turns[i - turns[0]!.sequence];
      if (!t) return false;
      for (const entry of marks.get(t.id)!) {
        if (entry.frame < 0 || (t.id === from.id && entry.frame <= art.frame) || (t.id === target.id && entry.frame > frame)) continue;
        if (cast.some(name => !entry.stage.people.includes(name))) return false;
      }
    }
    return true;
  }
  return { at, valid };
}
