import { stripPhoneControls } from "./phone-speech.js";
import type { MessageChannel, MessageRecord } from "./conversation-records.js";
import { AppError } from "./errors.js";
import type { RoomTurn } from "./room-turn.js";

// 仅由受信任的手机提交路径生成。映射缺失也不能降级成普通桌面消息。
export const MOBILE_SUBMISSION_PREFIX = "mobile:v1:";

// /mobile/v1 的公开字段。会话、成员编号由主机分配，成员编号只在本会话内有效。
export interface MobileMember {
  memberId: string;
  name: string;
}

export type MobileChat = {
  chatId: string;
  title: string;
  canSend: boolean;
  members: MobileMember[];
} & (
  | { kind: "direct"; canCall?: boolean; canImage?: boolean }
  | { kind: "group"; canNominate?: boolean; canContinue?: boolean }
);

interface MobileIdentity {
  hostId: string;
  deviceId: string;
}

export interface MobileSession extends MobileIdentity {
  protocolVersion: 1;
  scopeVersion: number;
  chats: MobileChat[];
}

export interface MobileReference {
  messageId: string;
  revision: number;
}

export type MobileMessage = MobileReference & {
  chatId: string;
  text: string;
  invite?: "share" | "question";
  topicSelected?: true;
  segmentsVersion?: 1;
  segments?: { segmentId: string; ordinal: number; startOffset: number; endOffset: number; pauseAfterMs: number }[];
  image?: { width: number; height: number };
  createdAt: string;
  replyTo?: MobileReference;
  topicId?: string;
  threadRoot?: MobileReference;
  replyKind?: "answer" | "agree" | "invite" | "disagree" | "handoff";
  branchCount?: number;
  mentionedMe?: boolean;
} & (
  | { sender: "user"; senderName: "我" }
  | { sender: "role"; senderName: string; memberId: string }
);

export interface MobileReceipt {
  chatId: string;
  submissionId: string;
  messageId: string;
  status: "accepted";
}

export interface MobileRevocation extends MobileIdentity {
  scopeVersion: number;
  revokedChatIds: string[];
}

// 以下为主机内部输入。身份来自已认证连接，授权、归属、当前修订均由服务端读取。
type MobilePeer = MobileMember & { roleId: string };
export type MobileGrant = {
  cognition?: import("./mobile-cognition.js").MobileCognitionPolicy;
  voiceEpoch?: string;
  chatId: string;
  canSend: boolean;
  /** 允许同步的最早消息序号，含该条。 */
  fromSequence: number;
  /** 授权时的稳定插入水位，避免旧消息重排后越过界线。 */
  fromOrdinal?: number;
} & (
  | { kind: "direct"; windowId: string; peer: MobilePeer; title?: string; canCall?: boolean; canImage?: boolean }
  | { kind: "group"; roomId: string; title: string; seats: readonly (MobilePeer & { phonePresent: boolean })[];
      name?: string; generation?: string; includeHistory?: boolean; audienceVersion?: string;
      canNominate?: boolean; canContinue?: boolean }
);

export interface MobileBinding extends MobileIdentity {
  active: boolean;
  scopeVersion: number;
  grants: readonly MobileGrant[];
}

export type MobileClient = MobileIdentity & { protocolVersion: number };
export type MobileChatRequest = MobileClient & { scopeVersion: number; chatId: string };

type UserOrigin = { kind: "desktop" } | (MobileIdentity & { kind: "device"; chatId: string });

/** 回复须关联完整的执行批次，不能仅凭助手行上的 nowadays 推断。缺证时填 null。 */
export type MobileDirectSource = Pick<MessageRecord,
  "windowId" | "messageId" | "sequence" | "sender" | "sourcePlatform" | "channel" | "content" |
  "status" | "submissionId" | "createdAt" | "isOpening"
> & {
  kind: "direct";
  roleId: string;
  windowKind: "main" | "custom";
  windowSource: string;
  image?: { width: number; height: number };
  quote?: MobileReference;
  revision: number;
  deleted: boolean;
  origin: UserOrigin | null
    | { kind: "reply"; inputs: readonly MobileReference[] }
    | { kind: "proactive"; roleId: string; windowId: string; channel: MessageChannel; sourcePlatform: string };
};

