import { ImportOperation } from "./role-import-progress.js";
import { OutfitBatches, type BatchRequest } from "./role-outfit-batch.js";
import { checkImportSpace, stageOutfits } from "./role-outfit-staging.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { AppError } from "../../domain/errors.js";
import type { RoleTransferHttpServiceDeps } from "./role-transfer-service.js";
import { ROLE_EXPORT_MODULES, type RoleExportModuleKey } from "./role-module-export-catalog.js";
import { createDefinition, isModuleSpecificEntry, previewMaterial, previewRoleModuleCard, readRoleModuleImportSource, type RoleModuleImportEntry, type RoleModuleImportMaterial } from "./role-module-import-source.js";
import type { NowadaysStageCardSet } from "../../domain/stage-card.js";
import type { Worldbook } from "../../domain/worldbook.js";
import { RoleModuleImportApply } from "./role-module-import-apply.js";
import { prepareImport, type CardImportPolicy, type RoleModuleImportOptions, type RoleModuleImportTarget } from "./import-handlers.js";
import { confirmedImport, hasImportCommit } from "./role-module-import-journal.js";

import { checkSelectedOutfits, outfitSummary, type CheckedOutfits } from "./role-outfit-files.js";

const PREVIEW_TTL_MS = 10 * 60_000;
const MAX_PREVIEWS = 128;
const EXPERIENCE_MODULES = new Set<RoleExportModuleKey>(["memory", "conversations", "diaries"]);

interface InspectInput {
  /** 仅供应用内已校验作品使用，HTTP 请求不能传递函数。 */
  publication?: () => Extract<import("./role-module-import-source.js").RoleModuleSource, { kind: "modules" }>;
  preserveProfile?: boolean;
  source: string;
  entry: RoleModuleImportEntry;
  roleId?: string | undefined;
  forStageAppend?: boolean | undefined;
}

interface PreviewInput extends InspectInput {
  target: RoleModuleImportTarget;
  selection: { module: RoleExportModuleKey; id: string }[];
  options?: RoleModuleImportOptions | undefined;
  draftBookIndex?: { id: string; name: string }[] | undefined;
}

interface PendingPreview {
  input: PreviewInput;
  outfits: CheckedOutfits;
  digest: string;
  revision: string;
  expires: number;
  result?: { roleId: string; created: boolean };
}

function stale(): AppError {
  return new AppError(409, "ROLE_MODULE_IMPORT_PREFLIGHT_STALE", "来源材料或目标角色已变化，请重新预检");
}

function invalidSelection(message: string) {
  return new AppError(400, "ROLE_MODULE_IMPORT_INVALID_SELECTION", message);
}

function pickMaterials(materials: RoleModuleImportMaterial[], selection: PreviewInput["selection"]) {
  const ids = new Set(selection.map(({ module, id }) => `${module}:${id}`));
  const selected = materials.filter(({ module, id }) => ids.has(`${module}:${id}`));
  if (selected.length !== selection.length) throw invalidSelection("选中的材料不存在或重复");
  const cards = selected.filter(item => item.module === "card");
  if (cards.length > 1) throw invalidSelection("每次只能选择一张角色卡");
  for (const item of selected) {
    if (item.sourceError) throw item.sourceError;
    if (cards[0] && item.parentCardId && item.parentCardId !== cards[0].id) {
      throw invalidSelection("请单独导入其他角色卡附带的世界书");
    }
  }
  // 以清单顺序提交，避免调用方打乱世界书的优先顺序或经历顺序。
  return selected;
}

function assertOptions(materials: RoleModuleImportMaterial[], target: RoleModuleImportTarget, options: RoleModuleImportOptions) {
  if (target.kind === "existing" && options.createDefinition !== undefined) throw invalidSelection("已有角色不能携带新角色设定草稿");
  for (const id of Object.keys(options.bookConflicts ?? {})) {
    if (!materials.some(item => item.module === "worldbooks" && item.id === id)) throw invalidSelection("重名选择对应的世界书未被选中");
  }
}

export class RoleModuleImporter {
  private readonly applier: RoleModuleImportApply;
  private readonly batches: OutfitBatches;
  private readonly pending = new Map<string, PendingPreview>();

  constructor(private readonly deps: RoleTransferHttpServiceDeps) {
    this.applier = new RoleModuleImportApply(deps);
    this.batches = new OutfitBatches(deps);
  }

