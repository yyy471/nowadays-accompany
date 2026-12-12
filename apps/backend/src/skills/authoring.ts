import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { parseMarkdownUnits } from "../application/role/role-card-importer.js";
import { roleModuleManifestSchema, roleModuleMaterialKey } from "../application/transfer/role-module-import-format.js";
import { parseNowadaysStageCardSet, stageCardGreetingSchema, type NowadaysStageCardSet } from "../domain/stage-card.js";
import { parsePortableWorldbook } from "../domain/portable-worldbook.js";
import { matchWorldbooks, worldbookEntryCost, worldbooksSchema, WORLDBOOK_TURN_ENTRY_LIMIT,
  WORLDBOOK_TURN_CHAR_LIMIT, type Worldbook } from "../domain/worldbook.js";
import { resolveSceneBackground, sceneBackgroundCategorySchema } from "../domain/scene-background.js";
import { checkHeader, checkRelationship, issue, types } from "./author-checks.js";

export const projectSchema = z.strictObject({
  id: roleModuleMaterialKey, revision: z.number().int().positive(),
  card: z.strictObject({
    name: z.string().trim().min(1).max(200), type: z.enum(types), defaultStageId: z.string(),
    stages: z.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/)).min(1).max(20),
    phases: z.record(z.string(), z.enum(["early", "breakthrough", "settled"])).optional(),
    group: z.boolean().optional(), bio: z.string().optional(), englishName: z.string().optional(),
    defaultPov: z.enum(["auto", "first_person", "third_person"]).optional(),
    greetings: z.array(stageCardGreetingSchema.strict()).optional(),
  }).optional(),
  worldbooks: z.array(roleModuleMaterialKey).max(16).default([]),
  checks: z.array(z.union([
    z.strictObject({ message: z.string().min(1).max(2000), titles: z.array(z.string().min(1).max(80)).max(100) }),
    z.strictObject({ location: z.string().min(1).max(200), subLocation: z.string().max(160).optional(),
      category: sceneBackgroundCategorySchema }),
  ])).max(100).optional(),
}).superRefine(({ card, worldbooks }, ctx) => {
  const flag = (message: string) => ctx.addIssue({ code: "custom", message });
  if (!card && !worldbooks.length) flag("至少选择角色卡或一本世界书");
  if (new Set(worldbooks).size !== worldbooks.length) flag("书键不能重复");
  if (!card) return;
  if (!card.stages.includes(card.defaultStageId)) flag("默认阶段须在计划中");
  if (new Set(card.stages.map(id => id.toLowerCase())).size !== card.stages.length)
    flag("阶段文件名不能重复，大小写折叠后也须唯一");
  if (card.stages.some(id => /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(id))) flag("阶段名不能使用设备保留字");
  if (card.type === "关系发展") {
    if (card.stages.length < 4 || card.stages.length > 5 || card.phases?.[card.stages[0]!] !== "early")
      flag("关系发展型按原稿规划 4～5 张卡，首张为早期");
    if (card.stages.some(id => !card.phases?.[id]) || Object.keys(card.phases ?? {}).some(id => !card.stages.includes(id)))
      flag("请按计划中的每个阶段标记示例权重");
  }
});
export type Project = z.infer<typeof projectSchema>;
export const originalPath = "references/character/relationship/create-character.md";
export const originalDigest = "46f0054874c4df718187cd5cac1235d5474d6e97a2d76a7aae711f2670225496";

export function projectPaths(project: Project) {
  return [
    ...(project.card?.stages.map(id => "stages/" + id + ".md") ?? []),
    ...project.worldbooks.map(id => "nowadays-files/worldbooks/" + id + ".json"),
  ];
}

