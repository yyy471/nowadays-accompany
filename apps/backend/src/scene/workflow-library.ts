import { createHash } from "node:crypto";
import { ImageWorkflowInvalidError } from "../domain/errors.js";
import type { ComfyNodeInfo } from "../domain/image-service.js";
import type { SceneImageSettingsInput, WorkflowKind, WorkflowSlot } from "../domain/scene-image-settings.js";
import { isImageOutput, outputBranch, validateComfyWorkflow, type ComfyWorkflow } from "./comfyui-workflow.js";

type Row = Record<string, unknown>;
function row(x: unknown): Row { return x && typeof x === "object" && !Array.isArray(x) ? x as Row : {}; }
function invalid(message: string): never { throw new ImageWorkflowInvalidError(message); }
function unsupported(message: string): never {
  return invalid(message + "。请在 ComfyUI 中选择「文件 → 导出（API）」后导入 JSON");
}

/** 仅转换有完整声明、连线和控件顺序的编辑器节点。特殊前端扩展由原编辑器导出。 */
function editorGraph(data: Row, info: Record<string, ComfyNodeInfo>): ComfyWorkflow {
  if (!Array.isArray(data.links) || !Array.isArray(data.nodes)) return unsupported("编辑器连线不完整");
  if (data.nodes.length > 4096 || data.links.length > 16384) return invalid("工作流过大，请精简后导入");
  const editorNodes = new Map(data.nodes.map(n => [String(row(n).id), row(n)]));
  const graph: ComfyWorkflow = Object.create(null);
  const links = new Map<string, [string, number, string]>();
  for (const link of data.links) {
    const l = row(link);
    const [id, from, slot, to] = Array.isArray(link) ? link : [l.id, l.origin_id, l.origin_slot, l.target_id];
    if (id == null || !Number.isInteger(slot) || links.has(String(id))) return unsupported("无法确定连线");
    links.set(String(id), [String(from), slot, String(to)]);
  }
  for (const raw of data.nodes) {
    const node = row(raw), id = String(node.id), type = String(node.type);
    if (node.mode === 2 || ["Note", "MarkdownNote"].includes(type)) continue;
    if (node.mode || !Object.hasOwn(info, type) || !info[type]?.input || graph[id]) return unsupported("节点 " + id + " 含子图、旁路或未安装的节点");
    const decl = info[type]!.input!;
    const inputs: Row = Object.create(null);
    const fields = { ...decl.required, ...decl.optional };
    for (const input of Array.isArray(node.inputs) ? node.inputs : []) {
      if (input?.link == null) continue;
      const link = links.get(String(input.link));
      // 复制的采样器可能复用相同来源连线，仅接受能从源端声明确认类型的共享输入。
      const origin = link && editorNodes.get(link[0]);
      const output = origin && info[String(origin.type)]?.output;
      const shared = link && Array.isArray(output) && output[link[1]] === input.type && Array.isArray(fields[input.name]) &&
        (fields[input.name] as unknown[])[0] === input.type;
      if (!link || (link[2] !== id && !shared) || !Object.hasOwn(fields, input.name)) return unsupported("节点 " + id + " 的输入连线无法匹配");
      inputs[input.name] = [link[0], link[1]];
    }
    const values = Array.isArray(node.widgets_values) ? node.widgets_values : [];
    let index = 0;
    for (const [name, def] of Object.entries(fields)) {
      if (!Array.isArray(def)) return unsupported("节点 " + id + " 使用动态输入");
      const [kind, options] = def;
      if (options?.forceInput || !(Array.isArray(kind) || ["INT", "FLOAT", "STRING", "BOOLEAN", "COMBO"].includes(kind))) continue;
      if (index >= values.length) {
        if (Object.hasOwn(inputs, name) || Object.hasOwn(decl.optional ?? {}, name)) continue;
        return unsupported("节点 " + id + " 缺少控件 " + name);
      }
      const value = values[index++];
      inputs[name] ??= value;
      if ((options?.control_after_generate || ["seed", "noise_seed"].includes(name)) &&
          ["fixed", "increment", "decrement", "randomize"].includes(values[index])) index++;
    }
    if (type === "LoadImage" && values[index] === "image") index++;
    if (index !== values.length) return unsupported("节点 " + id + " 的控件数量与声明不符");
    graph[id] = { class_type: type, inputs };
  }
  return validateComfyWorkflow(graph);
}

