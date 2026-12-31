import { z } from "zod";
import type { ModelProvider } from "./model-providers.js";
import {
  modelBaseConfigSchema,
  modelProtocolSchema,
  modelVisionSupportSchema,
  type ModelProtocol,
  type ModelVisionSupport,
} from "./resource.js";

export {
  modelProtocolSchema,
  modelVisionSupportSchema,
  type ModelProtocol,
  type ModelVisionSupport,
};

/** 仅用于要求至少一条输入的厂商协议，不写入窗口消息或记忆证据。 */
export const APPLICATION_TRIGGER_INPUT = "〔应用触发，无用户新发言〕请按本次系统指令处理。";

export const modelServiceConfigSchema = modelBaseConfigSchema;
// 只在宿主解析连接时附加目录能力，不允许通过服务写入接口伪造。
export type ModelServiceConfig = z.infer<typeof modelServiceConfigSchema> & { declaredLevels?: readonly string[] };

/**
 * 候选配置探测：可以带一次性密钥，只用于本次列表或测试，不落库。
 * 已保存服务走按 resourceId 的接口，密钥从统一凭据解析读取。
 */
export const modelServiceProbeSchema = modelBaseConfigSchema.safeExtend({
  secret: z.string().min(1).max(4000).optional(),
  /**
   * 复用已保存服务的密钥：以资源为基准解析，仅当协议与 origin 一致时允许
   * （同站点改路径可复用；换协议、主机或端口需另填密钥）。
   */
  resourceId: z.string().min(1).max(100).optional(),
});
export type ModelServiceProbe = z.infer<typeof modelServiceProbeSchema>;

export const modelServiceTestSchema = modelServiceProbeSchema
  .safeExtend({
    model: z.string().trim().min(1).max(300),
  })
  .strict();
export type ModelServiceTest = z.infer<typeof modelServiceTestSchema>;

export interface ModelToolCall {
  callId: string;
  name: string;
  arguments: unknown;
}

// 适配层的可序列化续轮材料；业务层保存和回传，不解释厂商内容块。
export interface ModelContinuation {
  protocol: ModelProtocol;
  provider?: ModelProvider;
  /** 角色图写入实际调用的资源编号，供后续轮次核对同地址下的不同账户。 */
  resourceId?: string;
  modelName: string;
  baseUrl: string;
  items: Record<string, unknown>[];
}

/** 随用户消息附带的底座图片载荷；供对话模型生成生图锚点提示词等多模态调用使用。 */
export interface ModelImageAttachment {
  mediaType: string;
  dataBase64: string;
}

export const MESSAGE_CHANNEL_LABELS = { scene: "[现场]", phone: "[短信]", qq: "[QQ私信]" } as const;

/** 来源只用于呈现。消息的互动模式仍按原有现场或手机渠道处理。 */
export function messageOrigin(message: { channel?: "scene" | "phone"; sourcePlatform?: string }): keyof typeof MESSAGE_CHANNEL_LABELS {
  return message.sourcePlatform === "qq" ? "qq" : message.channel ?? "scene";
}

export function originName(channel: keyof typeof MESSAGE_CHANNEL_LABELS) {
  return channel === "qq" ? "QQ私信" : channel === "phone" ? "短信" : "现场";
}

export function modelMessageChannelPrefix(message: ModelMessage): string {
  const channel = message.source?.messageChannel;
  if (message.role === "tool" || channel === undefined) return "";
  if (channel === "autonomy") return "[自主记录]\n";
  return channel === "scene" && message.source?.currentUserRequest ? "" : `${MESSAGE_CHANNEL_LABELS[channel]}\n`;
}

/** 标记本次出站实际附加的日期行。仅有 sentAt 不代表正文开头的日期来自宿主。 */
export function withMessageSendDate(message: ModelMessage, date: string | undefined, localTime?: string): ModelMessage {
  const projectedDatePrefix = message.source?.ephemeralEvidence && date && localTime
    ? `[回查旧消息 ${date} ${localTime}]\n`
    : (date ? `[消息发送日 ${date}]\n` : "") + (localTime ? `[发送时刻 ${localTime}]\n` : "");
  if (!projectedDatePrefix) return message;
  return {
    ...message,
    source: { ...message.source, projectedDatePrefix },
    content: projectedDatePrefix + message.content,
  };
}

/** 历史原文不改写。预算估算和四种协议使用同一份带来源的出站正文。 */
export function modelMessageText(message: ModelMessage): string {
  const prefix = modelMessageChannelPrefix(message);
  if (!prefix) return message.content;
  const projected = message.source?.projectedDatePrefix;
  const date = projected && message.content.startsWith(projected) ? projected : "";
  const body = message.content.slice(date.length);
  // 仅当来源已由宿主确认为自主发言时，复用模型自己在开头写出的同名独立标签。
  if (message.role === "assistant" && message.source?.messageChannel === "autonomy" &&
      /^\[自主记录\]\r?\n/u.test(body)) return message.content;
  return date + prefix + body;
}

