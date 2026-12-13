import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import { workflowFields, workflowKinds, type SceneImageSettingsView, type WorkflowCheck,
  type WorkflowSlot, type WorkflowKind } from "../../domain/scene-image-settings.js";
import type { ImageServiceService } from "../media/image-service.js";
import type { SceneImageSettingsService } from "../media/scene-image-settings.js";
import { outputBranch } from "../../scene/comfyui-workflow.js";
import { needsCredentialEntry } from "./admin-credentials.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const binding = z.strictObject({
  id: digest.optional(), hash: digest, output: z.string().min(1).max(100),
  mapping: z.partialRecord(z.enum(workflowFields), z.string().min(3).max(256)),
  negativeMode: z.enum(["keep", "append", "replace"]),
});
export const imageBindings = z.strictObject({
  person: binding.nullable().optional(), background: binding.nullable().optional(), reference: binding.nullable().optional(),
}).nullable();
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const idOf = (serviceId: string, name: string) => hash(JSON.stringify([serviceId, name]));
const safe = (value: string) => needsCredentialEntry("app_settings", value) || /[\\/\r\n]/.test(value) ? "已隐藏" : value.slice(0, 160);
const label = (value: string) => safe(value.split(/[\\/]/).at(-1) ?? "");
export const publicNames = (names: string[]) => names.slice(0, 100).map(label);
const mappingOf = (mapping: WorkflowSlot["mapping"]) =>
  Object.fromEntries(Object.entries(mapping).map(([key, address]) => [key, safe(address)]));

export function publicChecks(checks: WorkflowCheck[] = []) {
  return checks.map(({ kind, status, source, name, digest, outputNodeId, missingNodes, issues, unchecked }) => ({
    kind, status, source, name: name && label(name), digest, outputNodeId: outputNodeId && safe(outputNodeId),
    missingNodes: missingNodes.slice(0, 16).map(safe), issues: issues.slice(0, 8).map(safe), unchecked: unchecked.slice(0, 8).map(safe),
  }));
}

export function publicSceneImage(view: SceneImageSettingsView) {
  const { settings, configured, service } = view;
  const common = { configured, serviceId: settings?.serviceId ?? null, modelPath: settings ? label(settings.modelPath) : null,
    service: service && { serviceId: service.serviceId, name: label(service.name), enabled: service.enabled },
    autoGenerateEnabled: settings?.autoGenerateEnabled ?? null, workflowChecks: publicChecks(view.workflowChecks) };
  if (!settings) return { ...common, settings: null, mode: null };
  const { workflow, workflows, ...rest } = settings;
  const summaries = workflows && Object.fromEntries(Object.entries(workflows).map(([kind, slot]) => [kind, {
    name: label(slot.name), source: slot.source, hash: hash(JSON.stringify(slot.graph)), output: safe(slot.output),
    mapping: mappingOf(slot.mapping), negativeMode: slot.negativeMode,
  }]));
  const mode = workflows ? "bound" : workflow ? "legacy" : view.workflowChecks?.some(c => c.source === "builtin") ? "builtin" : null;
  return { ...common, mode, settings: { ...rest, modelPath: common.modelPath, workflows: summaries ?? null,
    outputNodeId: rest.outputNodeId && safe(rest.outputNodeId) } };
}

// 仅接受目录中的不透明编号。工作流名称可能包含子目录，原图及输入值只在本机传递。
async function inspect(images: ImageServiceService, serviceId: string, id: string, signal: AbortSignal) {
  const client = images.workflowClient(serviceId);
  const name = (await client.workflows(signal)).find(item => idOf(serviceId, item) === id);
  if (!name) throw new AppError(404, "IMAGE_WORKFLOW_NOT_FOUND", "请重新读取工作流目录");
  return { name, ...await client.inspect({ name }, signal) };
}

export async function imageCatalog(images: ImageServiceService, resourceId: string, config: unknown, signal: AbortSignal) {
  const { id, offset } = z.strictObject({ id: digest.optional(), offset: z.number().int().nonnegative().default(0) }).parse(config ?? {});
  if (!id) {
    const names = await images.workflowClient(resourceId).workflows(signal);
    const items = names.slice(offset, offset + 50).map(name => ({ id: idOf(resourceId, name), name: label(name) }));
    return { resourceId, items, total: names.length, nextOffset: offset + 50 < names.length ? offset + 50 : null };
  }
  const result = await inspect(images, resourceId, id, signal);
  return { resourceId, id, name: label(result.name), hash: result.hash,
    outputs: result.outputs.map(output => {
      const inputs: { address: string; type: string }[] = [];
      for (const [nodeId, node] of Object.entries(outputBranch(result.graph, output.id))) {
        for (const [field, value] of Object.entries(node.inputs)) {
          if (inputs.length >= 40 || !["string", "number"].includes(typeof value) ||
              needsCredentialEntry("app_settings", { [field]: value })) continue;
          inputs.push({ address: safe(nodeId + "." + field), type: typeof value });
        }
      }
      return { id: safe(output.id), type: safe(output.type), mapping: mappingOf(output.mapping), inputs,
        issueCount: output.issues.length, uncheckedCount: output.unchecked.length };
    }) };
}

export async function patchSceneImage(scene: SceneImageSettingsService, images: ImageServiceService,
  roleId: string, changes: Record<string, unknown>, signal: AbortSignal, checkDispatch?: () => void) {
  const initial = scene.get(roleId);
  const before = initial.settings;
  if (changes.workflows != null) {
    const edits = imageBindings.unwrap().parse(changes.workflows);
    const serviceId = z.string().min(1).parse(changes.serviceId ?? before?.serviceId);
    const revision = images.findRecord(serviceId)?.updatedAt;
    const slots: Partial<Record<WorkflowKind, WorkflowSlot>> = { ...before?.workflows };
    for (const kind of workflowKinds) {
      const patch = edits[kind];
      if (patch === undefined) continue;
      if (!patch) { delete slots[kind]; continue; }
      const { id, ...fields } = patch;
      const source = id ? { ...await inspect(images, serviceId, id, signal), source: "server" as const } : slots[kind];
      if (!source || hash(JSON.stringify(source.graph)) !== fields.hash)
        throw new AppError(409, "IMAGE_WORKFLOW_CHANGED", "工作流版本不符，请重新读取");
      slots[kind] = { ...fields, source: source.source, name: source.name, graph: source.graph };
    }
    // 目录读取期间用户可能重新绑定。不得把旧快照覆盖到新配置。
    signal.throwIfAborted();
    checkDispatch?.();
    if (images.findRecord(serviceId)?.updatedAt !== revision || JSON.stringify(scene.get(roleId).settings) !== JSON.stringify(before))
      throw new AppError(409, "IMAGE_SETTINGS_CHANGED", "角色生图设置已变更，请回读后重试");
    changes.workflows = Object.keys(slots).length ? slots : null;
  }
  const result = publicSceneImage(scene.patch(roleId, changes));
  return { ...result, modeChanged: publicSceneImage(initial).mode !== result.mode };
}
