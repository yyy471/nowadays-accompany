import { createHash } from "node:crypto";
import { AppError, ImageWorkflowInvalidError } from "../domain/errors.js";
import { DEFAULT_SCENE_IMAGE_NEGATIVE_PROMPT, workflowKinds, type SceneImageSettingsInput, type WorkflowCheck, type WorkflowKind } from "../domain/scene-image-settings.js";
import { applyWorkflowParams, backgroundBranch, defaultComfyWorkflow, referenceWorkflow, validateComfyWorkflow,
  type ComfyWorkflow } from "./comfyui-workflow.js";
import { bindWorkflow } from "./workflow-library.js";

export function primaryWorkflow(settings: Pick<SceneImageSettingsInput, "modelType">): WorkflowKind {
  return settings.modelType === "img2img" ? "reference" : "person";
}

interface SelectedWorkflow {
  source: NonNullable<WorkflowCheck["source"]>;
  workflow: ComfyWorkflow;
  outputNodeId: string | null;
  image?: { inputs: Record<string, unknown>; key: string } | undefined;
}

/** 只生成将实际提交的分支副本。预检用固定种子，不上传参考图、不消耗随机数。 */
export function selectWorkflow(settings: SceneImageSettingsInput, kind: WorkflowKind, prompt = "", seed = settings.seed ?? 0): SelectedWorkflow | null {
  // 只移除内置负向词中与自选画法冲突的部分，手写词与工作流的保留策略不动。
  if (settings.artStyle && (settings.artStyle.preset !== "portrait" || settings.artStyle.detail?.trim()) &&
      settings.negativePrompt === DEFAULT_SCENE_IMAGE_NEGATIVE_PROMPT) {
    settings = { ...settings, negativePrompt: settings.negativePrompt.split(", ")
      .filter(word => !["photorealism", "3d render", "chibi proportions", "simple flat background"].includes(word)).join(", ") };
  }
  if (settings.workflows) {
    const slot = settings.workflows[kind];
    return slot ? { source: "bound", ...bindWorkflow(slot, kind, settings, prompt, seed) } : null;
  }
  if (kind !== "background" && kind !== primaryWorkflow(settings)) return null;
  const graph = settings.workflow && validateComfyWorkflow(settings.workflow, settings.outputNodeId);
  let selected = graph, output = settings.outputNodeId;
  if (settings.modelType === "img2img") {
    if (kind === "reference") {
      if (!graph) return null;
      const ref = referenceWorkflow(graph, output);
      selected = ref.workflow;
      output = ref.output;
    } else {
      const bg = graph && backgroundBranch(graph, output);
      if (!bg && !/moss/i.test(settings.modelPath)) return null;
      selected = bg?.workflow ?? null;
      output = bg?.output ?? null;
    }
  }
  const source = selected ?? defaultComfyWorkflow();
  if (!selected && output !== null) validateComfyWorkflow(source, output);
  const patched = applyWorkflowParams(source, { ...settings, prompt, seed }, output);
  const result: SelectedWorkflow = { ...patched, source: selected ? "legacy" : "builtin" };
  if (kind === "reference") {
    const [imageId, image] = Object.entries(patched.workflow).find(
      ([, node]) => node.class_type === "LoadImage" && typeof node.inputs.image === "string")!;
    result.image = { inputs: image.inputs, key: "image" };
    for (const node of Object.values(patched.workflow)) {
      if (node.class_type === "ImageScale" && Array.isArray(node.inputs.image) && node.inputs.image[0] === imageId) {
        node.inputs.width = settings.width;
        node.inputs.height = settings.height;
      }
    }
  }
  return result;
}

export function validateSceneWorkflows(settings: SceneImageSettingsInput) {
  const primary = primaryWorkflow(settings);
  if (!selectWorkflow(settings, primary)) {
    if (!settings.workflows && primary === "reference") {
      throw new AppError(400, "SCENE_REFERENCE_WORKFLOW_REQUIRED", "图生图需要导入带 LoadImage 的 ComfyUI API 工作流");
    }
    throw new AppError(400, "SCENE_WORKFLOW_REQUIRED", "请先绑定所选生成方式的工作流");
  }
  for (const kind of workflowKinds) {
    if (kind !== primary && (settings.workflows?.[kind] || (kind === "background" && primary === "reference"))) {
      selectWorkflow(settings, kind);
    }
  }
}

export interface WorkflowCandidate {
  check: WorkflowCheck;
  required: boolean;
  workflow?: ComfyWorkflow;
}

/** 读回和在线探测共享同一摘要。图副本只在内部流转，不进入探测响应。 */
export function workflowCandidates(settings: SceneImageSettingsInput, requested?: WorkflowKind): WorkflowCandidate[] {
  return workflowKinds.map(kind => {
    const slot = settings.workflows?.[kind];
    const check: WorkflowCheck = { kind, name: slot?.name ?? null, digest: null, source: null,
      outputNodeId: slot?.output ?? null, status: "unbound", missingNodes: [], issues: [], unchecked: [] };
    const required = requested === undefined ? kind === primaryWorkflow(settings) : kind === requested;
    try {
      const selected = selectWorkflow(settings, kind);
      if (!selected) return { check, required };
      check.source = selected.source;
      check.outputNodeId = selected.outputNodeId;
      check.digest = createHash("sha256").update(JSON.stringify(selected.workflow)).digest("hex");
      check.status = "unchecked";
      return { check, required: required || requested === undefined, workflow: selected.workflow };
    } catch (error) {
      if (!(error instanceof ImageWorkflowInvalidError)) throw error;
      check.source = slot ? "bound" : settings.workflow ? "legacy" : "builtin";
      check.status = "invalid";
      check.issues.push(error.message);
      return { check, required: required || requested === undefined };
    }
  });
}
