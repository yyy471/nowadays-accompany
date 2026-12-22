import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import type {
  SceneImageSettingsInput,
  SceneImageSettingsRecord,
} from "../../domain/scene-image-settings.js";

interface SettingsRow {
  auto_generate_enabled: number;
  auto_cooldown_minutes: number;
  role_id: string;
  service_id: string;
  model_type: string;
  model_path: string;
  base_prompt: string;
  art_style_json: string | null;
  use_visual_director: number;
  negative_prompt: string;
  outfit_prompts_json: string;
  width: number;
  height: number;
  steps: number;
  cfg: number;
  sampler: string;
  scheduler: string;
  seed: number | null;
  workflow_json: string | null;
  output_node_id: string | null;
  updated_at: string;
}

/** 每个角色只有一份生图配置，保存即整份覆盖（与语音配置一致）。 */
export class SceneImageSettingsStore {
  constructor(
    private readonly db: Database.Database,
    private readonly roleId: string,
  ) {}

  get(): SceneImageSettingsRecord | null {
    const row = this.db
      .prepare(
        `SELECT role_id, service_id, model_type, model_path, base_prompt, art_style_json, use_visual_director,
                negative_prompt, outfit_prompts_json, width, height, steps, cfg,
                sampler, scheduler, seed, workflow_json, output_node_id, updated_at,
                auto_generate_enabled, auto_cooldown_minutes
           FROM role_scene_image_settings WHERE role_id = ?`,
      )
      .get(this.roleId) as SettingsRow | undefined;
    return row === undefined ? null : mapRow(row);
  }

  listOutfitPrompts(): Record<string, string> {
    const current = this.get();
    if (current !== null) return current.outfitPrompts;
    const rows = this.db.prepare(
      "SELECT outfit_id, pending_image_prompt FROM outfits WHERE role_id = ? AND deleted_at IS NULL AND pending_image_prompt IS NOT NULL",
    ).all(this.roleId) as { outfit_id: string; pending_image_prompt: string }[];
    return Object.fromEntries(rows.map(row => [row.outfit_id, row.pending_image_prompt]));
  }

  setOutfitPrompt(outfitId: string, prompt: string, now: string): void {
    const current = this.get();
    if (current === null) {
      this.db.prepare("UPDATE outfits SET pending_image_prompt = ? WHERE role_id = ? AND outfit_id = ?")
        .run(prompt, this.roleId, outfitId);
      return;
    }
    this.writeOutfitPrompts({ ...current.outfitPrompts, [outfitId]: prompt }, now);
  }

  /** 删除服饰后清掉它的提示词，避免生图配置保留孤儿键。 */
  removeOutfitPrompt(outfitId: string, now: string): void {
    this.db.prepare("UPDATE outfits SET pending_image_prompt = NULL WHERE role_id = ? AND outfit_id = ?")
      .run(this.roleId, outfitId);
    const current = this.get();
    if (current === null || !(outfitId in current.outfitPrompts)) {
      return;
    }
    const next = { ...current.outfitPrompts };
    delete next[outfitId];
    this.writeOutfitPrompts(next, now);
  }

  private writeOutfitPrompts(prompts: Record<string, string>, now: string): void {
    this.db
      .prepare(
        "UPDATE role_scene_image_settings SET outfit_prompts_json = ?, updated_at = ? WHERE role_id = ?",
      )
      .run(JSON.stringify(prompts), now, this.roleId);
  }

  save(input: SceneImageSettingsInput, now: string, baseOutfitPrompts?: Record<string, string>): SceneImageSettingsRecord {
    return this.db.transaction(() => {
      const current = this.get();
      const prompts = baseOutfitPrompts !== undefined
        ? this.mergeOutfitPrompts(current?.outfitPrompts ?? this.listOutfitPrompts(), baseOutfitPrompts, input.outfitPrompts)
        : current === null
          ? Object.fromEntries(Object.entries({ ...this.listOutfitPrompts(), ...input.outfitPrompts }).filter(([, text]) => text.trim()))
          : input.outfitPrompts;
      this.writeSettings({
        ...input,
        ...(input.artStyle === undefined && current?.artStyle && { artStyle: current.artStyle }),
        useVisualDirector: input.useVisualDirector ?? current?.useVisualDirector ?? false,
      }, prompts, now);
      if (current === null) {
        this.db.prepare("UPDATE outfits SET pending_image_prompt = NULL WHERE role_id = ? AND pending_image_prompt IS NOT NULL")
          .run(this.roleId);
      }
      return this.get()!;
    }).immediate();
  }

