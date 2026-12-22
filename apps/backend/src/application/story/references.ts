import { activeStyleImage } from "../../domain/illustration-style.js";
import { storyImageLimit, type ModelChoice } from "../../domain/model-directory.js";
import type { Artwork, PaintInput, StoryHead, StoryTurn } from "../../domain/story.js";
import type { ShotPlan } from "../../domain/story-shots.js";
import { chooseVisuals, imageAllowed, referenceInstructions, type VisualCandidate } from "../../domain/visual-library.js";
import type { StoryImage } from "../../storage/story/story-store.js";

interface Sources {
  book: StoryHead;
  current: StoryHead;
  turn: StoryTurn;
  input: PaintInput;
  model: ModelChoice;
  local: boolean;
  shot?: ShotPlan | undefined;
  portraits?: () => Artwork[];
  load: (id: string) => StoryImage | undefined;
}

/** 画面以当时的事实为准，发送权限还须在派发时依然有效。试画与正式出图共用选图路径。 */
export function storyReferences({ book, current, turn, input, model, local, shot, portraits, load }: Sources) {
  const limit = storyImageLimit(model);
  const empty = { references: [] as StoryImage[], guidance: "", attachments: [] as { id: string; label: string }[] };
  if (!limit) return empty;
  const background = shot?.display.kind === "environment";
  const portrait = input.kind === "portrait";
  const hero = !portrait && !background && (shot?.hero ?? (!shot?.display.subjects || input.kind === "cover"));
  const people = background ? [] : portrait ? [input.name] :
    [...(shot?.display.subjects ?? turn.people), ...(hero ? ["主角"] : [])];
  const text = [!portrait && turn.place, !background && !portrait && turn.frames[input.frame]?.text,
    shot?.composition, input.direction, portrait && input.name].filter(Boolean).join("\n");
  const candidates: VisualCandidate<StoryImage>[] = [];

  if (!background && (book.visualEpoch ?? 0) === (current.visualEpoch ?? 0)) {
    for (const art of portraits?.() ?? []) {
      const seq = art.sequence;
      if (art.kind !== "portrait" || !seq || seq > turn.sequence || seq < book.validFrom ||
          book.retired?.includes(art.id) || current.retired?.includes(art.id) || !people.includes(art.name)) continue;
      if (input.base ? input.base !== art.id : !art.selected) continue;
      candidates.push({ subject: art.name, objectId: "person:" + art.name, priority: 90,
        info: { id: art.id, kind: "person", version: "选定定妆", origin: "", permission: "cloud", current: true },
        load: () => load(art.id) });
    }
  }
  if (model.origin !== "legacy") {
    const authorized = new Map(current.visuals?.map(v => [v.id, v]));
    for (const asset of book.visuals ?? []) {
      const live = authorized.get(asset.id);
      if (!live || live.objectId !== asset.objectId || !imageAllowed(live, local) ||
          asset.epoch !== (book.visualEpoch ?? 0) || live.epoch !== (current.visualEpoch ?? 0) ||
          live.epoch !== asset.epoch || asset.since > turn.sequence || asset.volume > turn.volume) continue;
      const entry = asset.target === "lore" && book.world.lore.find(l => l.title === asset.subject);
      if (asset.target === "lore" && !entry || portrait && asset.target !== "person") continue;
      candidates.push({ subject: asset.subject, objectId: asset.target === "person" ? "person:" + asset.subject : asset.objectId,
        info: asset, aliases: entry && entry.keywords || [], load: () => load(asset.id) });
    }
  }
  const selected = chooseVisuals(candidates, { text, people, background, local, limit });
  const sample = !background && activeStyleImage(book.options);
  const style = sample && sample === activeStyleImage(current.options) && current.validFrom === book.validFrom &&
    (selected.length < limit || limit >= 2 && selected.at(-1)?.info.kind !== "person") ? load(sample) : undefined;
  if (style && selected.length >= limit) selected.pop();
  const references = selected.map(v => v.image);
  const attachments = selected.map(row => ({ id: row.info.id, label: row.subject }));
  let guidance = referenceInstructions(selected);
  // 双人封面中，单人定妆容易同时影响两张脸。为没有人像资料的一方在参考说明旁重申文字依据。
  if (input.kind === "cover" && people.length === 2 && hero) {
    const companion = people.find(name => name !== "主角");
    const faces = selected.filter(v => v.info.kind === "person");
    const only = faces.length === 1 ? faces[0]?.subject : undefined;
    const person = book.world.people.find(p => p.name === companion);
    if (person && only && (only === "主角" || only === person.name)) {
      const other = only === "主角" ? person.name : "主角";
      const description = only === "主角" ? person.appearance : book.page.protagonist;
      const appearance = description.match(/^[^\n]{1,160}[。！？]/u)?.[0];
      guidance += "\n双人封面分开造型。左侧是主角，右侧是「" + person.name + "」。仅「" + only + "」有人像参考。"
        + "「" + other + "」没有人像参考，只按自己的文字档案另画，面孔和服装要能一眼区分。"
        + (appearance ? "复核档案中的外形。" + appearance + "若外形已变，服从最新现状。" : "");
    }
  }
  if (style && sample) {
    attachments.push({ id: sample, label: "画风参考" });
    const index = references.push(style);
    guidance += "\n第 " + index + " 张是画风参考图，仅参考线条、比例、笔触、材质和上色。不要复制图中人物、服饰、动作、场景或光照。当前分镜和永久事实优先。";
  }
  return { references, guidance, attachments };
}
