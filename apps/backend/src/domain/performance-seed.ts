import type { MessageSegmentDraft } from "./message-segments.js";
import type { SceneBackground } from "./scene-background.js";
import type { InlinePerformanceDirective } from "./inline-performance-tags.js";
import { resolveSpritePerformance, spritePerformanceSchema, type SpritePerformance } from "./sprite-performance.js";

type Sprite = { assetId: string; displayName: string; performance?: SpritePerformance };
export type PerformanceWardrobe = ReadonlyMap<string, {
  home: { assetId: string } | null;
  sprites: readonly Sprite[];
}>;

interface Selection {
  value: string;
  messageId: string;
  segmentId: string;
  remaining: number;
}

/** 表情和语气各有自己的明确来源。作者绑定和一次性动作不进入继承队列。 */
export interface PerformanceSeed {
  scope: string;
  outfitId: string | null;
  place: string;
  sprite?: Selection;
  voice?: Selection;
}

export function breaksPerformance(text: string) {
  return /换场|转场|场景切换|镜头一转|另一天|次日|翌日|第二天|几天后|多年后|(?:来到|走进|抵达|搬到|转移到|回到)了?[^，。！？\n]{1,18}(?:[，。！？\n]|$)|(?:收起|敛去|失去|没了|止住|褪去)(?:了)?(?:笑|怒|泪)|(?:笑意|笑容|神色|脸色|表情|语气)(?:一|骤|突|顿|忽|渐|变|转|冷|沉|消|僵)|不再笑|破涕为笑|转怒为笑|勃然大怒|泣不成声|放声大哭|突然(?:笑|哭|怒)|情绪反转/u.test(text);
}

function unique(sprites: readonly Sprite[], name: string) {
  const matches = sprites.filter(sprite => sprite.displayName === name);
  return matches.length === 1 ? matches[0] : undefined;
}

// 只按短标签或明确的外显动作判断反转，不从人物台词推断心理。
function reversed(before: string, now: string) {
  const happy = /笑|开心|高兴|喜悦|欢快|愉快|雀跃/u;
  const upset = /生气|愤怒|恼火|愤慨|悲伤|伤心|难过|哭泣|哽咽|含泪|恐惧|惊恐|痛哭|哭了起来|泪流满面|怒不可遏|大怒/u;
  return (happy.test(before) && upset.test(now)) || (upset.test(before) && happy.test(now));
}

function semanticSprite(sprites: readonly Sprite[], voice: string) {
  const matches = sprites.filter(s => s.displayName === voice || s.performance?.voice === voice);
  return matches.length === 1 ? matches[0] : undefined;
}

function spend(selection: Selection | undefined, own: boolean, currentMessageId: string): Selection | undefined {
  if (!selection || ![1, 2].includes(selection.remaining)) return;
  // 同一轮回复内保持“表情延续到下一个标记”，不消耗跨轮前 1–2 个有效句段的短时继承预算。
  if (selection.messageId === currentMessageId) return selection;
  const remaining = selection.remaining - Number(own);
  return remaining ? { ...selection, remaining } : undefined;
}

/** 只消费当前段的指令。上个发布单元的剩余预算与模型分片、重试次数无关。 */
export function advancePerformance(input: {
  scope: string;
  previous?: PerformanceSeed | undefined;
  outfitId: string | null;
  wardrobe: PerformanceWardrobe;
  segment: Pick<MessageSegmentDraft, "kind" | "text" | "otherSpeaker"> & {
    messageId: string; segmentId: string; background?: SceneBackground;
  };
  directives: readonly InlinePerformanceDirective[];
}) {
  const { segment, wardrobe, scope, directives } = input;
  const own = !segment.otherSpeaker;
  const place = segment.background ? JSON.stringify([segment.background.location, segment.background.subLocation]) : "";
  const previous = input.previous?.scope === scope && input.previous.place === place &&
    !breaksPerformance(segment.text) ? input.previous : undefined;
  let outfitId = input.outfitId;
  let spriteId: string | undefined;
  let voice: string | undefined;
  let conflict = false;
  for (const tag of directives) {
    if (tag.outfit && wardrobe.has(tag.outfit) && outfitId !== tag.outfit) {
      outfitId = tag.outfit;
      spriteId = voice = undefined;
      conflict = false;
    }
    if (tag.sprite || tag.spriteConflict) {
      spriteId = tag.sprite;
      conflict = !!tag.spriteConflict;
    }
    if (tag.voice) voice = spritePerformanceSchema.shape.voice.safeParse(tag.voice).data;
  }
  const outfit = outfitId ? wardrobe.get(outfitId) : undefined;
  const sprites = outfit?.sprites ?? [];
  const changed = previous && previous.outfitId !== outfitId;
  const old = previous?.outfitId ? wardrobe.get(previous.outfitId)?.sprites ?? [] : [];
  const prior = previous?.sprite;
  const priorSprite = prior && [1, 2].includes(prior.remaining)
    ? old.find(s => s.assetId === prior.value) : undefined;
  const inherited = changed && priorSprite
    ? unique(old, priorSprite.displayName) && unique(sprites, priorSprite.displayName)
    : priorSprite;
  // 仅用当前合法语气做唯一同名匹配，不猜测台词中提到的情绪属于谁。
  const explicit = own && spriteId ? sprites.find(s => s.assetId === spriteId) : undefined;
  const semantic = own && voice && !conflict ? semanticSprite(sprites, voice) : undefined;
  const chosen = explicit ?? semantic;
  const oldTone = [priorSprite?.displayName, priorSprite?.performance?.voice, previous?.voice?.value].join(" ");
  const narration = own && segment.kind === "narration" ? segment.text : "";
  const turn = /(?:破涕为笑|开怀大笑|喜笑颜开|哭了起来|失声痛哭|泪流满面|怒不可遏|勃然大怒)/u.exec(narration)?.[0];
  const newTone = [chosen?.displayName, chosen?.performance?.voice, own && voice, turn].join(" ");
  conflict ||= reversed(oldTone, newTone) || !!(changed && spriteId && !explicit);
  const sprite = chosen ?? (conflict ? undefined : inherited);
  const oldVoice = changed || conflict || !previous?.voice ||
    !spritePerformanceSchema.shape.voice.safeParse(previous.voice.value).success ? undefined : previous.voice;
  const currentVoice = own ? voice : undefined;
  const selection = (value: string): Selection => ({
    value, messageId: segment.messageId, segmentId: segment.segmentId, remaining: 2,
  });
  const nextSprite = chosen ? selection(chosen.assetId) : sprite && prior
    ? spend({ ...prior, value: sprite.assetId }, own, segment.messageId) : undefined;
  const nextVoice = currentVoice ? selection(currentVoice) : spend(oldVoice, own, segment.messageId);
  const seed: PerformanceSeed = { scope, place, outfitId,
    ...(nextSprite && { sprite: nextSprite }), ...(nextVoice && { voice: nextVoice }) };
  const { voiceEmotion, spriteMotion } = resolveSpritePerformance(sprite?.performance, segment,
    currentVoice ?? (oldVoice && [1, 2].includes(oldVoice.remaining) ? oldVoice.value : null));
  return { seed, outfitId, homeAssetId: outfit?.home?.assetId ?? null, spriteAssetId: sprite?.assetId ?? null,
    voiceEmotion, spriteMotion: chosen ? spriteMotion : null };
}
