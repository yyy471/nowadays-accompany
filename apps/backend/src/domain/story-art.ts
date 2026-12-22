import type { Artwork, PaintInput, StoryHead, StoryTurn } from "./story.js";
import { currentVolume } from "./story-state.js";
import type { ShotPlan } from "./story-shots.js";
import type { StoryPatch } from "./story-writing.js";

export function automaticShots(head: StoryHead, turn: StoryTurn, patch: StoryPatch, firstVisit: boolean, latest?: number) {
  const { options } = head;
  if (!options.painter || options.drawing === "manual") return [];
  const begin = Number(Boolean(turn.action));
  if (begin >= turn.frames.length) return [];
  const usable = (n: number) => begin + n - 1 >= begin && begin + n - 1 < turn.frames.length;
  const key = usable(patch.keyframe) ? patch.keyframe + begin - 1 : begin;
  const arrival = turn.arrival ?? begin;
  if (options.drawing === "places") return firstVisit ? [arrival] : [];
  if (options.drawing === "keyframes") {
    // 同场只占一个名额。若关键动作在抵达之前，只有重大事件优先于新地点。
    if (firstVisit) return [usable(patch.keyframe) && (key >= arrival || patch.major) ? key : arrival];
    if (patch.major || (usable(patch.keyframe) && (latest === undefined || turn.sequence - latest >= 3))) return [key];
    return [];
  }
  const shots = patch.shots.filter(usable).map(i => begin + i - 1);
  return [...new Set([begin, arrival, ...shots, ...(turn.cuts ?? []).filter(c => c.place).map(c => c.frame), key])].sort((a, b) => a - b);
}

export function dimensions(model: string, portrait: boolean, highest: boolean) {
  const flexible = /^gpt-image-2(?:[.-]|$)/i.test(model);
  const [long, short] = flexible ? highest ? [2048, 1152] as const : [1536, 864] as const : [1536, 1024] as const;
  return { width: portrait ? short : long, height: portrait ? long : short };
}

/** 同一轮可以先告别、再到达。抵达行之前沿用出发地和当时的同伴，仍要服从永久事实。 */
export function departureScene(turn: StoryTurn, previous?: StoryHead): StoryTurn {
  if (!previous) return turn;
  const { world } = previous;
  return { ...turn, place: world.place, clock: world.clock, people: world.people.filter(p => p.present).map(p => p.name) };
}

/** 插画描述只取这一时刻可见的状态。定妆图不能冲掉新近发生的事实。 */
export function imageBrief(head: StoryHead, turn: StoryTurn, input: PaintInput, portraits: Artwork[], nearby: StoryTurn[] = [], shot?: ShotPlan) {
  const { world, page } = head;
  const portrait = input.kind === "portrait";
  const cover = input.kind === "cover";
  const environment = shot?.display.kind === "environment";
  const arrival = turn.arrival ?? 0;
  const entered = turn.cuts?.filter(c => c.place && c.frame <= input.frame).at(-1)?.frame ?? 0;
  const first = portrait || cover ? 0 : Math.max(entered, input.frame >= arrival ? arrival : 0);
  const start = Math.max(first, input.frame - 3);
  const recent = turn.frames.slice(start, input.frame + 1);
  const earlier = nearby.filter(t => t.sequence < turn.sequence && t.sequence >= head.validFrom && t.place === turn.place)
    .flatMap(t => t.frames).concat(turn.frames.slice(first, start))
    .filter(f => !f.speaker).map(f => f.text).join("\n");
  const cast = world.people.filter(p => portrait ? p.name === input.name :
    turn.people.includes(p.name) || recent.some(f => f.speaker === p.name || f.text.includes(p.name)));
  const people = cast.slice(0, 8).map(p => [p.name, p.appearance.slice(0, 330), p.condition.slice(0, 220)]);
  if (environment) {
    return [
      "无人环境空镜。画面仅由现场景物、空间和光线构成，前景空置，反射中也只有景物。高预算二次元动画电影，细腻材质、空间透视与自然光影，无字画面。",
      page.genre, turn.clock, turn.place,
      shot.composition || "展现地点的整体环境与地标，保留下方暗部。",
      ...world.lore.filter(a => a.title === turn.place).map(a => a.text.slice(0, 600)),
      ...world.facts.filter(f => turn.place.includes(f.subject)).map(f => f.detail),
    ].join("\n");
  }
  const brief = [
    "Single integrated anime film still. Painterly, precise expressive faces, elegant tapered ink lines, rich cel shading, delicate material detail, atmospheric perspective and cinematic lighting. A carefully staged moment, grounded anatomy, natural hands and gaze.",
    "高预算半厚涂二次元动画电影质感，克制的冷暖对比和体积光。保持当地生活和服装的时代感。禁止拼贴、分屏、文字、气泡、题字、字幕、水印、界面和任何前景立绘叠加。",
    "题材 " + page.genre,
    portrait
      ? "一个人从头到脚的完整定妆图，自然站姿，素净有层次的背景，突出脸、穿着和道具，双脚完整入画。只画 " + input.name
      : cover
        ? "无字电影海报，人物和环境自然融合，视觉重点偏中上方，左下保留柔和的暗部留白。只用当下可见信息，不预示未来。卷名仅用于参考 " + currentVolume(head).title
        : "构图主体放在中上区域，画面下部留出不抢眼的环境。仅画最后一个分镜的现场，之前几行帮助理解，台词无需画成字。人物无需正面看镜头。",
    !portrait && "时间与场所 " + turn.clock + "，" + turn.place,
    !portrait && "主角的已知形象 " + page.protagonist.slice(0, 600),
    "当前可见的人物参考，按镜头需要选择 " + JSON.stringify(people),
    !portrait && earlier && "已有场景旁白仅用于延续物件和外观，禁止再演旧动作 " +
      (earlier.length > 2200 ? earlier.slice(0, 1300) + "…" + earlier.slice(-900) : earlier),
    !portrait && world.visual && "以美术笔记校对主角、道具的颜色、结构和损伤，保留已经明确的细节 " + world.visual.slice(0, 1400),
    !portrait && "当前分镜 " + JSON.stringify(recent).slice(-1800),
    shot?.composition && "本镜的构图与动作，以分镜当时已发生的事实为准 " + shot.composition,
    input.direction && "画面调整意图 " + input.direction.slice(0, 800),
    portraits.length > 0 && "按顺序附有以下人物的定妆参考图。保留可见五官、发型、轮廓与服饰，按现状更正动作。参考图只影响角色一致性 " + portraits.map(p => p.name).join("、"),
    "以下现状优先于一切旧印象与调整要求。严格遵守伤势、身体缺失、衣物、地点与持物限制。不可自行修复、加回肢体或展示不可能的动作。避免血腥特写，必要时换构图。" + JSON.stringify(world.facts),
  ].filter(Boolean);
  return brief.join("\n");
}
