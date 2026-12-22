import { randomUUID } from "node:crypto";
import { AppError } from "../../domain/errors.js";
import type { SourceDocument, StoryWorld } from "../../domain/story.js";
import { visualCatalog, type StoryVisual, type VisualEdit } from "../../domain/visual-library.js";
import { decodeIllustrationSample } from "../../infra/illustration-sample.js";
import type { StoryImage, StoryStore } from "../../storage/story/story-store.js";
import type { StorySources } from "./research.js";

export interface VisualSample { image: StoryImage; origin: string }
const missing = () => new AppError(409, "STORY_VISUAL_MISSING", "对象或图源已发生变化，请重新选择。");

export async function readVisual(edit: VisualEdit, docs: SourceDocument[], sources: StorySources, signal: AbortSignal,
  store?: StoryStore): Promise<VisualSample | undefined> {
  if (edit.action !== "add") return undefined;
  signal.throwIfAborted();
  const { input } = edit;
  if (input.from === "upload") return { image: await decodeIllustrationSample(input.data), origin: "本地上传" };
  if (input.from === "page") {
    const doc = docs.find(s => s.id === input.document);
    const picture = doc?.images[input.index];
    if (!doc?.url || !picture) throw missing();
    const data = await sources.picture(picture.url, signal);
    signal.throwIfAborted();
    return { image: await decodeIllustrationSample("data:" + data.mime + ";base64," + data.bytes.toString("base64")),
      origin: doc.title + " · " + doc.url };
  }
  if (!store) throw missing();
  const { manuscript: { head }, progress } = store.read();
  const at = store.turn(progress.turnId);
  const art = store.artwork().find(a => a.id === input.asset);
  if (!art || !at || !art.sequence || art.sequence < head.validFrom || head.retired?.includes(art.id) ||
    art.sequence > at.sequence || (art.turnId === at.id && art.frame > progress.frame)) throw missing();
  const image = store.image(input.asset);
  if (!image) throw missing();
  return { image, origin: "本部画册 · 第 " + art.volume + " 卷 · 第 " + art.sequence + " 段" };
}

export function updateVisuals(world: StoryWorld, list: StoryVisual[] = [], edit: VisualEdit, sample: VisualSample | undefined,
  since = 1, volume = 1, epoch = 0): { rows: StoryVisual[]; added?: StoryVisual } {
  let rows = list.slice();
  let added: StoryVisual | undefined;
  if (edit.action === "add") {
    const { target, subject, version, permission } = edit;
    const valid = target === "hero" ? subject === "主角" : target === "person" ?
      world.people.some(p => p.name === subject) : world.lore.some(a => a.title === subject);
    if (!sample || !valid) throw missing();
    const group = list.filter(v => v.target === target && v.subject === subject);
    added = { id: randomUUID(), target, subject, kind: target === "lore" ? edit.kind : "person",
      objectId: group[0]?.objectId ?? randomUUID(), current: !group.some(v => v.current), permission, version,
      origin: sample.origin, since, volume, epoch };
    rows.push(added);
  } else {
    const prior = rows.find(v => v.id === edit.id);
    if (!prior) throw missing();
    if (edit.action === "select") rows = rows.map(v => v.objectId !== prior.objectId ? v :
      v.id === prior.id ? { ...v, current: true, since, volume, epoch } : { ...v, current: false });
    if (edit.action === "permission") rows = rows.map(v => v.id === prior.id ? { ...v, permission: edit.permission } : v);
    if (edit.action === "remove") rows = rows.filter(v => v.id !== prior.id);
  }
  const result = visualCatalog.safeParse(rows);
  if (!result.success) throw new AppError(409, "STORY_VISUAL_LIMIT", "每个对象可保存六张图，整部最多三百张。请先移除旧图。");
  return { rows: result.data, ...(added && { added }) };
}