  /** 只应用草稿相对打开时的改动，保留其他入口刚导入的提示词。 */
  private mergeOutfitPrompts(
    current: Record<string, string>,
    base: Record<string, string>,
    draft: Record<string, string>,
  ): Record<string, string> {
    const merged = new Map(Object.entries(current));
    const original = new Map(Object.entries(base));
    const edited = new Map(Object.entries(draft));
    for (const outfitId of new Set([...original.keys(), ...edited.keys()])) {
      const before = original.get(outfitId)?.trim() || null;
      const next = edited.get(outfitId)?.trim() || null;
      if (next === before) continue;
      const latest = merged.get(outfitId)?.trim() || null;
      if (latest === next) continue;
      if (latest !== before) {
        throw new AppError(409, "OUTFIT_PROMPT_CHANGED", "服饰提示词已被更新，请核对当前内容。", {
          outfitId, currentPrompt: latest,
        });
      }
      if (next === null) {
        merged.delete(outfitId);
      } else {
        const exists = this.db.prepare("SELECT 1 FROM outfits WHERE role_id = ? AND outfit_id = ? AND deleted_at IS NULL")
          .get(this.roleId, outfitId);
        if (!exists) throw new AppError(404, "OUTFIT_NOT_FOUND", "服饰不存在", { outfitId });
        merged.set(outfitId, next);
      }
    }
    return Object.fromEntries(merged);
  }

  private writeSettings(input: SceneImageSettingsInput, prompts: Record<string, string>, now: string): void {
    this.db
      .prepare(
        `INSERT INTO role_scene_image_settings
           (role_id, service_id, model_type, model_path, base_prompt, art_style_json, use_visual_director, negative_prompt,
            outfit_prompts_json, width, height, steps, cfg, sampler, scheduler,
            seed, workflow_json, output_node_id, updated_at, auto_generate_enabled, auto_cooldown_minutes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(role_id) DO UPDATE SET
           auto_generate_enabled=excluded.auto_generate_enabled,
           auto_cooldown_minutes=excluded.auto_cooldown_minutes,
           service_id = excluded.service_id,
           model_type = excluded.model_type,
           model_path = excluded.model_path,
           base_prompt = excluded.base_prompt,
           art_style_json = excluded.art_style_json,
           use_visual_director = excluded.use_visual_director,
           negative_prompt = excluded.negative_prompt,
           outfit_prompts_json = excluded.outfit_prompts_json,
           width = excluded.width,
           height = excluded.height,
           steps = excluded.steps,
           cfg = excluded.cfg,
           sampler = excluded.sampler,
           scheduler = excluded.scheduler,
           seed = excluded.seed,
           workflow_json = excluded.workflow_json,
           output_node_id = excluded.output_node_id,
           updated_at = excluded.updated_at`,
      )
      .run(
        this.roleId,
        input.serviceId,
        input.modelType,
        input.modelPath,
        input.basePrompt,
        input.artStyle ? JSON.stringify(input.artStyle) : null,
        input.useVisualDirector ? 1 : 0,
        input.negativePrompt,
        JSON.stringify(prompts),
        input.width,
        input.height,
        input.steps,
        input.cfg,
        input.sampler,
        input.scheduler,
        input.seed,
        input.workflows ? JSON.stringify({ format: "nowadays-workflows-v1", workflows: input.workflows, legacy: input.workflow })
          : input.workflow === null ? null : JSON.stringify(input.workflow),
        input.outputNodeId,
        now,
        input.autoGenerateEnabled ? 1 : 0,
        input.autoCooldownMinutes ?? 30,
      );
  }
}

function mapRow(row: SettingsRow): SceneImageSettingsRecord {
  const workflow = row.workflow_json === null ? null : JSON.parse(row.workflow_json);
  const bundled = workflow?.format === "nowadays-workflows-v1";
  return {
    roleId: row.role_id,
    autoGenerateEnabled: row.auto_generate_enabled === 1,
    autoCooldownMinutes: row.auto_cooldown_minutes,
    serviceId: row.service_id,
    modelType: row.model_type as SceneImageSettingsRecord["modelType"],
    modelPath: row.model_path,
    basePrompt: row.base_prompt,
    ...(row.art_style_json && { artStyle: JSON.parse(row.art_style_json) }),
    ...(row.use_visual_director === 1 && { useVisualDirector: true }),
    negativePrompt: row.negative_prompt,
    outfitPrompts: JSON.parse(row.outfit_prompts_json) as Record<string, string>,
    width: row.width,
    height: row.height,
    steps: row.steps,
    cfg: row.cfg,
    sampler: row.sampler,
    scheduler: row.scheduler,
    seed: row.seed,
    workflow: bundled ? workflow.legacy : workflow,
    ...(bundled ? { workflows: workflow.workflows } : {}),
    outputNodeId: row.output_node_id,
    updatedAt: row.updated_at,
  };
}
