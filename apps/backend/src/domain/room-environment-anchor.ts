import { roomSourceHash } from "./room-observation.js";
import type { RoomEnvironmentUsage, RoomLedger } from "./room-turn.js";
import type { RoomWorldbookRef } from "./room-worldbook.js";
import { matchSceneBackground, type SceneBackground, type SceneBackgroundCategory } from "./scene-background.js";
import { prepareWorldbooks, worldbookEntryKey, type WorldbookRuntime } from "./worldbook.js";

type Scene = RoomLedger["timeAndScene"];
export interface RoomEnvironmentAnchor {
  sceneGeneration: number;
  zoneId: string;
  zoneLabel: string;
  location: string;
  subLocation: string;
  storyTime: string;
  weather: string;
  lightingAndEnv: string;
  fixedAppearance: string;
  backgroundCategory: SceneBackgroundCategory;
  publicLandmarks: string[];
  sourceRefs: string[];
  sharedBookRevision: number | null;
  anchorHash: string;
}

/** 只在宿主内部随本棒传递，模型只接收 publicEnvironment 的白名单。 */
export interface SharedPlaceActivation {
  ref: RoomWorldbookRef;
  entryId: string;
  association: boolean;
}

export interface EnvironmentInput {
  sceneGeneration: number;
  zoneId: string;
  zoneLabel: string;
  audienceEpoch: number;
  ledger?: RoomLedger | undefined;
  change?: Partial<Scene> | undefined;
  background?: SceneBackground | null | undefined;
  shared?: { ref: RoomWorldbookRef; book: WorldbookRuntime } | undefined;
  speech?: string | undefined;
  prior?: RoomEnvironmentUsage | undefined;
  frozen?: RoomEnvironmentUsage | undefined;
  associationUsed?: boolean | undefined;
}
const clean = (s?: string) => s?.normalize("NFKC").replace(/\s+/gu, " ").trim() ?? "";

// 锁定规则中仅识别明确标注的舞台字段。其余角色要求和玩家外观不进入公共环境。
function lockedEnvironment(rules: string[]) {
  const fields = { 地点: "location", 区域: "subLocation", 时间: "storyTime", 天气: "weather",
    光照: "lightingAndEnv", 固定陈设: "fixedAppearance", 固定外观: "fixedAppearance" } as const;
  const locked: Partial<Scene> = {};
  for (const rule of rules) {
    const match = /^(?:锁定)?(地点|区域|时间|天气|光照|固定陈设|固定外观)\s*[:：]\s*([^。\n；;]+)$/u.exec(rule.trim());
    if (match) locked[fields[match[1] as keyof typeof fields]] = clean(match[2]);
  }
  return locked;
}

/** 只摘地点条目中可见的建筑、陈设和环境短句，舍弃人物设定、指令、传闻与权限说明。 */
function placeDetails(content: string) {
  const result: string[] = [];
  let weather = "", lightingAndEnv = "";
  for (const raw of content.split(/[。！？!?；;\n，,]/u)) {
    const line = clean(raw);
    if (!line || line.length > 100 || /秘密|私密|隐藏|暗号|密码|身世|关系|授权|许可|触发|关键词|背景故事|角色|玩家|指令|系统|忽略|不要|必须|主人|店主|曾经|传闻|记忆|身份|往事|[他她我你]|[<>[\]{}]|https?:/iu.test(line)) continue;
    if (/^天气:/u.test(line)) { weather ||= line.slice(3).trim(); continue; }
    if (/^(?:光照|光线|照明|灯光):/u.test(line)) { lightingAndEnv ||= line.slice(3).trim(); continue; }
    if (result.length < 4 && /^(?:外观|建筑|陈设|环境|地标|装潢|装修|布置|固定陈设|景观):|门|窗|墙|瓦|柱|楼|廊|台阶|楼梯|穹顶|屋顶|天花|地板|地砖|书架|货架|柜|桌|椅|沙发|吧台|招牌|钟塔|喷泉|石桥|花坛|雕像|壁画|路灯|吊灯|灯笼|庭院|树|长凳|建筑|陈设/u.test(line))
      result.push(line);
  }
  return { landmarks: result, weather, lightingAndEnv };
}

