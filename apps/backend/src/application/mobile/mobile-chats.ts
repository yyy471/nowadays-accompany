import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import { authorizeChat, mobileMessages, mobileReceipt, type MobileBinding } from "../../domain/mobile.js";
import type { MobilePacket } from "../../domain/mobile-link.js";
import { directSources, mobileOwner, storeMobileInput } from "../../storage/role/mobile-history.js";
import type { RoleAccess } from "../role/role-access.js";

const textMessage = z.strictObject({
  scopeVersion: z.number().int().positive(),
  submissionId: z.string().uuid(),
  text: z.string().trim().min(1).max(2000).refine(text => !text.includes("\0")),
});
const deny = () => new AppError(403, "MOBILE_ACCESS_DENIED", "此手机没有会话权限");
const malformed = () => new AppError(400, "MOBILE_INVALID_REQUEST", "请检查会话和消息内容");

export class MobileChats {
  constructor(private readonly roles: RoleAccess, private readonly ready: (roleId: string) => boolean,
    private readonly notify: (roleId: string, windowId: string) => void) {}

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

  receive(binding: MobileBinding, data: MobilePacket) {
    const route = /^\/mobile\/v1\/chats\/([a-f0-9-]{36})\/messages(?:\?scopeVersion=([1-9]\d{0,8}))?$/.exec(data.path);
    if (!route || !["GET", "POST"].includes(data.method)) {
      throw new AppError(404, "MOBILE_NOT_FOUND", "没有此操作");
    }
    const send = data.method === "POST";
    const payload = send ? textMessage.safeParse(data.body).data : undefined;
    if (send ? !payload || route[2] : !route[2]) throw malformed();
    const request = {
      protocolVersion: 1, hostId: binding.hostId, deviceId: binding.deviceId,
      chatId: route[1]!, scopeVersion: payload?.scopeVersion ?? Number(route[2]),
    };
    const grant = authorizeChat(binding, request);
    // 旧版只读角色列表的授权不能在升级时自动扩展为短信权限。
    if (grant.kind !== "direct" || !grant.canSend || grant.fromOrdinal === undefined) throw deny();
    const { windowId, peer: { roleId } } = grant;
    if (!payload) {
      const messages = this.roles.withStore(roleId, ({ business }) =>
        mobileMessages(binding, request, directSources(business.db, grant)));
      const page = messages.slice(-60);
      // 给手机的解码上限与正文、发送者及引用等字段留出余量。
      while (page.length && Buffer.byteLength(JSON.stringify(page)) > 800_000) page.shift();
      return { scopeVersion: binding.scopeVersion, chatId: grant.chatId, messages: page, hasMore: messages.length > page.length };
    }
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
