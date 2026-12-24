import { storyBrush } from "./illustration-style.js";
import type { PaintInput, StoryHead, StoryTurn } from "./story.js";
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
export function imageBrief(head: StoryHead, turn: StoryTurn, input: PaintInput, nearby: StoryTurn[] = [], shot?: ShotPlan, compact = false) {
  const { world, page } = head;
  const portrait = input.kind === "portrait";
  const cover = input.kind === "cover";
  const environment = shot?.display.kind === "environment";
  const style = storyBrush(head.options.artStyle, environment);
  const arrival = turn.arrival ?? 0;
  const entered = turn.cuts?.filter(c => c.place && c.frame <= input.frame).at(-1)?.frame ?? 0;
  const first = portrait || cover ? 0 : Math.max(entered, input.frame >= arrival ? arrival : 0);
  const start = Math.max(first, input.frame - 3);
  const recent = turn.frames.slice(start, input.frame + 1).filter(f => !head.basedOnNovel || f.speaker !== "我");
  const protagonist = head.basedOnNovel ? world.visual : page.protagonist;
  const earlier = nearby.filter(t => t.sequence < turn.sequence && t.sequence >= head.validFrom && t.place === turn.place)
    .flatMap(t => t.frames).concat(turn.frames.slice(first, start))
    .filter(f => !f.speaker).map(f => f.text).join("\n");
  const subjects = shot?.display.subjects ?? turn.people;
  const cast = world.people.filter(p => portrait ? p.name === input.name : subjects.includes(p.name));
  const people = cast.slice(0, 8).map(p => [p.name, p.appearance.slice(0, 330), p.condition.slice(0, 220)]);
  if (environment) {
    return [
      style, "无人环境空镜。画面仅由现场景物、空间和光线构成，前景空置，反射中也只有景物。保留空间透视与自然光影，无字画面。",
      page.genre, turn.clock, turn.place,
      shot.composition || "展现地点的整体环境与地标，保留下方暗部。",
      ...world.lore.filter(a => a.title === turn.place).map(a => a.text.slice(0, 600)),
      ...world.facts.filter(f => turn.place.includes(f.subject)).map(f => f.detail),
    ].join("\n");
  }
  if (compact) {
    // 本机工作流直接编码提示词。把人、空间和当前动作排在前面，避免把履历和长篇旁白当作布景。
    const hero = !portrait && shot?.hero !== false;
    const secondary = cover ? cast.slice(0, 1) : cast;
    const pair = cover && hero && secondary.length === 1;
    // 本机双人封面先用胸像减少道具与肢体串位。玩家指定镜头时让出构图。
    const close = pair && !input.direction && !shot?.composition;
    const crop = (text: string) => close ? text.split(/[，。；、！？\n]/u)
      .filter(part => !/(?:肢|手|臂|腕|指尖|腰|握|持|背包|挎|鞋|裤|裙摆|脚|腿|靴|抬|拎|刀|剑|枪|弓|斧|盾)/u.test(part))
      .join("，").slice(0, 96) : text;
    const pose = shot?.composition || (!cover && !portrait && recent.at(-1)?.text) || "";
    const look = protagonist.match(/【[^】]*(?:外貌|形象|外观)[^】]*】([^【\n]+)/u)?.[1];
    const main = look ? protagonist.split(/[\n，。]/u)[0] + "，" + look : protagonist;
    return [
      style,
      portrait ? "单人全身定妆照，从头到脚，双脚入画，背景素净。" :
        (close ? "两人同框，胸像近景，左前右后，互相侧望。腰部以下在画外，两侧与人物之间露出可辨认的现场景物。" : "单幅横向电影画面，主体居中偏上，完整呈现场景的前中远景。") +
        [turn.place, turn.clock].filter(Boolean).join("，") + "。",
      ...world.facts.map(f => f.subject + "，" + f.detail),
      pose,
      hero && (pair ? "画面左侧的主角，" : "主角，") + crop(main).slice(0, 175),
      ...secondary.map(person => (pair ? "画面右侧的另一人，" : "") + person.name + "，" +
        [crop(person.appearance), !close && person.condition].filter(Boolean).join("。")),
      !portrait && world.visual.slice(0, 300),
      input.direction,
      close ? "双人近景，光影与现场一致，背景延伸至画面边缘，无字画面。" : "精确保持各自的身体结构和物件归属。自然的手势与视线，统一光影，干净的无字画面。",
    ].filter(Boolean).join("\n");
  }
  const brief = [
    style, "单幅完整画面，人物动作、手势与目光自然，构图、光源、时间和天气取自当前分镜。",
    "保持当地生活和服装的时代感。禁止拼贴、分屏、文字、气泡、题字、字幕、水印、界面和任何前景立绘叠加。",
    "题材 " + page.genre,
    portrait
      ? "一个人从头到脚的完整定妆图，自然站姿，素净有层次的背景，突出脸、穿着和道具，双脚完整入画。只画 " + input.name
      : cover
        ? "无字电影海报，人物和环境自然融合，视觉重点偏中上方，左下保留柔和的暗部留白。只用当下可见信息，不预示未来。卷名仅用于参考 " + currentVolume(head).title
        : "构图主体放在中上区域，画面下部留出不抢眼的环境。仅画最后一个分镜的现场，之前几行帮助理解，台词无需画成字。人物无需正面看镜头。",
    !portrait && "时间与场所 " + turn.clock + "，" + turn.place,
    cover && cast.length === 1 && "主角和在场同伴同框，前后错开，面孔、体态、随身物件与身体变化分别对应本人。",
    !portrait && shot?.hero !== false && !head.basedOnNovel && "主角的已知形象 " + protagonist.slice(0, 600),
    "可入镜的角色资料，按构图选取。台词和旁白仅提及的人物不入镜 " + JSON.stringify(people),
    !portrait && earlier && "已有场景旁白仅用于延续物件和外观，禁止再演旧动作 " +
      (earlier.length > 2200 ? earlier.slice(0, 1300) + "…" + earlier.slice(-900) : earlier),
    !portrait && world.visual && "以美术笔记校对主角、道具的颜色、结构和损伤，保留已经明确的细节 " + world.visual.slice(0, 1400),
    !portrait && "当前分镜 " + JSON.stringify(recent).slice(-1800),
    shot?.composition && "本镜的构图与动作，以分镜当时已发生的事实为准 " + shot.composition,
    input.direction && "画面调整意图 " + input.direction.slice(0, 800),
    "以下现状优先于一切旧印象与调整要求。严格遵守伤势、身体缺失、衣物、地点与持物限制。不可自行修复、加回肢体或展示不可能的动作。避免血腥特写，必要时换构图。" + JSON.stringify(world.facts),
  ].filter(Boolean);
  return brief.join("\n");
}