export interface MobileGroupSource {
  kind: "group";
  roomId: string;
  public: boolean;
  turn: Pick<RoomTurn, "turnId" | "revision" | "seq" | "channel" | "kind" | "speakerRoleId" |
    "status" | "deleted" | "content" | "createdAt" | "replyToTurnId" | "replyToRevision">;
  origin?: UserOrigin;
  submissionId?: string;
}

export type MobileSource = MobileDirectSource | MobileGroupSource;

function deny(): never {
  throw new AppError(403, "MOBILE_ACCESS_DENIED", "设备或会话未获授权");
}

function authorize(binding: MobileBinding, client: MobileClient) {
  if (client.protocolVersion !== 1) throw new AppError(400, "MOBILE_VERSION_UNSUPPORTED", "不支持此手机协议版本");
  if (binding.active !== true || !binding.hostId || !binding.deviceId ||
    client.hostId !== binding.hostId || client.deviceId !== binding.deviceId) deny();
  // 重复编号会让本地缓存无法区分不同的授权目标，会话列表与后续请求一并拒绝。
  if (new Set(binding.grants.map(g => g.chatId)).size !== binding.grants.length) deny();
}

export function authorizeChat(binding: MobileBinding, request: MobileChatRequest) {
  authorize(binding, request);
  if (request.scopeVersion !== binding.scopeVersion) {
    throw new AppError(409, "MOBILE_SCOPE_CHANGED", "授权范围已变更，请重新同步");
  }
  const grant = binding.grants.find(g => g.chatId === request.chatId);
  if (!grant || !Number.isSafeInteger(grant.fromSequence) || grant.fromSequence < 1) deny();
  return grant;
}

function member({ memberId, name }: MobilePeer): MobileMember {
  return { memberId, name };
}

export function mobileSession(binding: MobileBinding, client: MobileClient): MobileSession {
  authorize(binding, client);
  const chats = binding.grants.map((grant): MobileChat => {
    const { chatId, canSend } = grant;
    if (grant.kind === "direct") {
      return { chatId, kind: "direct", title: grant.title ?? grant.peer.name, members: [member(grant.peer)], canSend,
        ...(grant.canCall === true && { canCall: true }), ...(grant.canImage === true && { canImage: true }) };
    }
    return { chatId, kind: "group", title: grant.title, canSend,
      members: grant.seats.filter(s => s.phonePresent === true).map(member),
      ...(grant.canNominate === true && { canNominate: true }),
      ...(grant.canContinue === true && { canContinue: true }) };
  });
  return { protocolVersion: 1, hostId: binding.hostId, deviceId: binding.deviceId, scopeVersion: binding.scopeVersion, chats };
}

function ownsSubmission(request: MobileChatRequest, origin: MobileSource["origin"]) {
  return origin?.kind === "device" && origin.hostId === request.hostId &&
    origin.deviceId === request.deviceId && origin.chatId === request.chatId;
}

function sequence(row: MobileSource) {
  return row.kind === "direct" ? row.sequence : row.turn.seq;
}

function messageId(row: MobileSource) {
  return row.kind === "direct" ? row.messageId : row.turn.turnId;
}