  async updateBatch(input: BatchRequest) {
    const scope = { entry: "outfits" as const, roleId: input.roleId, source: input.source };
    this.validateEntry(scope);
    if (input.items) {
      const catalog = await this.read(scope);
      const keys = new Set(catalog.kind === "modules" && catalog.wardrobe ? catalog.wardrobe.entries.map(row => row.id) : []);
      if (!input.items.every(row => [row.id, ...row.choice.mergeIds].every(id => keys.has(id)))) {
        throw invalidSelection("服饰来源已变化，请重新读取目录");
      }
    }
    return this.batches.update(input);
  }

  /** 旧整卡 HTTP 入口的停机租约由路由持有。这里仅适配原参数，避免再次排队获取同一租约。 */
  async importCard(target: RoleModuleImportTarget, input: {
    stageCardSet: NowadaysStageCardSet; worldbooks: Worldbook[]; portraitFile: { data: Buffer } | null;
  }, policy: CardImportPolicy) {
    const { stageCardSet, worldbooks, portraitFile } = input;
    const materials: RoleModuleImportMaterial[] = [
      { module: "card", id: "card", label: stageCardSet.name, data: stageCardSet,
        files: portraitFile ? new Map([["portrait.png", portraitFile.data]]) : new Map() },
      ...worldbooks.map(book => ({
        module: "worldbooks" as const, id: book.id, label: book.name, data: book, files: new Map(),
      })),
    ];
    const options: RoleModuleImportOptions = target.kind === "new" ? {
      createDefinition: { displayName: (policy.displayName || stageCardSet.name).slice(0, 200), bio: policy.bio },
    } : {};
    const plan = await prepareImport(materials, target, options, policy);
    return this.applier.apply(plan, target, options, policy);
  }

  private validateEntry(input: InspectInput, target?: RoleModuleImportTarget) {
    if (isModuleSpecificEntry(input.entry) && input.entry !== "card") {
      if (!input.roleId || (target && (target.kind !== "existing" || target.roleId !== input.roleId))) {
        throw invalidSelection("请使用当前编辑的角色作为导入目标");
      }
      this.deps.roleAccess.requireReady(input.roleId);
    }
    if (input.entry === "create" && target?.kind === "existing") throw invalidSelection("创建角色入口只接受新角色草稿");
  }

  private async read(input: InspectInput, selection?: PreviewInput["selection"], wardrobe?: RoleModuleImportOptions["wardrobe"]) {
    const source = input.publication ? input.publication() : await readRoleModuleImportSource(
      this.deps.config, input.source, input.entry, this.deps.maxPackageBytes, selection,
      input.entry === "card" && input.forStageAppend, wardrobe,
    );
    if (source.kind === "legacy-transfer") {
      if (isModuleSpecificEntry(input.entry)) {
        throw invalidSelection("完整迁移包请从角色状态入口导入");
      }
      return source;
    }
    if (isModuleSpecificEntry(input.entry)) {
      source.materials = source.materials.filter(item => item.module === input.entry);
    }
    if (!source.materials.length) {
      const message = source.loose && (input.entry === "card" || input.entry === "create" || input.entry === "status")
        ? "目录中没有识别到可导入的材料。自由文本角色卡请单独选择 Markdown 或 TXT 文件。"
        : "来源中没有此入口可导入的材料";
      throw new AppError(400, "ROLE_MODULE_IMPORT_NO_MATERIALS", message);
    }
    return source;
  }