export function workflowIssues(graph: ComfyWorkflow, info: Record<string, ComfyNodeInfo>) {
  const issues: string[] = [], unchecked: string[] = [];
  for (const [id, node] of Object.entries(graph)) {
    const desc = info[node.class_type];
    if (!desc) { issues.push(id + " 缺少节点 " + node.class_type); continue; }
    if (!desc.input?.required) { unchecked.push(id + " " + node.class_type); continue; }
    for (const key of Object.keys(desc.input.required)) {
      if (!Object.hasOwn(node.inputs, key)) issues.push(id + " 缺少 " + key);
    }
    const fields = { ...desc.input.required, ...desc.input.optional };
    for (const [key, value] of Object.entries(node.inputs)) {
      const def = fields[key], label = id + "." + key;
      if (!Array.isArray(def)) { unchecked.push(label); continue; }
      const [kind, options] = def;
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && Number.isInteger(value[1])) {
        const upstream = graph[value[0]];
        const outputs = upstream && info[upstream.class_type]?.output;
        if (!upstream || (Array.isArray(outputs) && (value[1] < 0 || value[1] >= outputs.length))) issues.push(label + " 连线无效");
        else if (Array.isArray(outputs) && typeof kind === "string") {
          const supplied = outputs[value[1]];
          // 仅对明确的标准类型判错，通配、联合类型及自定义节点交给服务端判断。
          const standard = /^(?:IMAGE|MASK|LATENT|MODEL|CLIP|VAE|CONDITIONING|STRING|BOOLEAN|INT|FLOAT)$/;
          if (typeof supplied === "string" && standard.test(kind) && standard.test(supplied) && kind !== supplied) {
            issues.push(label + " 需要 " + kind + "，上游返回 " + supplied);
          }
        }
        continue;
      }
      const choices = Array.isArray(kind) ? kind : options?.options;
      if (node.class_type === "LoadImage" && key === "image") { unchecked.push(label); continue; }
      if (Array.isArray(choices) && !choices.includes(value)) issues.push(label + " 当前服务没有该选项");
      else if ((kind === "INT" && !Number.isSafeInteger(value)) || (kind === "FLOAT" && typeof value !== "number") ||
        (kind === "BOOLEAN" && typeof value !== "boolean") || (kind === "STRING" && typeof value !== "string") ||
        (typeof value === "number" && (value < options?.min || value > options?.max))) issues.push(label + " 类型或范围不符");
      else if (!Array.isArray(choices) && (kind === "COMBO" || /_name$/.test(key))) unchecked.push(label);
    }
  }
  return { issues, unchecked };
}

function suggest(graph: ComfyWorkflow) {
  const mapping: WorkflowSlot["mapping"] = {};
  const entries = Object.entries(graph);
  for (const [key, field] of [["positive", "prompt"], ["negative", "negativePrompt"]] as const) {
    const targets = new Set<string>();
    for (const [, node] of entries) {
      const link = node.inputs[key];
      if (Array.isArray(link) && typeof graph[link[0]]?.inputs.text === "string") targets.add(link[0] + ".text");
    }
    if (targets.size === 1) mapping[field] = [...targets][0]!;
  }
  const loaders = entries.filter(([, n]) => n.class_type === "LoadImage" && typeof n.inputs.image === "string");
  if (loaders.length === 1) mapping.image = loaders[0]![0] + ".image";
  return mapping;
}

export function inspectWorkflow(value: unknown, info: Record<string, ComfyNodeInfo>) {
  const data = row(value);
  const graph = Array.isArray(data.nodes) ? editorGraph(data, info) :
    validateComfyWorkflow(row(data.prompt && !row(data.prompt).class_type ? data.prompt : data));
  if (Object.keys(graph).length > 4096 || JSON.stringify(graph).length > 6 * 1024 * 1024) invalid("工作流过大，请精简后导入");
  const outputs = Object.entries(graph).filter(([, n]) => isImageOutput(n) && info[n.class_type]?.output_node !== false)
    .map(([id, node], index) => {
      if (index >= 64) invalid("输出节点过多，请精简后导入");
      const branch = outputBranch(graph, id);
      return { id, type: node.class_type, mapping: suggest(branch), ...workflowIssues(branch, info) };
    });
  if (!outputs.length) return invalid("没有可选的图片输出节点，请加入 SaveImage");
  const hash = createHash("sha256").update(JSON.stringify(graph)).digest("hex");
  return { graph, hash, outputs };
}

/** 只在本次请求的分支副本写入显式绑定的标量，不改连线及其它模型参数。 */
export function bindWorkflow(slot: WorkflowSlot, kind: WorkflowKind, settings: SceneImageSettingsInput, prompt: string, seed: number) {
  const graph = validateComfyWorkflow(slot.graph, slot.output);
  if (Object.keys(graph).length > 4096) invalid("工作流节点数量超出限制");
  const workflow = structuredClone(outputBranch(graph, slot.output));
  if (!slot.mapping.prompt) invalid(slot.name + " 需要指定正向提示词输入");
  if (kind === "reference" && !slot.mapping.image) invalid(slot.name + " 需要指定参考图输入");
  if (kind !== "reference" && (slot.mapping.image || Object.values(workflow).some(n => n.class_type === "LoadImage"))) {
    invalid("人物或背景工作流不能依赖服饰图片，请改选参考图工作流");
  }
  const used = new Set<string>();
  let image: { inputs: Row; key: string } | undefined;
  const values = { ...settings, prompt, seed, image: "" };
  for (const [key, address] of Object.entries(slot.mapping)) {
    const dot = address.indexOf("."), node = workflow[address.slice(0, dot)], field = address.slice(dot + 1);
    const value = values[key as keyof WorkflowSlot["mapping"]];
    if (used.has(address) || !node?.inputs || !Object.hasOwn(node.inputs, field) || typeof node.inputs[field] !== typeof value ||
        !["string", "number"].includes(typeof value)) invalid(slot.name + " 的 " + key + " 映射无效或重复，请检查 " + address);
    used.add(address);
    if (key === "image") image = { inputs: node.inputs, key: field };
    else if (key === "negativePrompt") {
      if (slot.negativeMode === "replace") node.inputs[field] = value;
      if (slot.negativeMode === "append") node.inputs[field] = [node.inputs[field], value].filter(Boolean).join(", ");
    } else node.inputs[field] = value;
  }
  if (slot.negativeMode !== "keep" && !slot.mapping.negativePrompt) invalid("请选择负向提示词输入或保留工作流原值");
  return { workflow, outputNodeId: slot.output, image };
}