function stageUnit(file: string, text: string, spec: NonNullable<Project["card"]>, original: string) {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const fm = checkHeader(file, normalized);
  if (file !== "stages/" + fm.stageId + ".md" || spec.stages[fm.order - 1] !== fm.stageId)
    issue("MATERIAL_STAGE_ORDER", file, "阶段标识、文件名、顺序与计划不一致");
  if (fm.transitions.some(t => !spec.stages.includes(t.toStageId)))
    issue("MATERIAL_TARGET_MISSING", file, "流转目标不在计划中");
  const unit = { fileName: file, text: normalized };
  const title = fm.body.match(/^#\s+(.+)$/m)?.[1]?.trim().split(/\s*[—–-]{2,}\s*/u).slice(1).join(" —— ");
  if (title !== fm.title) issue("MATERIAL_TITLE", file, "正文一级标题中的阶段名必须与文件头 title 一致");
  const preview = parseMarkdownUnits([unit], true);
  const stage = preview.stageCardSet.stages[0]!;
  if (preview.stageCardSet.name !== spec.name || preview.stageCardSet.stages.length !== 1 ||
      !stage.profile.trim() || stage.profile === stage.title || !/^##\s+/m.test(fm.body))
    issue("MATERIAL_PROFILE", file, "角色名应与计划一致，阶段须有独立完整的角色设定");
  const markers = normalized.match(/^\s*<START>\s*$/gmi)?.length ?? 0;
  if (markers !== stage.examples.length || stage.examples.some(ex => ex.turns && !ex.turns.some(t => t.speaker === "assistant")))
    issue("MATERIAL_EXAMPLES", file, "示例数与 <START> 数量不一致，或缺少角色回复");
  if (spec.type === "关系发展") {
    const phase = spec.phases?.[stage.stageId];
    if (!phase) issue("MATERIAL_PHASE", file, "请按计划标记本阶段的示例权重");
    checkRelationship(stage, fm.body, phase, original, spec.group ?? false, normalized.slice(0, -fm.body.length).split("\n").length - 1);
  }
  return unit;
}

export function checkUnit(project: Project, file: string, text: string, original: string) {
  if (!projectPaths(project).includes(file)) issue("MATERIAL_UNKNOWN_UNIT", file, "文件不在计划中");
  if (file.endsWith(".md")) return stageUnit(file, text, project.card!, original);
  if (Buffer.byteLength(text) > 10 * 1024 * 1024) issue("MATERIAL_BOOK_SIZE", file, "单本文件上限为 10 MiB");
  return parsePortableWorldbook(JSON.parse(text), file.split("/").at(-1)!.slice(0, -5), file);
}

function checkBooks(books: Worldbook[], warnings: string[], checks: Project["checks"]) {
  worldbooksSchema.parse(books);
  const keys = new Map<string, string[]>();
  const places = new Map<string, string[]>();
  for (const book of books) for (const entry of book.entries) {
    if (!book.enabled || !entry.enabled || entry.visibility !== "known") continue;
    const add = (map: Map<string, string[]>, key: string) => {
      const k = key.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " ");
      map.set(k, [...(map.get(k) ?? []), book.name + "/" + entry.title]);
    };
    for (const key of entry.keywords) add(keys, key);
    if (entry.place) for (const name of new Set([entry.title, ...entry.place.aliases ?? []])) add(places, name);
  }
  for (const [name, names] of places) if (names.length > 1) warnings.push("地点重名 " + name + " → " + names.join("、"));
  for (const [key, names] of keys) if (names.length > 1) warnings.push("关键词重合 " + key + " → " + names.join("、"));
  if (!checks?.length) return;
  const locations = books.map(book => ({ enabled: book.enabled, entries: book.entries.map(({ title, enabled, visibility, place }) => ({
    title, enabled, visibility, ...(place && { place: { aliases: place.aliases, category: place.category } }),
  })) }));
  for (const [i, check] of checks.entries()) {
    const fail = (message: string) => issue("MATERIAL_BOOK_CHECK", "project.json", "世界书检查 " + (i + 1) + " " + message);
    if ("location" in check) {
      const bg = resolveSceneBackground(locations, { location: check.location, subLocation: check.subLocation ?? "" });
      if (bg.category !== check.category) fail("场景类别为 " + bg.category + "，预期 " + check.category);
      continue;
    }
    const hits = matchWorldbooks({ revision: 1, books }, [{ text: check.message }]);
    const titles = hits.map(hit => hit.title).sort();
    if (!isDeepStrictEqual(titles, [...check.titles].sort())) fail("实际命中 " + JSON.stringify(titles));
    const cost = hits.reduce((sum, hit) => sum + worldbookEntryCost(hit), 0);
    if (hits.length > WORLDBOOK_TURN_ENTRY_LIMIT || cost > WORLDBOOK_TURN_CHAR_LIMIT)
      warnings.push("世界书检查 " + (i + 1) + " 命中内容超出单轮预算，请缩小关键词范围");
  }
}

export function assemble(project: Project, sources: Map<string, string>, original: string) {
  const files = new Map<string, string>();
  const warnings: string[] = [];
  const units: Array<{ fileName: string; text: string }> = [];
  const books: Worldbook[] = [];
  for (const file of projectPaths(project)) {
    const source = sources.get(file);
    if (!source) issue("MATERIAL_INCOMPLETE", file, "缺少计划中的文件");
    const parsed = checkUnit(project, file, source, original);
    if ("book" in parsed) books.push(parsed.book);
    else units.push(parsed);
    files.set(file, source);
  }
  checkBooks(books, warnings, project.checks);
  let card: NowadaysStageCardSet | undefined;
  if (project.card) {
    const { type: _type, phases: _phases, group: _group, stages: _stages, ...meta } = project.card;
    const preview = parseMarkdownUnits(units, false);
    if (meta.greetings && preview.stageCardSet.greetings.length)
      issue("MATERIAL_GREETING_CONFLICT", "project.json", "开场白请只在计划或阶段中维护一份");
    const raw = { ...preview.stageCardSet, ...meta };
    card = parseNowadaysStageCardSet(raw);
    if (!isDeepStrictEqual(raw, card)) issue("MATERIAL_CARD_LOSS", "project.json", "整卡回读时字段发生变化");
    const byId = new Map(card.stages.map(stage => [stage.stageId, stage]));
    const reachable = new Set([card.defaultStageId]);
    for (const id of reachable) for (const edge of byId.get(id)!.transitions) reachable.add(edge.toStageId);
    for (const id of byId.keys()) if (!reachable.has(id)) warnings.push("从默认阶段无法流转到 " + id + "，请核实是否留作手动切换");
    warnings.push(...preview.warnings);
    files.set("nowadays-files/card/card.json", JSON.stringify(card, null, 2) + "\n");
  }
  const manifest = roleModuleManifestSchema.parse({ spec: "nowadays.files/v2", id: project.id, revision: project.revision,
    modules: { ...(card && { card: "card/card.json" }), ...(books.length && { worldbooks: project.worldbooks }) } });
  files.set("nowadays-files/manifest.json", JSON.stringify(manifest, null, 2) + "\n");
  files.set("project.json", JSON.stringify(project, null, 2) + "\n");
  return { files, warnings, manifest, card };
}