  async inspect(input: InspectInput) {
    this.validateEntry(input);
    const source = await this.read(input);
    if (source.kind === "legacy-transfer") return source;
    const multipleCards = source.materials.filter(item => item.module === "card").length > 1;
    const hasLooseCard = source.loose && source.materials.some(item => item.module === "card");
    const modules = ROLE_EXPORT_MODULES.flatMap(({ key, label, defaultSelected }) => {
      const items = source.materials.filter(item => item.module === key)
        .map(({ id, label: itemLabel, cardPreview, parentCardId, sourceError, needsConfirmation, localOutfit }) => ({
          id, label: EXPERIENCE_MODULES.has(key) ? label : itemLabel,
          defaultSelected: defaultSelected && !sourceError && !needsConfirmation &&
            !(multipleCards && (key === "card" || parentCardId)) &&
            !(hasLooseCard && (key === "presets" || (key === "worldbooks" && !parentCardId))),
          ...(key === "card" && (cardPreview || source.createDefinition) && {
            createDefinition: cardPreview ? createDefinition(cardPreview.stageCardSet) : source.createDefinition,
          }),
          ...(parentCardId && { parentCardId }),
          ...(localOutfit && outfitSummary(localOutfit)),
          ...(sourceError && { issue: sourceError.message }),
        }));
      if (!items.length) return [];
      const defaultItemId = source.defaults[key];
      return [{ key, label, defaultSelected: items.some(item => item.defaultSelected), items, ...(defaultItemId && { defaultItemId }) }];
    });
    return {
      kind: "modules" as const, modules,
      ...(source.wardrobe && input.roleId && { wardrobe: source.wardrobe, batch: this.batches.resume(input.roleId, input.source) }),
      // 单卡在识别时已完成解析，直接供导入页浏览。多卡目录只在选中后读取对应的阶段。
      ...(source.createDefinition && !multipleCards && (input.entry === "create" || input.entry === "status") &&
        { createDefinition: source.createDefinition, stageCardSet: source.stageCardSet }),
    };
  }

  async itemPreview(input: InspectInput & {
    module: Exclude<RoleExportModuleKey, "card">; id: string; homeKey?: string | undefined;
    mergeIds?: string[] | undefined; picture?: number | "reference" | undefined;
  }) {
    this.validateEntry(input);
    if (isModuleSpecificEntry(input.entry) && input.entry !== input.module) throw invalidSelection("请预览当前入口支持的材料");
    const source = await this.read(input, [{ module: input.module, id: input.id }],
      input.entry === "outfits" && (input.homeKey || input.mergeIds) ? { homeKey: input.homeKey, mergeIds: input.mergeIds ?? [] } : undefined);
    const item = source.kind === "modules" && source.materials.find(row => row.module === input.module && row.id === input.id);
    if (!item) throw invalidSelection("选中的材料不存在");
    return previewMaterial(item, input.picture);
  }

  cardPreview(source: string, id: string, forStageAppend?: boolean) {
    return previewRoleModuleCard(this.deps.config, source, id, this.deps.maxPackageBytes, forStageAppend);
  }

  async preflight(input: PreviewInput, task = new ImportOperation()) {
    task.check();
    if (input.entry === "card") throw invalidSelection("请从角色卡窗口预览材料");
    if (input.draftBookIndex !== undefined && input.entry !== "worldbooks") {
      throw invalidSelection("仅世界书入口可预检编辑中的世界书草稿");
    }
    this.validateEntry(input, input.target);
    if (input.target.kind === "existing" && input.selection.some(item => EXPERIENCE_MODULES.has(item.module))) {
      throw invalidSelection("已有角色的经历请通过完整迁移的时间线预检导入");
    }
    const wardrobe = input.options?.wardrobe;
    if (input.options?.batchId && !wardrobe) throw invalidSelection("仅衣柜逐套导入可续传批次");
    if (wardrobe && (input.entry !== "outfits" || input.selection.length !== 1 || input.selection[0]?.module !== "outfits")) {
      throw invalidSelection("归并仅适用于当前衣柜的一套服饰");
    }
    const source = await this.read(input, input.selection, wardrobe);
    if (source.kind === "legacy-transfer") throw invalidSelection("请通过完整迁移预检导入该角色包");
    const materials = pickMaterials(source.materials, input.selection);
    if (!materials.length) throw invalidSelection("请至少选择一项材料");
    const options = input.options ?? {};
    assertOptions(materials, input.target, options);
    if (wardrobe && !materials[0]?.localOutfit?.legacy) throw invalidSelection("只有旧素材目录支持归并");
    if (wardrobe && input.roleId && options.batchId) {
      this.batches.bind(input.roleId, input.source, options.batchId, materials[0]!.id, wardrobe);
    }
    const outfits = await checkSelectedOutfits(materials, task);
    let totalBytes = 0;
    for (const { value } of outfits.values()) {
      for (const image of [value.home, ...value.sprites, value.reference]) totalBytes += image?.local?.size ?? 0;
    }
    checkImportSpace(this.deps.config.dataRoot, totalBytes);
    const { revision, bookConflicts, bookActions, ...preview } = await this.applier.preview(
      materials, input.target, options, input.draftBookIndex,
    );
    const { draftBookEdits, draftBookDisabledRules, ...targetPreview } = preview;
    const protectedRoleId = input.target.kind === "existing" && materials.some(item => item.module === "card")
      ? input.target.roleId : undefined;
    const unresolved = bookConflicts.length > 0;
    task.check();
    let previewId: string | null = null;
    if (!unresolved && !targetPreview.requiresDefinition && input.draftBookIndex === undefined) {
      const now = Date.now();
      for (const [id, saved] of this.pending) {
        if (saved.expires <= now || this.pending.size >= MAX_PREVIEWS) this.pending.delete(id);
      }
      previewId = randomUUID();
      const { publication, ...request } = input;
      this.pending.set(previewId, {
        input: { ...structuredClone(request), source: path.resolve(input.source), ...(publication && { publication }) },
        digest: source.digest, outfits,
        revision, expires: now + PREVIEW_TTL_MS,
      });
    }
    return {
      ...targetPreview, bookConflicts, bookActions, previewId, target: input.target, ...(totalBytes > 0 && { totalBytes }),
      ...(input.entry === "worldbooks" && !unresolved && { draftBookEdits, draftBookDisabledRules }),
      ...(source.stageCardSet && materials.some(item => item.module === "card") && { stageCardSet: source.stageCardSet }),
      ...(protectedRoleId && { requiresStopped: true, targetActivityState: this.deps.activity.view(protectedRoleId).state }),
    };
  }

