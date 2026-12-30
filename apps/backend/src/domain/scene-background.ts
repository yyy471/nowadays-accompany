import { z } from "zod";

export const sceneBackgroundCategorySchema = z.enum(["indoor", "street", "outdoor", "cafe", "neutral"]);
export type SceneBackgroundCategory = z.infer<typeof sceneBackgroundCategorySchema>;

export interface ScenePlace {
  location: string;
  subLocation: string;
  category?: SceneBackgroundCategory;
}

export const sceneBackgroundSchema = z.object({
  location: z.string().trim().min(1).max(200),
  subLocation: z.string().trim().max(160),
  category: sceneBackgroundCategorySchema,
  fallbackCategory: sceneBackgroundCategorySchema.optional(),
  assetId: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
});

export type SceneBackground = z.infer<typeof sceneBackgroundSchema>;

interface LocationBook {
  enabled: boolean;
  entries: readonly {
    id?: string;
    title: string;
    enabled: boolean;
    visibility: string;
    place?: {
      aliases?: readonly string[] | undefined;
      category?: SceneBackgroundCategory | undefined;
      image?: { imageId: string } | undefined;
    } | undefined;
  }[];
}

function normalizePlace(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " ");
}

/** 只用明确名称与别名匹配。普通触发词不参与舞台定位。 */
export function resolveSceneBackground(books: readonly LocationBook[], place: ScenePlace): SceneBackground {
  return matchSceneBackground(books, place).background;
}

/** 房间先查指定共享书，只有未提及该地点时才回退本席。多条同名地点不能任取一张图。 */
export function matchSceneBackground(books: readonly LocationBook[], place: ScenePlace) {
  const fallback = "fallbackCategory" in place
    ? sceneBackgroundCategorySchema.safeParse(place.fallbackCategory).data : place.category;
  const location = normalizePlace(place.location);
  const subLocation = normalizePlace(place.subLocation);
  const matches = books.filter(book => book.enabled).flatMap(book =>
    book.entries.flatMap(entry => entry.enabled && entry.visibility === "known" && entry.place
      ? [{ ...entry.place, entryId: entry.id, names: [entry.title, ...(entry.place.aliases ?? [])].map(normalizePlace) }]
      : []));
  const find = (name: string) => name ? matches.filter(entry => entry.names.includes(name)) : [];
  const main = find(location);
  const specific = subLocation && subLocation !== location ? find(subLocation) : [];
  const qualified = subLocation && subLocation !== location
    ? matches.filter(entry => entry.names.includes(location + "·" + subLocation) ||
        entry.names.includes(location + "/" + subLocation))
    : [];
  // 有明确细部时优先用完整地点名，细部本身可用于区分同名场景。
  const narrowed = specific.filter(entry => main.includes(entry));
  const candidates = qualified.length > 0 ? qualified
    : narrowed.length === 1 ? narrowed : main;
  const entry = candidates.length === 1 ? candidates[0] : undefined;
  const background: SceneBackground = {
    location: place.location,
    subLocation: place.subLocation,
    category: entry?.category ?? fallback ?? "neutral",
    ...(fallback === undefined ? {} : { fallbackCategory: fallback }),
    ...(entry?.image === undefined ? {} : { assetId: entry.image.imageId }),
  };
  return { background, matched: candidates.length > 0, entryId: entry?.entryId };
}