/** 只投影当前版本的已发表文字。输入须带上批次原文，缺失、越界或混有私信时整条回复不可见。 */
export function mobileMessages(
  binding: MobileBinding, request: MobileChatRequest, sources: readonly MobileSource[],
): MobileMessage[] {
  const grant = authorizeChat(binding, request);
  const rows = sources.filter(row => grant.kind === "direct"
    ? row.kind === "direct" && row.roleId === grant.peer.roleId && row.windowId === grant.windowId
    : row.kind === "group" && row.roomId === grant.roomId);
  const ids = new Set(rows.map(messageId));
  if (ids.size !== rows.length) throw new AppError(409, "MOBILE_REVISION_AMBIGUOUS", "无法确认消息的当前版本");
  const visible = new Map<string, MobileMessage>();
  // 仅在本次投影中传播断链。仍可读的正文不能重新充当其后代的根。
  const detached = new Set<string>();
  for (const row of rows.sort((a, b) => sequence(a) - sequence(b))) {
    if (!Number.isSafeInteger(sequence(row)) || sequence(row) < grant.fromSequence) continue;
    const source = row.kind === "direct" ? row : row.turn;
    const { revision, channel, content, createdAt, deleted, status } = source;
    if (deleted || channel !== "phone" || !content.trim() || !Number.isSafeInteger(revision) || revision < 1) continue;
    const base = { chatId: grant.chatId, messageId: messageId(row), revision, text: content, createdAt };
    const origin = row.origin;
    let peer: MobilePeer | undefined;
    let replyTo: MobileReference | undefined;
    if (row.kind === "direct" && grant.kind === "direct") {
      if (row.windowKind !== "main" || row.windowSource !== "nowadays" || row.sourcePlatform !== "nowadays" || row.isOpening) continue;
      if (row.sender === "user" && status === "received") {
        if (origin?.kind !== "desktop" && !ownsSubmission(request, origin)) continue;
        if (origin?.kind === "device") replyTo = row.quote;
      } else if (row.sender === "assistant" && status === "completed") {
        if (origin?.kind === "reply") {
          if (!origin.inputs.length || !origin.inputs.every(ref => {
            const input = visible.get(ref.messageId);
            return input?.sender === "user" && input.revision === ref.revision;
          })) continue;
          replyTo = origin.inputs.at(-1);
        } else if (origin?.kind !== "proactive" || origin.roleId !== grant.peer.roleId ||
          origin.windowId !== grant.windowId || origin.channel !== "phone" || origin.sourcePlatform !== "nowadays") continue;
        peer = grant.peer;
      } else continue;
    } else if (row.kind === "group" && grant.kind === "group") {
      const turn = row.turn;
      if (row.public !== true || status !== "completed") continue;
      if (turn.kind === "user" && turn.speakerRoleId === null) {
        if (origin?.kind !== "desktop" && !ownsSubmission(request, origin)) continue;
      } else if (turn.kind === "role") {
        peer = grant.seats.find(s => s.phonePresent === true && s.roleId === turn.speakerRoleId);
        if (!peer) continue;
      } else continue;
      if (turn.replyToTurnId && turn.replyToRevision !== undefined) {
        replyTo = { messageId: turn.replyToTurnId, revision: turn.replyToRevision };
      }
    } else continue;
    const message: MobileMessage = peer
      ? { ...base, text: stripPhoneControls(content).trim() || "[消息不可用]", sender: "role", senderName: peer.name, memberId: peer.memberId }
      : { ...base, sender: "user", senderName: "我",
          ...(row.kind === "direct" && grant.kind === "direct" && grant.canImage && row.image &&
            { image: { width: row.image.width, height: row.image.height } }) };
    // 引用只传本会话已授权原文的编号和版本，绝不复制原始引用对象或摘录。
    if (row.kind === "group" && (row.turn.replyToTurnId || row.turn.replyToRevision !== undefined) &&
        (!replyTo || detached.has(replyTo.messageId) || visible.get(replyTo.messageId)?.revision !== replyTo.revision)) {
      detached.add(base.messageId);
    } else if (replyTo && visible.get(replyTo.messageId)?.revision === replyTo.revision) {
      message.replyTo = { messageId: replyTo.messageId, revision: replyTo.revision };
    }
    visible.set(base.messageId, message);
  }
  return [...visible.values()];
}

/** 首次确认和重放均按最新授权、原设备及实际写入记录核对。回执只确认电脑已接收。 */
export function mobileReceipt(
  binding: MobileBinding, request: MobileChatRequest & { submissionId: string; text: string }, stored: MobileSource,
): MobileReceipt {
  const grant = authorizeChat(binding, request);
  if (grant.canSend !== true || !ownsSubmission(request, stored.origin) || stored.submissionId !== request.submissionId) deny();
  const [message] = mobileMessages(binding, request, [stored]);
  if (message?.sender !== "user") deny();
  if (message.text !== request.text) throw new AppError(409, "MOBILE_SUBMISSION_CONFLICT", "该提交编号已用于其他内容");
  return { chatId: grant.chatId, submissionId: request.submissionId, messageId: message.messageId, status: "accepted" };
}

/** 由桌面撤销会话。重复撤销不提升版本，也不回显未授权编号。 */
export function revokeMobileChats(binding: MobileBinding, chatIds: readonly string[]) {
  const grants = binding.grants.filter(g => !chatIds.includes(g.chatId));
  const revokedChatIds = binding.grants.filter(g => chatIds.includes(g.chatId)).map(g => g.chatId);
  const scopeVersion = binding.scopeVersion + (revokedChatIds.length ? 1 : 0);
  const revocation: MobileRevocation = { hostId: binding.hostId, deviceId: binding.deviceId, scopeVersion, revokedChatIds };
  return { binding: { ...binding, grants, scopeVersion }, revocation };
}