export interface ModelMessageSource {
  /** 本轮从实际发布流中扣掉的前轮复述长度，只用于检查点恢复。 */
  toolEchoChars?: number;
  /** 本地预算分组使用，不能传入模型正文。 */
  interactionKey?: string;
  interrupted?: boolean;
  /** 出站时单独标记独处记录，不改变原消息或新增面向用户的对话渠道。 */
  messageChannel?: keyof typeof MESSAGE_CHANNEL_LABELS | "autonomy";
  /** 本条实际包含的记忆，供出站确认记账，不进入厂商协议。 */
  memoryReads?: MemoryDelivery[];
  /** 当前内部查证的世界书引用版本，不随厂商请求正文送出。 */
  dialogueRecallRevision?: number;
  messageId?: string;
  /** 往来节选只记录窗内序号，通过同窗别名核对是否已经投递原话。 */
  windowSequenceKey?: string;
  /** 房间消息保留独立来源，不能用作直接窗口的历史查询编号。 */
  roomTurnId?: string;
  replyTarget?: boolean;
  /** 原消息发送时间。跨日时用于本次出站投影，原文及回查引用保持独立。 */
  sentAt?: string;
  /** 只存在于选定历史的投影副本中，供渠道标签定位，原始消息不写入。 */
  projectedDatePrefix?: string;
  toolCallId?: string;
  internalStepKey?: string;
  evidenceId?: string;
  scope?: "window" | "task";
  /** 历史事实以文本送出，只有当前合法调用组才发厂商工具结果。 */
  historical?: boolean;
  /** 同一原任务在续行中收取刚结算的后台网页结果。 */
  webPrefetch?: boolean;
  summary?: boolean;
  currentUserRequest?: boolean;
  media?: MediaFacts;
  /** 应用触发的无用户发言推进，作为本轮输入锚点。 */
  currentAppRequest?: boolean;
  /** 本轮动态插入的历史证据/任务证据，序列化时放到 BP4 turnInsertAt 之后以保前缀缓存（DL-239）。 */
  ephemeralEvidence?: boolean;
}

/** 仅由后端按已经核对的附件及版本生成，不从请求正文或占位符推断。 */
export interface MediaFacts {
  mediaIntent: "none" | "currentImage" | "quotedImage" | "retainedImageTopic";
  imageAvailability: "none" | "authorized" | "unsupported" | "unavailable" | "revoked";
  imageDispatch: "notRequested" | "attached" | "omitted" | "rejected";
  mediaRevision: number;
  mediaCount: number;
}

export interface MemoryDelivery {
  type: "event" | "daily_summary" | "diary";
  id: string;
  retrievalId?: string;
  /** 宿主核对分段原文使用，不进入模型可见的工具结果。 */
  diaryHash?: string;
}

export type ModelMessage = { source?: ModelMessageSource } & (
  | {
      role: "user";
      content: string;
      images?: readonly ModelImageAttachment[];
    }
  | {
      role: "assistant";
      content: string;
      toolCalls?: ModelToolCall[];
      continuation?: ModelContinuation;
    }
  | {
      role: "tool";
      toolCallId: string;
      toolName?: string;
      content: string;
    });

export interface ModelToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** 分段系统提示块；供支持显式缓存断点的协议（如 Anthropic Messages）按层标注缓存。 */
export interface ModelSystemBlock {
  text: string;
  cacheControl?: "ephemeral";
}

export interface ModelSamplingParams {
  temperature?: number | undefined;
  topP?: number | undefined;
  frequencyPenalty?: number | undefined;
  presencePenalty?: number | undefined;
  reasoningEffort?: import("./reasoning.js").SavedEffort | undefined;
}

export interface ModelRequest {
  declaredLevels?: readonly string[];
  sampling?: ModelSamplingParams;
  modelName: string;
  resourceId?: string;
  /** 一段对话的稳定标识，仅供要求会话请求头的网关使用。 */
  sessionId?: string;
  system: string;
  /** 可选分段系统提示；缺省时由各协议直接使用 system 字符串。 */
  systemBlocks?: readonly ModelSystemBlock[];
  /** 本轮可变宿主上下文（状态、时间、触发世界书、自动召回等），置于已提交历史之后、当前输入之前，不落入持久历史。 */
  turnContext?: string;
  /** 是否为支持显式前缀缓存断点的协议启用缓存标注（DL-202）。 */
  promptCaching?: boolean;
  messages: ModelMessage[];
  tools: ModelToolSpec[];
  maxOutputTokens?: number;
  signal?: AbortSignal;
  /** 只供宿主在每次 HTTP 派发前同步复核授权，抛错阻止发送，不写入协议正文。 */
  beforeDispatch?: () => void;
  /** 生成请求被提供方接收。可流式离线适配器也可显式通知。 */
  onAccepted?: () => void;
  onStreamEvent?: () => void;
  onReasoning?: () => void;
  onOutboundRoute?: (routing: { route: "proxy" | "direct"; routeSource?: string }) => void;
}

