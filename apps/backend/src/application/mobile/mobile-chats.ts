import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import { authorizeChat, mobileReceipt, type MobileBinding } from "../../domain/mobile.js";
import type { MobilePacket } from "../../domain/mobile-link.js";
import { findMobileInput, mobileOwner, storeMobileInput } from "../../storage/role/mobile-history.js";
import { desktopPhoneRead, markMobileRead, mobilePage, mobileSummary, type DesktopReadChange } from "../../storage/role/mobile-sync.js";
import type { RoleAccess } from "../role/role-access.js";
import type { MobileRooms } from "./mobile-rooms.js";

const textMessage = z.strictObject({
  scopeVersion: z.number().int().positive(),
  submissionId: z.string().uuid(),
  text: z.string().trim().min(1).max(2000).refine(text => !text.includes("\0")),
});
const deny = () => new AppError(403, "MOBILE_ACCESS_DENIED", "此手机没有会话权限");
const malformed = () => new AppError(400, "MOBILE_INVALID_REQUEST", "请检查会话和消息内容");

export class MobileChats {
  constructor(private readonly roles: RoleAccess, private readonly ready: (roleId: string) => boolean,
    private readonly notify: (roleId: string, windowId: string) => void, readonly rooms?: MobileRooms) {}

  mayReply(binding: MobileBinding, roleId: string, windowId: string, internalId: string) {
    if (!binding.active || !binding.grants.some(g => g.kind === "direct" && g.canSend &&
        g.peer.roleId === roleId && g.windowId === windowId)) return false;
    return this.roles.withStore(roleId, ({ business }) => {
      const owner = mobileOwner(business.db, windowId, internalId);
      if (!owner || owner.hostId !== binding.hostId || owner.deviceId !== binding.deviceId) return false;
      return binding.grants.some(g => g.kind === "direct" && g.canSend && g.chatId === owner.chatId &&
        g.peer.roleId === roleId && g.windowId === windowId);
    });
  }

  desktopRead(roleId: string, windowId: string, change?: DesktopReadChange) {
    return this.roles.withStore(roleId, ({ business }) => {
      business.getWindow(roleId, windowId);
      return desktopPhoneRead(business.db, windowId, change);
    });
  }

  summaries(binding: MobileBinding, paused: ReadonlySet<string> = new Set()) {
    type Summary = ReturnType<typeof mobileSummary> | ReturnType<MobileRooms["summary"]> |
      { chatId: string; cursor: string; unread: number; unavailable: boolean };
    return binding.grants.flatMap<Summary>(g => {
      const unavailable = { chatId: g.chatId, cursor: "v1_unavailable", unread: 0, unavailable: true };
      if (g.kind === "group") {
        if (!this.rooms || paused.has(g.chatId) || !g.seats.some(s => s.phonePresent)) return [unavailable];
        return [this.rooms.summary(binding, g)];
      }
      if (!g.canSend || !g.fromOrdinal) return [];
      if (paused.has(g.peer.roleId)) return [unavailable];
      return this.roles.withStore(g.peer.roleId, ({ business }) => [mobileSummary(business.db, binding, g)]);
    });
  }

  receive(binding: MobileBinding, data: MobilePacket, paused: ReadonlySet<string> = new Set()) {
    const summary = /^\/mobile\/v1\/sync\?scopeVersion=([1-9]\d{0,8})$/.exec(data.path);
    if (summary && data.method === "GET") {
      if (Number(summary[1]) !== binding.scopeVersion) {
        throw new AppError(409, "MOBILE_SCOPE_CHANGED", "授权已变更，请重新同步");
      }
      return { scopeVersion: binding.scopeVersion, chats: this.summaries(binding, paused) };
    }
    const route = /^\/mobile\/v1\/chats\/([a-f0-9-]{36})\/(messages|read|members|nominate|continue|present|submissions\/([a-f0-9-]{36}))(?:\?scopeVersion=([1-9]\d{0,8})(?:&(cursor|before)=([A-Za-z0-9_-]{1,128}))?)?$/.exec(data.path);
    if (!route || !["GET", "POST"].includes(data.method)) {
      throw new AppError(404, "MOBILE_NOT_FOUND", "没有此操作");
    }
    const [, chatId, action, submissionId, version, key, value] = route;
    const post = data.method === "POST";
    if (post === !!version || (post && submissionId) || (!post && action === "read") ||
        (action !== "messages" && key)) throw malformed();
    const scopeVersion = post ? z.object({ scopeVersion: z.number().int().positive() }).safeParse(data.body).data?.scopeVersion
      : Number(version);
    if (!scopeVersion) throw malformed();
    const request = { protocolVersion: 1, hostId: binding.hostId, deviceId: binding.deviceId, chatId: chatId!, scopeVersion };
    const grant = authorizeChat(binding, request);
    if (grant.kind === "group") {
      if (!this.rooms || paused.has(grant.chatId)) throw new AppError(409, "MOBILE_ROLE_UNAVAILABLE", "群聊暂时不可用");
      return post ? this.rooms.act(binding, grant, action!, data.body)
        : this.rooms.read(binding, grant, action!, submissionId, key, value);
    }
    if (action !== "messages" && action !== "read" && !submissionId) throw malformed();
    const payload = post && action === "messages" ? textMessage.safeParse(data.body).data : undefined;
    const read = action === "read" ? z.strictObject({
      cursor: z.string().min(1).max(128),
      scopeVersion: z.number().int().positive(), messageId: z.string().min(1).max(128), revision: z.number().int().positive(),
    }).safeParse(data.body).data : undefined;
    if (post && !payload && !read) throw malformed();
    // 旧版只读角色列表的授权不能在升级时自动扩展为短信权限。
    if (grant.kind !== "direct" || !grant.canSend || grant.fromOrdinal === undefined) throw deny();
    const { windowId, peer: { roleId } } = grant;
    if (paused.has(roleId)) throw new AppError(409, "MOBILE_ROLE_UNAVAILABLE", "此角色暂不可用，请稍后再试");
    if (read) return this.roles.withStore(roleId, ({ business }) => markMobileRead(business.db, binding, grant, read));
    if (submissionId) {
      return this.roles.withStore(roleId, ({ business }) => {
        const original = findMobileInput(business.db, grant, { ...request, submissionId });
        if (!original || original.deleted) return { found: false };
        return { found: true, receipt: mobileReceipt(binding, { ...request, submissionId, text: original.content }, original) };
      });
    }
    if (!payload) return this.roles.withStore(roleId, ({ business }) =>
      mobilePage(business.db, binding, grant, key === "cursor" ? value : undefined, key === "before" ? value : undefined));
    const submission = { ...request, ...payload };
    const { receipt, duplicate } = this.roles.withStore(roleId, ({ business }) => business.db.transaction(() => {
      const stored = storeMobileInput(business, grant, submission, () => this.ready(roleId));
      return { duplicate: stored.duplicate, receipt: mobileReceipt(binding, submission, stored.source) };
    })());
    // 重放只读原回执，不抢占已有执行或重新调用模型。
    if (!duplicate) this.notify(roleId, windowId);
    return receipt;
  }
}