  /** 由角色迁移服务的实例队列串行调用，成功后同一预检只能返回原来的结果。 */
  async confirm(previewId: string, dispatch?: () => void, task = new ImportOperation()) {
    task.check();
    const fromPublication = dispatch !== undefined;
    const saved = this.pending.get(previewId);
    if (!saved && !fromPublication) {
      const committed = confirmedImport(this.deps, previewId);
      if (committed) return committed;
    }
    if (!saved || saved.expires <= Date.now()) throw stale();
    if (Boolean(saved.input.publication) !== fromPublication) throw stale();
    if (saved.result) {
      if (!hasImportCommit(this.deps, { roleId: saved.result.roleId, kind: fromPublication ? "publication" : "modules", id: previewId }))
        throw stale();
      return saved.result;
    }
    this.validateEntry(saved.input, saved.input.target);
    const source = await this.read(saved.input, saved.input.selection, saved.input.options?.wardrobe).catch(() => { throw stale(); });
    if (source.kind !== "modules" || source.digest !== saved.digest) throw stale();
    const materials = pickMaterials(source.materials, saved.input.selection);
    await checkSelectedOutfits(materials, task, saved.outfits).catch(() => { throw stale(); });
    const { target, options } = saved.input;
    const plan = await prepareImport(materials, target, options ?? {});
    const apply = () => {
      task.update({ phase: "committing", done: 0, total: 0 });
      dispatch?.();
      if (saved.expires <= Date.now() || saved.input.publication && saved.input.publication().digest !== saved.digest)
        throw stale();
      if (target.kind === "existing" && options?.batchId && options.wardrobe) {
        this.batches.bind(target.roleId, saved.input.source, options.batchId, materials[0]!.id, options.wardrobe, previewId);
      }
      const { roleId, created } = this.applier.apply(plan, target, options ?? {}, {
        kind: fromPublication ? "publication" : "modules", previewId, expires: saved.expires,
        revision: saved.revision, preserveProfile: fromPublication && saved.input.preserveProfile,
      });
      return { roleId, created };
    };
    // 更新已有角色定义沿用 DL-148 的停机写入租约，单独追加书或预设仍可热生效。
    const protectedId = target.kind === "existing" && materials.some(item => item.module === "card") ? target.roleId : undefined;
    dispatch?.();
    const cleanup = await stageOutfits(this.deps.config.dataRoot, plan.outfits, task);
    try {
      const pause = protectedId && fromPublication ? await this.deps.activity.pauseForWrite(protectedId) : undefined;
      try {
        saved.result = protectedId ? await this.deps.activity.guardRole(protectedId, apply) : await apply();
        return saved.result;
      } finally { pause?.finish(); }
    } finally { cleanup(); }
  }
}