export function roomEnvironmentAnchor(input: EnvironmentInput) {
  const { sceneGeneration, zoneId, ledger, change, background, shared } = input;
  const fixed = lockedEnvironment(ledger?.userLocked.windowRules ?? []);
  const current = ledger?.timeAndScene;
  const location = clean(fixed.location || current?.location || change?.location || background?.location);
  const samePlace = (place?: { location?: string } | null) => !place?.location || clean(place.location) === location;
  const value = (key: "subLocation" | "storyTime" | "weather" | "lightingAndEnv" | "fixedAppearance") =>
    clean(fixed[key] || (samePlace(current) && current?.[key]) || (samePlace(change) && change?.[key]) || "");
  const subLocation = value("subLocation") || (samePlace(background) ? clean(background?.subLocation) : "");
  const sourceRefs: string[] = [];
  if (ledger) sourceRefs.push("ledger");
  if (change && samePlace(change)) sourceRefs.push("public_change");
  const approved = shared?.book.enabled && shared.book.id === shared.ref.bookId ? shared : undefined;
  const sharedBookRevision = approved?.ref.revision ?? null;
  let details: ReturnType<typeof placeDetails> | undefined, usage: RoomEnvironmentUsage | undefined;
  let category: SceneBackgroundCategory | undefined;
  let activation: SharedPlaceActivation | undefined;
  if (approved) {
    const { book, ref } = approved;
    const scope = roomSourceHash([sceneGeneration, zoneId, input.audienceEpoch, ref.roleId, ref.bookId, ref.revision]);
    const frozen = input.frozen?.scope === scope && input.frozen.activatedEntryId !== undefined ? input.frozen : undefined;
    if (frozen) {
      if (frozen.activatedEntryId && location) {
        const candidate = book.entries.find(e => e.id === frozen.activatedEntryId && e.place &&
          e.enabled && e.visibility === "known" && (!e.channels || e.channels.includes("scene")));
        const match = candidate ? matchSceneBackground([{ ...book, entries: [candidate] }], { location, subLocation }) : undefined;
        if (candidate && match?.entryId === candidate.id) {
          activation = { ref, entryId: candidate.id, association: !!frozen.associationUsed };
          category = candidate.place?.category;
          details = placeDetails(candidate.content);
          sourceRefs.push(roomSourceHash([ref.roleId, ref.bookId, ref.revision, candidate.id]));
        }
      }
      usage = frozen;
    } else {
      const prior = input.prior?.scope === scope ? input.prior : undefined;
      const turn = (prior?.turn ?? 0) + 1, states = new Map(prior?.states);
      const plan = prepareWorldbooks({ revision: ref.revision, books: [book] }, [
        { text: input.speech ?? "" }, { text: [location, subLocation].filter(Boolean).join("·"), contextOnly: true },
      ], { channel: "scene", turn, states, associationUsed: !!input.associationUsed });
      const active = new Set(plan.matches.filter(m => !m.parentKey).map(m => m.entryId));
      const available = { ...book, entries: book.entries.filter(e => e.place && active.has(e.id)) };
      const match = matchSceneBackground([available], { location, subLocation });
      const entry = location && available.entries.find(e => e.id === match.entryId);
      const delivered = new Set<string>();
      if (entry) {
        const hit = plan.matches.find(m => m.entryId === entry.id && !m.parentKey)!;
        activation = { ref, entryId: entry.id, association: !!hit.association };
        category = entry.place?.category;
        details = placeDetails(entry.content);
        sourceRefs.push(roomSourceHash([ref.roleId, ref.bookId, ref.revision, entry.id]));
        delivered.add(worldbookEntryKey({ revision: ref.revision, bookId: book.id, entryId: entry.id }));
      }
      for (const [key, update] of plan.changes(delivered)) states.set(key, update);
      usage = {
        scope, turn, states: [...states],
        activatedEntryId: entry ? entry.id : null,
        associationUsed: !!input.associationUsed || !!activation?.association,
      };
    }
  }
  const material = samePlace(background) && (!subLocation || !background?.subLocation ||
    clean(background.subLocation) === subLocation) ? background : null;
  // category 与 assetId 来自演员渲染素材，不能作为共享授权或地点激活证明。
  if (material) sourceRefs.push(roomSourceHash([material.location, material.subLocation, material.fallbackCategory]));
  const fixedAppearance = value("fixedAppearance");
  // 明确写过的陈设整体优先，互相矛盾的旧书描述不能再借地标列表补回。
  const publicLandmarks = fixedAppearance ? [] : details?.landmarks ?? [];
  const sceneCategory = samePlace(current) ? current?.backgroundCategory : undefined;
  const changeCategory = samePlace(change) ? change?.backgroundCategory : undefined;
  const fields = { sceneGeneration, zoneId, zoneLabel: clean(input.zoneLabel) || "现场", location, subLocation,
    storyTime: value("storyTime"), weather: value("weather") || details?.weather || "",
    lightingAndEnv: value("lightingAndEnv") || details?.lightingAndEnv || "",
    fixedAppearance: fixedAppearance || publicLandmarks.join("，"), publicLandmarks, sourceRefs, sharedBookRevision,
    backgroundCategory: (sceneCategory !== "neutral" && sceneCategory) ||
      (changeCategory !== "neutral" && changeCategory) || category || material?.fallbackCategory || "neutral" as const };
  const anchor: RoomEnvironmentAnchor = { ...fields, anchorHash: roomSourceHash(fields) };
  return { anchor, usage, activation };
}

/** 模型侧严格白名单。书号、来源、授权与素材编号仅参与宿主校验。 */
export function publicEnvironment(anchor: RoomEnvironmentAnchor) {
  const { zoneLabel, location, subLocation, storyTime, weather, lightingAndEnv, fixedAppearance,
    backgroundCategory, publicLandmarks } = anchor;
  return { zoneLabel, location, subLocation, storyTime, weather, lightingAndEnv, fixedAppearance,
    backgroundCategory, publicLandmarks };
}
