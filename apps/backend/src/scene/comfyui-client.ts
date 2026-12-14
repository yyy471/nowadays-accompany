import type { OutboundNetwork } from "../model/outbound-network.js";
import { inspectWorkflow, workflowIssues } from "./workflow-library.js";
import type { WorkflowCandidate } from "./workflow-selection.js";
import { randomUUID } from "node:crypto";
import { outboundFetch } from "../model/outbound-fetch.js";
import { createHash } from "node:crypto";
import {
  ImageGenerationFailedError,
  ImageGenerationTimeoutError,
  ImageServiceAuthFailedError,
  ImageServiceUnavailableError,
  ImageWorkflowInvalidError,
} from "../domain/errors.js";
import type { ComfyNodeInfo, ImageServiceProbe } from "../domain/image-service.js";
import {
  requiredNodeTypes,
  type ComfyWorkflow,
} from "./comfyui-workflow.js";

export interface ComfyUiClientOptions {
  outbound?: OutboundNetwork | undefined;
  baseUrl: string;
  /** 反向代理常用的 Bearer 令牌；ComfyUI 自身不校验。 */
  token?: string | undefined;
  requestTimeoutMs?: number;
  generationTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface ComfyUiImage {
  data: Buffer;
  mediaType: string;
  fileName: string;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_GENERATION_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_INTERVAL_MS = 750;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
/** /object_info、catalog 与 history 等 JSON 响应的统一上限。 */
const MAX_JSON_BYTES = 16 * 1024 * 1024;

/**
 * ComfyUI HTTP 客户端。只用公开接口：
 * GET /system_stats、GET /object_info、POST /prompt、GET /history/{id}、GET /view。
 * 不依赖 websocket，轮询足以覆盖单机出图。
 */
export class ComfyUiClient {
  private readonly outbound: OutboundNetwork | undefined;
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly requestTimeoutMs: number;
  private readonly generationTimeoutMs: number;
  private readonly pollIntervalMs: number;

  constructor(options: ComfyUiClientOptions) {
    this.outbound = options.outbound;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.generationTimeoutMs =
      options.generationTimeoutMs ?? DEFAULT_GENERATION_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  /** 探测服务能力：节点是否齐全、有哪些可用模型。 */
  async probe(
    workflow: ComfyWorkflow,
    signal?: AbortSignal,
  ): Promise<ImageServiceProbe> {
    const stats = await this.systemStats(signal);
    const nodes = await this.objectInfo(signal);
    const { issues, unchecked } = workflowIssues(workflow, nodes);
    const required = requiredNodeTypes(workflow);
    const missingNodes = required.filter((type) => nodes[type] === undefined);
    return {
      reachable: true,
      comfyuiVersion: stats.version,
      devices: stats.devices,
      workflowReady: missingNodes.length === 0 && issues.length === 0,
      ...(issues.length ? { issues } : {}),
      ...(unchecked.length ? { unchecked } : {}),
      missingNodes,
      models: listModels(nodes),
    };
  }

  /** 同一次探测共享节点目录；未选用途保留选图摘要，不冒充已通过。 */
  async probeWorkflows(candidates: WorkflowCandidate[], signal?: AbortSignal): Promise<ImageServiceProbe> {
    const stats = await this.systemStats(signal);
    const nodes = await this.objectInfo(signal);
    const checked = candidates.filter(item => item.required);
    for (const { check, workflow } of checked) {
      if (!workflow) continue;
      const { issues, unchecked } = workflowIssues(workflow, nodes);
      if (!check.outputNodeId || nodes[workflow[check.outputNodeId]!.class_type]?.output_node === false) {
        issues.push("请选择有效的图片输出节点");
      }
      check.missingNodes = requiredNodeTypes(workflow).filter(type => !Object.hasOwn(nodes, type));
      check.issues = issues;
      check.unchecked = unchecked;
      check.status = issues.length || check.missingNodes.length ? "invalid" : unchecked.length ? "unchecked" : "ready";
    }
    const issues = checked.flatMap(({ check }) => check.issues);
    const unchecked = checked.flatMap(({ check }) => check.unchecked);
    return {
      reachable: true, comfyuiVersion: stats.version, devices: stats.devices, models: listModels(nodes),
      workflowChecks: candidates.map(item => item.check),
      workflowReady: checked.length > 0 && checked.every(({ check }) => check.status === "ready"),
      missingNodes: [...new Set(checked.flatMap(({ check }) => check.missingNodes))],
      ...(issues.length && { issues }), ...(unchecked.length && { unchecked }),
    };
  }

  async workflows(signal?: AbortSignal): Promise<string[]> {
    const response = await this.send("GET", "/userdata?dir=workflows&recurse=true", { signal });
    if (response.status === 404) { await response.body?.cancel().catch(() => {}); return []; }
    assertOk(response.status, "读取工作流目录");
    let paths: unknown;
    try { paths = JSON.parse((await readBoundedBody(response, MAX_JSON_BYTES)).toString("utf8")); }
    catch { throw new ImageWorkflowInvalidError("工作流目录过大或格式异常，请导入 API JSON"); }
    if (!Array.isArray(paths)) throw new ImageWorkflowInvalidError("服务未提供工作流目录，请导入 API JSON");
    return [...new Set(paths.filter((name): name is string => typeof name === "string" && validPath(name)))].sort();
  }

  async inspect(source: { name: string; json?: unknown }, signal?: AbortSignal) {
    if (source.json === undefined && !validPath(source.name)) throw new ImageWorkflowInvalidError("工作流路径无效");
    const value = source.json !== undefined ? source.json : await this.json("GET", "/userdata/" + encodeURIComponent("workflows/" + source.name), signal);
    const info = await this.objectInfo(signal).catch(error => {
      // 已导出的 API 图可以离线绑定，缺少节点声明时仍提示用户重新检查。
      if (source.json && !Array.isArray((source.json as { nodes?: unknown }).nodes)) return {};
      throw error;
    });
    return inspectWorkflow(value, info);
  }

  async systemStats(
    signal?: AbortSignal,
  ): Promise<{ version: string | null; devices: string[] }> {
    const body = await this.json("GET", "/system_stats", signal);
    const system = asRecord(body.system);
    const version =
      typeof system?.comfyui_version === "string"
        ? system.comfyui_version
        : null;
    const devices = Array.isArray(body.devices)
      ? body.devices
          .map((device) => asRecord(device)?.name)
          .filter((name): name is string => typeof name === "string")
      : [];
    return { version, devices };
  }

  async objectInfo(
    signal?: AbortSignal,
  ): Promise<Record<string, ComfyNodeInfo>> {
    const body = await this.json("GET", "/object_info", signal);
    const nodes: Record<string, ComfyNodeInfo> = {};
    for (const [type, info] of Object.entries(body)) {
      if (info !== null && typeof info === "object" && !Array.isArray(info)) {
        nodes[type] = info as ComfyNodeInfo;
      }
    }
    if (Object.keys(nodes).length === 0) {
      throw new ImageServiceUnavailableError("生图服务没有返回节点清单");
    }
    return nodes;
  }

  /**
   * 提交工作流并等待出图。轮询到 history 出现结果为止，
   * 中途的排队与执行状态不单独暴露，失败原因写进错误详情。
   */
  async run(
    workflow: ComfyWorkflow,
    options: {
      signal?: AbortSignal | undefined;
      outputNodeId?: string | null;
      onProgress?: (stage: string) => void;
    } = {},
  ): Promise<ComfyUiImage> {
    const deadline = Date.now() + this.generationTimeoutMs;
    const timeout = AbortSignal.timeout(this.generationTimeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    options.onProgress?.("正在提交");
    const promptId = await this.submit(workflow, signal).catch(error => {
      if (timeout.aborted) throw new ImageGenerationTimeoutError(this.generationTimeoutMs);
      throw error;
    });
    options.onProgress?.("已提交，等待出图");
    let polls = 0;
    let cleaned = false;
    const cancelRemote = async (): Promise<void> => {
      cleaned = true;
      await this.cancel(promptId);
    };
    try {
      for (;;) {
        if (options.signal?.aborted === true) {
          await cancelRemote();
          throw new ImageGenerationFailedError("生图已取消");
        }
        const entry = await this.history(promptId, signal);
        if (entry !== null) {
          if (entry.failed) {
            throw new ImageGenerationFailedError("ComfyUI 执行工作流失败", {
              promptId,
              detail: entry.failed,
            });
          }
          const image = pickImage(entry.outputs, options.outputNodeId ?? null, workflow[options.outputNodeId ?? ""]?.class_type === "PreviewImage");
          if (image !== null) {
            options.onProgress?.("正在下载");
            return await this.view(image, signal);
          }
          if (entry.completed) {
            const ids = Object.keys(entry.outputs).filter(id => pickImage(entry.outputs, id, true));
            throw new ImageGenerationFailedError("工作流已完成，节点 " + (options.outputNodeId ?? "自动") + " 没有图片。可用输出 " + (ids.join("、") || "无"));
          }
        }
        if (Date.now() >= deadline) {
          await cancelRemote();
          throw new ImageGenerationTimeoutError(this.generationTimeoutMs);
        }
        if (options.onProgress && polls++ % 4 === 0) {
          const queue = await this.json("GET", "/queue", signal).catch(() => null);
          for (const key of ["queue_pending", "queue_running"]) {
            const entries = queue?.[key];
            if (Array.isArray(entries) && entries.some(row => row?.[1] === promptId)) options.onProgress(key === "queue_pending" ? "正在排队" : "正在执行工作流");
          }
        }
        await delay(Math.min(this.pollIntervalMs, Math.max(1, deadline - Date.now())), signal);
      }
    } catch (error) {
      // 轮询请求在等待中被中止时不会回到循环顶部，这里补一次远端清理。
      if (!cleaned && signal.aborted) {
        await cancelRemote();
      }
      if (timeout.aborted) throw new ImageGenerationTimeoutError(this.generationTimeoutMs);
      throw error;
    }
  }

  async submit(
    workflow: ComfyWorkflow,
    signal?: AbortSignal,
  ): Promise<string> {
    const response = await this.send("POST", "/prompt", {
      body: JSON.stringify({ prompt: workflow, client_id: randomUUID() }),
      signal,
    });
    if (response.status === 400) {
      const body = await readJson(response);
      throw new ImageWorkflowInvalidError("ComfyUI 拒绝了工作流", {
        nodeErrors: body.node_errors ?? null,
        error: body.error ?? null,
      });
    }
    assertOk(response.status, "提交工作流");
    const body = await readJson(response);
    const promptId = body.prompt_id;
    if (typeof promptId !== "string" || promptId.length === 0) {
      throw new ImageWorkflowInvalidError("ComfyUI 没有返回任务 id");
    }
    return promptId;
  }

  async uploadReference(data: Buffer, mediaType: string, signal?: AbortSignal): Promise<string> {
    const extension = ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" } as Record<string, string>)[mediaType];
    if (!extension) throw new ImageWorkflowInvalidError("参考图格式不受支持");
    const fileName = createHash("sha256").update(data).digest("hex") + "." + extension;
    const form = new FormData();
    form.append("image", new Blob([new Uint8Array(data)], { type: mediaType }), fileName);
    form.append("type", "input");
    form.append("subfolder", "nowadays");
    const response = await this.send("POST", "/upload/image", { body: form, signal });
    assertOk(response.status, "上传服饰参考图");
    const uploaded = await readJson(response);
    if (uploaded.type !== "input" || uploaded.subfolder !== "nowadays" || typeof uploaded.name !== "string" ||
        !/^[\w ().-]+$/.test(uploaded.name) || uploaded.name.startsWith(".")) {
      throw new ImageWorkflowInvalidError("ComfyUI 未返回有效的服饰图片名称");
    }
    return "nowadays/" + uploaded.name;
  }

  /** 取消排队或执行中的任务；失败只影响服务端资源，不改变本地结论。 */
  async cancel(promptId: string): Promise<void> {
    const signal = AbortSignal.timeout(3000);
    const send = async (path: string, data: unknown) => {
      const response = await this.send("POST", path, { signal, body: JSON.stringify(data) });
      await response.body?.cancel();
    };
    await send("/queue", { delete: [promptId] }).catch(() => {});
    // 老版本会忽略 prompt_id 并中断其它用户，版本不明时绝不调用 interrupt。
    const version = (await this.systemStats(signal).catch(() => null))?.version;
    const parts = version?.match(/^(\d+)\.(\d+)\.(\d+)$/);
    if (parts && (Number(parts[1]) > 0 || Number(parts[2]) >= 45)) {
      await send("/interrupt", { prompt_id: promptId }).catch(() => {});
    }
  }

  private async history(
    promptId: string,
    signal?: AbortSignal,
  ): Promise<HistoryEntry | null> {
    const body = await this.json(
      "GET",
      `/history/${encodeURIComponent(promptId)}`,
      signal,
    );
    const entry = asRecord(body[promptId]);
    if (entry === undefined || entry === null) {
      return null;
    }
    const status = asRecord(entry.status);
    const statusStr = typeof status?.status_str === "string" ? status.status_str : "";
    const failed =
      statusStr === "error"
        ? failureMessage(status?.messages) ?? "ComfyUI 执行工作流失败"
        : null;
    const outputs = asRecord(entry.outputs) ?? {};
    return { failed, outputs, completed: status?.completed === true || statusStr === "success" };
  }

  private async view(
    image: ComfyImageRef,
    signal?: AbortSignal,
  ): Promise<ComfyUiImage> {
    const query = new URLSearchParams({
      filename: image.filename,
      subfolder: image.subfolder,
      type: image.type,
    });
    const response = await this.send("GET", `/view?${query.toString()}`, {
      signal,
    });
    assertOk(response.status, "读取生成结果");
    const headerType = (response.headers.get("content-type") ?? "").split(";")[0]!;
    const mediaType = headerType.startsWith("image/")
      ? headerType
      : mediaTypeOf(image.filename);
    if (mediaType === null) {
      throw new ImageGenerationFailedError("生图结果不是图片", {
        contentType: headerType,
        fileName: image.filename,
      });
    }
    let data: Buffer;
    try {
      data = await readBoundedBody(response, MAX_IMAGE_BYTES);
    } catch (error) {
      if (error instanceof ResponseTooLargeError) {
        throw new ImageGenerationFailedError("生图结果超过 32 MiB 上限");
      }
      throw error;
    }
    if (data.length === 0) {
      throw new ImageGenerationFailedError("生图结果为空");
    }
    return { data, mediaType, fileName: image.filename };
  }

  private async json(
    method: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const response = await this.send(method, path, { signal });
    assertOk(response.status, path);
    return readJson(response);
  }

  private async send(
    method: string,
    path: string,
    init: { body?: string | FormData; signal?: AbortSignal | undefined },
  ): Promise<Response> {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const signal =
      init.signal === undefined
        ? timeout
        : AbortSignal.any([init.signal, timeout]);
    try {
      const response = await outboundFetch(`${this.baseUrl}${path}`, {
        method,
        redirect: "manual",
        headers: {
            ...(typeof init.body !== "string"
            ? {}
            : { "content-type": "application/json" }),
          ...(this.token === undefined
            ? {}
            : { authorization: `Bearer ${this.token}` }),
        },
        ...(init.body === undefined ? {} : { body: init.body }),
        signal,
      }, this.outbound);
      if (response.status >= 300 && response.status < 400) {
        throw new ImageServiceUnavailableError("生图服务返回重定向，已拒绝跟随", {
          status: response.status,
        });
      }
      if (response.status === 401 || response.status === 403) {
        throw new ImageServiceAuthFailedError(response.status);
      }
      return response;
    } catch (error) {
      if (error instanceof ImageServiceAuthFailedError) {
        throw error;
      }
      if (timeout.aborted) {
        throw new ImageGenerationTimeoutError(this.requestTimeoutMs);
      }
      if (init.signal?.aborted === true) {
        throw new ImageGenerationFailedError("生图已取消");
      }
      if (error instanceof ImageServiceUnavailableError) {
        throw error;
      }
      throw new ImageServiceUnavailableError(
        `连不上生图服务：${error instanceof Error ? error.message : String(error)}`,
        { path },
      );
    }
  }
}

interface ComfyImageRef {
  filename: string;
  subfolder: string;
  type: string;
}

function validPath(name: string): boolean {
  return name.length <= 512 && /\.json$/i.test(name) && !/[\\:%?#\x00-\x1f]/.test(name) &&
    name.split("/").every(part => !!part && part !== "." && part !== "..");
}

interface HistoryEntry {
  completed: boolean;
  failed: string | null;
  outputs: Record<string, unknown>;
}

function pickImage(
  outputs: Record<string, unknown>,
  outputNodeId: string | null,
  allowTemp = false,
): ComfyImageRef | null {
  const nodes =
    outputNodeId === null
      ? Object.values(outputs)
      : [outputs[outputNodeId]].filter((value) => value !== undefined);
  for (const raw of nodes) {
    const images = asRecord(raw)?.images;
    if (!Array.isArray(images)) {
      continue;
    }
    for (const item of images) {
      const image = asRecord(item);
      if (image === undefined || image === null) {
        continue;
      }
      if (typeof image.filename !== "string" || image.filename.length === 0) {
        continue;
      }
      // type 为 temp 的是预览图，正式结果取 output。
      if (!allowTemp && image.type === "temp") {
        continue;
      }
      return {
        filename: image.filename,
        subfolder: typeof image.subfolder === "string" ? image.subfolder : "",
        type: typeof image.type === "string" ? image.type : "output",
      };
    }
  }
  return null;
}

function listModels(nodes: Record<string, ComfyNodeInfo>): string[] {
  const models = new Set<string>();
  for (const [type, key] of [
    ["CheckpointLoaderSimple", "ckpt_name"],
    ["MOSSImageUNETLoader", "unet_name"],
    ["UNETLoader", "unet_name"],
  ] as const) {
    const declaration = nodes[type]?.input?.required?.[key];
    for (const value of comboOptions(declaration)) {
      models.add(value);
    }
  }
  return [...models].sort();
}

/** ComfyUI 的下拉候选既可能是字符串数组，也可能是 ["COMBO", {options}]。 */
function comboOptions(declaration: unknown): string[] {
  if (!Array.isArray(declaration) || declaration.length === 0) {
    return [];
  }
  const first = declaration[0];
  if (Array.isArray(first)) {
    return first.filter((value): value is string => typeof value === "string");
  }
  if (first === "COMBO") {
    const options = asRecord(declaration[1])?.options;
    return Array.isArray(options)
      ? options.filter((value): value is string => typeof value === "string")
      : [];
  }
  return [];
}

function failureMessage(messages: unknown): string | null {
  if (!Array.isArray(messages)) {
    return null;
  }
  for (const item of messages) {
    if (!Array.isArray(item) || item.length < 2) {
      continue;
    }
    if (item[0] !== "execution_error") {
      continue;
    }
    const detail = asRecord(item[1]);
    const message = detail?.exception_message;
    if (typeof message === "string" && message.length > 0) {
      return message.slice(0, 300);
    }
  }
  return null;
}

function assertOk(status: number, action: string): void {
  if (status >= 200 && status < 300) {
    return;
  }
  throw new ImageServiceUnavailableError(
    `生图服务在${action}时返回 ${status}`,
    { status },
  );
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  let raw: Buffer;
  try {
    raw = await readBoundedBody(response, MAX_JSON_BYTES);
  } catch (error) {
    if (error instanceof ResponseTooLargeError) {
      throw new ImageServiceUnavailableError("生图服务响应超过 16 MiB 上限", {
        maxBytes: MAX_JSON_BYTES,
      });
    }
    throw error;
  }
  if (raw.length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8").decode(raw)) as unknown;
  } catch {
    throw new ImageServiceUnavailableError("生图服务返回的不是 JSON");
  }
  return asRecord(parsed) ?? {};
}

class ResponseTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super("response body exceeds the size limit");
  }
}

/**
 * 流式读取响应正文并尽早拒绝超限响应。先看 Content-Length，
 * 再在累计字节时中止上游；读取结束或异常时都释放 reader。
 */
async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<Buffer> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) {
      await cancelResponseBody(response);
      throw new ResponseTooLargeError(maxBytes);
    }
  }
  if (response.body === null) {
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let completed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        throw new ResponseTooLargeError(maxBytes);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function cancelResponseBody(response: Response): Promise<void> {
  if (response.body === null) {
    return;
  }
  await response.body.cancel().catch(() => {});
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 服务没有给出 content-type 时按扩展名兜底，真正的格式仍由解码校验。 */
function mediaTypeOf(fileName: string): string | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  return null;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