export interface ModelUsage {
  costUsd?: number;
  inputTokens?: number;
  cachedTokens?: number;
  outputTokens?: number;
  cacheCreationTokens?: number;
  reasoningTokens?: number;
  visibleOutputTokens?: number;
}

export type ModelEvent =
  | { type: "text_delta"; text: string }
  | {
      type: "tool_call";
      callId: string;
      name: string;
      arguments: unknown;
    }
  | ({
      type: "usage";
    } & ModelUsage)
  | {
      type: "completed";
      stopReason: string;
      incomplete?: boolean;
      rawResponse?: unknown;
      continuation?: ModelContinuation;
    };

export interface ModelPort {
  stream(request: ModelRequest): AsyncIterable<ModelEvent>;
}

const INCOMPLETE_STOP_REASONS = new Set([
  "length",
  "max_tokens",
  "max_output_tokens",
  "incomplete",
  "response.incomplete",
]);

/** 仅用于判断可否继续核实单聊隐藏尾块。普通不完整终帧仍由 isIncompleteCompletion 统一拒绝。 */
export function isLengthStop(reason: string): boolean {
  return /^(length|max_tokens|max_output_tokens)$/iu.test(reason);
}

export function isIncompleteCompletion(event: {
  stopReason: string;
  incomplete?: boolean;
}): boolean {
  return (
    event.incomplete === true ||
    INCOMPLETE_STOP_REASONS.has(event.stopReason.toLowerCase())
  );
}

export interface ModelListResult {
  capabilities?: Record<string, import("./model-capabilities.js").ModelCapabilities>;
  models: string[];
  source?: "preset";
}

export interface ModelTestResult {
  replyComplete?: boolean;
  vertexRegion?: string;
  ok: boolean;
  elapsedMs: number;
  /** 本次测试对应的配置与凭据版本；与当前配置不一致即视为过期。 */
  fingerprint: string;
  /** 本次测试落库的记录标识；草稿测试后直接保存服务时用于安全关联（308 §4.5）。 */
  testCallId?: string;
  /** 自动探测到的模型识图能力（仅在连接测通或显式降级成功时返回）。 */
  vision?: ModelVisionSupport;
  error?: { code: string; message: string };
}

/** 判断原始上游错误文本是否明确拒绝了图片/多模态输入（供响应读取层脱敏前标注）。 */
export function isVisionUnsupportedText(text: string): boolean {
  return /(?:image_url|input_image|inlineData|multimodal|vision|does not support image|cannot read "?image"?|image input|images? (?:is|are) not supported|unsupported.*image|unknown\s+variant.*image|invalid\s+content\s+type|expected\s+(?:a\s+)?string|content\s+must\s+be\s+(?:a\s+)?string|unsupported\s+content\s+type|MODEL_VISION_UNSUPPORTED|不支持.*(?:图片|视觉|识图))/i.test(
    text,
  );
}

/** 识别上游明确拒绝图片/多模态输入（避免将鉴权、限流或网络异常误判为不支持识图）。 */
export function isVisionUnsupportedError(error: unknown): boolean {
  const detailsObj =
    error !== null && typeof error === "object" && "details" in error
      ? (error as { details?: unknown }).details
      : undefined;
  if (detailsObj !== null && typeof detailsObj === "object") {
    const record = detailsObj as { httpStatus?: unknown; status?: unknown; visionUnsupported?: unknown };
    const status = Number(record.httpStatus ?? record.status);
    if (status === 401 || status === 403 || status === 404 || status === 429 || status >= 500) {
      return false;
    }
    if (record.visionUnsupported === true) {
      return true;
    }
  }
  const details = detailsObj !== undefined ? JSON.stringify(detailsObj) : "";
  const haystack = `${error instanceof Error ? error.message : String(error)}\n${details}`;
  if (/(?:status\D*(?:401|403|404|429|5\d{2})|unauthorized|forbidden|rate.?limit)/i.test(haystack)) {
    return false;
  }
  return isVisionUnsupportedText(haystack);
}
