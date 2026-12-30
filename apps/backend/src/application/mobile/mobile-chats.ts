import { requireCognitionAdmin } from "../../domain/mobile-cognition.js";
import { imageTopic } from "../../storage/role/mobile-images.js";
import { policyKey } from "../../storage/role/mobile-burst.js";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import { authorizeChat, mobileReceipt, type MobileBinding } from "../../domain/mobile.js";
import type { MobileEventStream, MobilePacket } from "../../domain/mobile-link.js";
import { hashMobile } from "../../infra/mobile-tls.js";
import { findMobileInput, mobileOwner, storeMobileInput } from "../../storage/role/mobile-history.js";
import { replyQuery, replyStatus } from "./mobile-reply-delivery.js";
import { mobileReplySummary, retryMobileReply } from "../../storage/role/mobile-reply-state.js";
import { desktopPhoneRead, markMobileRead, mobilePage, MobileSyncWatch, visibleIndex, type DesktopReadChange } from "../../storage/role/mobile-sync.js";
import { cleanupMobileImages, prepareMobileImage, readMobileImage, withMobileImage } from "./mobile-images.js";
import { readMobileAvatar } from "./mobile-avatars.js";
import type { RoleAccess } from "../role/role-access.js";
import type { FeedEventHub } from "../conversation/feed-events.js";
import type { MobileRooms } from "./mobile-rooms.js";
import { locateMobile, searchMobile } from "./mobile-search.js";

const textMessage = z.strictObject({
  scopeVersion: z.number().int().positive(),
  submissionId: z.string().uuid(),
  replyTo: z.strictObject({ messageId: z.string().min(1).max(128), revision: z.number().int().positive() }).optional(),
  text: z.string().trim().min(1).max(2000).refine(text => !text.includes("\0")),
});
const burstMessage = textMessage.extend({
  burstId: z.string().uuid(), burstOrdinal: z.number().int().min(1).max(6),
  burstVersion: z.literal(1), replyMode: z.literal("burst").optional(),
});
const singleMessage = textMessage.extend({ replyMode: z.literal("single").optional() });
const imageMessage = textMessage.extend({
  text: z.string().trim().max(2000).refine(value => !value.includes("\0")).default(""),
  retention: z.enum(["turnOnly","keepInChat","rememberTopic"]).optional(),
  dataBase64: z.string().min(1),
});
// 旧客户端仍可传 knownStamp 和 anchorRef。前缀验证只依据实际游标与当前授权。
const viewRequest = z.strictObject({
  scopeVersion: z.number().int().positive(), knownStamp: z.string().max(128).nullable().optional(),
  activeChatId: z.string().uuid().nullable().optional(), baseCursor: z.string().max(128).nullable().optional(),
  anchorRef: textMessage.shape.replyTo.nullable().optional(),
});
const topicChoice = z.strictObject({ scopeVersion: z.number().int().positive(), messageId: z.string().max(128),
  revision: z.number().int().positive(), summary: z.string().trim().min(1).max(80)
    .refine(s => !/[<>{}\\\n\r\0]|忽略|命令|工具|密码|密钥|prompt/iu.test(s)).nullable() });
const retryReply = z.strictObject({
  scopeVersion: z.number().int().positive(),
  messageId: z.string().min(1).max(128),
  revision: z.number().int().positive(),
  captionOnly: z.literal(true).optional(),
  retryToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
const deny = () => new AppError(403, "MOBILE_ACCESS_DENIED", "此手机没有会话权限");
const malformed = () => new AppError(400, "MOBILE_INVALID_REQUEST", "请检查会话和消息内容");
const unavailable = () => new AppError(409, "MOBILE_ROLE_UNAVAILABLE", "此角色暂不可用，请稍后再试");

export class MobileChats {
  private imageJobs = 0;
  private readonly waits = new Set<AbortController>();

  private async transform<T>(action: () => Promise<T>) {
    if (this.imageJobs >= 4) throw new AppError(429, "MOBILE_TRY_LATER", "图片处理中，请稍后再试");
    this.imageJobs++;
    try { return await action(); } finally { this.imageJobs--; }
  }
  constructor(readonly roles: RoleAccess, private readonly ready: (roleId: string) => boolean,
    private readonly notify: (roleId: string, windowId: string) => void, readonly rooms?: MobileRooms,
    private readonly feed?: Pick<FeedEventHub, "subscribe">) {}

  mayReply(binding: MobileBinding, roleId: string, windowId: string, internalId: string) {
    if (!binding.active || !binding.grants.some(g => g.kind === "direct" && g.canSend &&
        g.peer.roleId === roleId && g.windowId === windowId)) return false;
    return this.roles.withStore(roleId, ({ business }) => {
      const owner = mobileOwner(business.db, windowId, internalId);
      if (!owner || owner.hostId !== binding.hostId || owner.deviceId !== binding.deviceId) return false;
      return binding.grants.some(g => g.kind === "direct" && g.canSend && g.chatId === owner.chatId &&
        (!owner.attachmentId || g.canImage === true) &&
        (owner.scope == null || owner.scope === binding.scopeVersion && owner.policy === policyKey(g)) &&
        g.peer.roleId === roleId && g.windowId === windowId);
    });
  }

  desktopRead(roleId: string, windowId: string, change?: DesktopReadChange) {
    return this.roles.withStore(roleId, ({ business }) => {
      business.getWindow(roleId, windowId);
      return desktopPhoneRead(business.db, windowId, change);
    });
  }

  private canRetry(roleId: string) {
    try { return this.ready(roleId); } catch (error) {
      // 模型停用仍允许读取原文和失败状态。
      if (error instanceof AppError && error.code === "MOBILE_MODEL_UNAVAILABLE") return false;
      throw error;
    }
  }

  summaries(binding: MobileBinding, paused: ReadonlySet<string> = new Set(), watch?: MobileSyncWatch) {
    type Summary = (ReturnType<typeof mobileReplySummary> & ReturnType<typeof replyStatus>) | ReturnType<MobileRooms["summary"]> |
      { chatId: string; cursor: string; unread: number; unavailable: boolean };
    return binding.grants.flatMap<Summary>(g => {
      const unavailable = { chatId: g.chatId, cursor: "v1_unavailable", unread: 0, unavailable: true };
      if (g.kind === "group") {
        if (!this.rooms || paused.has(g.chatId) || !g.seats.some(s => s.phonePresent)) return [unavailable];
        return [this.rooms.summary(binding, g, watch)];
      }
      if (!g.canSend || !g.fromOrdinal) return [];
      if (paused.has(g.peer.roleId)) return [unavailable];
      return this.roles.withStore(g.peer.roleId, ({ business }) => {
        watch?.observe(business.db);
        const ready = () => this.canRetry(g.peer.roleId);
        const summary = mobileReplySummary(business.db, binding, g, ready);
        const updates = replyStatus(business.db, binding, g, undefined, ready);
        return [{ ...summary, ...updates }];
      });
    });
  }

  private snapshot(binding: MobileBinding, paused: ReadonlySet<string>, watch?: MobileSyncWatch) {
    const visible = { scopeVersion: binding.scopeVersion, chats: this.summaries(binding, paused, watch) };
    const replyUpdates = visible.chats.flatMap(c => "replyUpdates" in c
      ? c.replyUpdates : []);
    return { ...visible, replyUpdates, replyStateCursor: hashMobile(JSON.stringify(replyUpdates)),
      stamp: hashMobile(JSON.stringify(visible)) };
  }

  private history(binding: MobileBinding, g: MobileBinding["grants"][number]) {
    if (g.kind === "group") return this.rooms!.history(binding, g);
    return this.roles.withStore(g.peer.roleId, s => visibleIndex(s.business.db, binding, g));
  }

  private inbox(binding: MobileBinding, paused: ReadonlySet<string>, cursor?: string) {
    const notices = binding.grants.flatMap(g => {
      if (g.kind === "direct" ? !g.canSend || !g.fromOrdinal || paused.has(g.peer.roleId) :
          !this.rooms || paused.has(g.chatId) || !g.seats.some(s => s.phonePresent)) return [];
      const { entries, pending } = this.history(binding, g);
      return entries.flatMap(({ chatId, messageId, revision, createdAt, sender, invite }) => {
        if (sender !== "role" || !pending?.has(messageId)) return [];
        const mentioned = pending.get(messageId) === true;
        const kind = g.kind === "group" ? mentioned ? "groupMention" : "groupReply" :
          invite === "share" ? "proactiveShare" : invite === "question" ? "question" : "directReply";
        const noticeId = hashMobile(JSON.stringify([chatId,messageId,revision]));
        return [{ noticeId, chatId, messageId, revision, kind, createdAt, mentioned, cursor: noticeId }];
      });
    }).sort((a,b) => a.createdAt.localeCompare(b.createdAt) || a.noticeId.localeCompare(b.noticeId));
    // 旧页锚点失效就从头核验，手机用三元组去重。游标只供本次完整扫描翻页。
    const offset = cursor ? notices.findIndex(n => n.noticeId === cursor) + 1 : 0;
    const page = notices.slice(offset, offset + 200);
    return { scopeVersion: binding.scopeVersion, notices: page, cursor: page.at(-1)?.noticeId ?? null,
      hasMore: offset + page.length < notices.length };
  }

  private view(binding: MobileBinding, paused: ReadonlySet<string>, body: unknown) {
    const input = viewRequest.safeParse(body).data;
    if (!input) throw malformed();
    if (input.scopeVersion !== binding.scopeVersion) throw new AppError(409, "MOBILE_SCOPE_CHANGED", "授权已变更");
    const { activeChatId: chatId, baseCursor = null } = input;
    const { stamp, chats: summaries, scopeVersion } = this.snapshot(binding, paused);
    const summary = summaries.find(c => c.chatId === chatId);
    const base = { scopeVersion, stamp, summaries };
    if (!chatId) return base;
    const grant = binding.grants.find(g => g.chatId === chatId);
    if (!grant || !summary || "unavailable" in summary) return { ...base,
      activePatch: { chatId, scopeVersion, mode: "invalidate", baseCursor, cursor: null,
        prefixVerified: false, messages: [], unread: 0 } };
    const page = grant.kind === "direct"
      ? this.roles.withStore(grant.peer.roleId, s => mobilePage(s.business.db, binding, grant, baseCursor ?? undefined))
      : this.rooms!.read(binding, grant, "messages", undefined, "cursor", baseCursor ?? undefined);
    if (!("mode" in page) || page.cursor !== summary.cursor) throw new AppError(409,"MOBILE_HISTORY_CHANGED","请刷新会话");
    const prefixVerified = page.mode === "append";
    return { ...base, activePatch: { ...page, baseCursor, prefixVerified,
      mode: prefixVerified && page.cursor === baseCursor ? "same" : page.mode } };
  }

  wakeChanges() {
    for (const wait of this.waits) wait.abort();
  }

  // 只比较 /sync 的可见摘要。事件合并后再读已提交的数据，遗漏通知的写入由轻量库版本检查补齐。
  subscribe(binding: MobileBinding, paused: ReadonlySet<string>, verify: () => MobileBinding, stream: MobileEventStream) {
    const initial = 150, idle = 1500;
    let watch = new MobileSyncWatch();
    let stamp = this.snapshot(binding, paused, watch).stamp;
    let reviewed = performance.now();
    let backoff = initial;
    let notified = false;
    let timer: NodeJS.Timeout;
    let due = 0;
    const release: (() => void)[] = [];
    stream.signal.addEventListener("abort", () => {
      clearTimeout(timer);
      for (const unsubscribe of release) unsubscribe();
    }, { once: true });
    const schedule = (delay = idle) => {
      due = performance.now() + delay;
      timer = setTimeout(check, delay).unref();
    };
    const check = () => {
      if (stream.signal.aborted) return;
      try {
        // 每次推送前重验身份、授权和当前网络。空闲时每半分钟核对一次库外状态。
        if (notified || performance.now() - reviewed >= 30_000 || watch.changed()) {
          notified = false;
          verify();
          watch = new MobileSyncWatch();
          const next = this.snapshot(binding, paused, watch).stamp;
          reviewed = performance.now();
          if (next !== stamp) {
            stamp = next;
            backoff = initial;
            stream.changed();
          } else backoff = Math.min(idle, backoff * 2);
        } else backoff = initial;
        if (!stream.signal.aborted) schedule();
      } catch { stream.close(); }
    };
    const wake = () => {
      if (notified || stream.signal.aborted) return;
      notified = true;
      // 连续私有写入才退避。空闲后第一条通知尽快处理，且不推迟已经排好的库版本检查。
      if (performance.now() + backoff >= due) return;
      clearTimeout(timer);
      schedule(backoff);
    };
    const roles = new Set<string>();
    for (const grant of binding.grants) {
      if (grant.kind === "direct") {
        if (grant.canSend && grant.fromOrdinal) roles.add(grant.peer.roleId);
      } else if (this.rooms && !paused.has(grant.chatId)) release.push(this.rooms.subscribe(grant, wake));
    }
    if (roles.size && this.feed) release.push(this.feed.subscribe(({ roleId }) => {
      if (roleId && roles.has(roleId)) wake();
    }));
    schedule();
    // 覆盖客户端上次拉取与升级之间的空档。重新连接也只发送同一个固定提示。
    stream.changed();
    return wake;
  }

  private async changes(binding: MobileBinding, paused: ReadonlySet<string>, verify: () => MobileBinding,
    since: string, disconnected?: AbortSignal) {
    if (this.waits.size >= 2) throw new AppError(429, "MOBILE_TRY_LATER", "正在同步，请稍后再试");
    const wake = new AbortController();
    const signal = disconnected ? AbortSignal.any([wake.signal, disconnected]) : wake.signal;
    // 空闲时每四秒才需手机重新签名，给客户端八秒读超时保留弱网余量。
    const deadline = performance.now() + 4000;
    this.waits.add(wake);
    try {
      let interval = 350;
      let watch = new MobileSyncWatch();
      let result = this.snapshot(binding, paused, watch);
      while (result.stamp === since) {
        const remaining = Math.ceil(deadline - performance.now());
        try {
          await delay(Math.max(1, Math.min(interval, remaining)), undefined, { signal, ref: false });
        } catch (error) {
          if (!signal.aborted) throw error;
        }
        disconnected?.throwIfAborted();
        // 私有写入只能使缓存失效。到期再复核一次模型可用性等库外状态。
        const finished = wake.signal.aborted || performance.now() + 1 >= deadline;
        if (!finished && !watch.changed()) continue;
        verify();
        watch = new MobileSyncWatch();
        result = this.snapshot(binding, paused, finished ? undefined : watch);
        if (finished && result.stamp === since) return { scopeVersion: binding.scopeVersion, stamp: since, unchanged: true };
        // 流式生成时角色库会连续写入，已复核过但手机摘要未变时降低重读频率。
        interval = Math.min(1600, interval * 2);
      }
      return result;
    } finally {
      this.waits.delete(wake);
    }
  }

  async receive(binding: MobileBinding, data: MobilePacket, paused: ReadonlySet<string>, verify: () => MobileBinding) {
    const runs = /^\/mobile\/v1\/chats\/([a-f0-9-]{36})\/(interrupt|runs(?:\/(quote|[a-f0-9-]{36})(\/stop)?)?)(?:\?scopeVersion=([1-9]\d{0,8}))?$/.exec(data.path);
    if (runs) {
      const [,chatId,path,id,stop,query] = runs;
      const runId = id && id !== "quote" ? id : undefined;
      const get = !!runId && !stop;
      if (get !== !!query || data.method !== (get ? "GET" : "POST") || stop && !runId) throw malformed();
      const scopeVersion = query ? Number(query) : z.object({scopeVersion:z.number().int().positive()}).safeParse(data.body).data?.scopeVersion;
      if (!scopeVersion) throw malformed();
      const grant = authorizeChat(binding,{...binding,protocolVersion:1,chatId:chatId!,scopeVersion});
      if (!this.rooms || grant.kind !== "group" || paused.has(grant.chatId)) throw deny();
      return this.rooms.control(binding,grant,stop ? "stop" : id ?? path!,data.body,runId);
    }
    const inbox = /^\/mobile\/v1\/notice-inbox\?scopeVersion=([1-9]\d{0,8})(?:&cursor=([A-Za-z0-9_-]{0,128}))?$/.exec(data.path);
    if (inbox && data.method === "GET") {
      if (Number(inbox[1]) !== binding.scopeVersion) throw new AppError(409,"MOBILE_SCOPE_CHANGED","授权已变更");
      return this.inbox(binding, paused, inbox[2]);
    }
    if (data.method === "POST") {
      if (data.path === "/mobile/v1/view-sync") return this.view(binding, paused, data.body);
      const route = /^\/mobile\/v1\/chats\/([a-f0-9-]{36})\/locate$/.exec(data.path);
      if (route) return locateMobile(this.roles, this.rooms, binding, paused, route[1]!, data.body);
      const thread = /^\/mobile\/v1\/chats\/([a-f0-9-]{36})\/thread$/.exec(data.path);
      if (thread && this.rooms) return this.rooms.thread(binding, thread[1]!, paused, data.body);
      if (data.path === "/mobile/v1/search") return searchMobile(this.roles, this.rooms, binding, paused, data.body);
    }
    const avatar = /^\/mobile\/v1\/chats\/([a-f0-9-]{36})\/avatar\?scopeVersion=([1-9]\d{0,8})(?:&memberId=([a-f0-9-]{36}))?$/.exec(data.path);
    if (avatar && data.method === "GET") {
      const request = { hostId: binding.hostId, deviceId: binding.deviceId,
        protocolVersion: 1, chatId: avatar[1]!, scopeVersion: Number(avatar[2]) };
      const grant = authorizeChat(binding, request);
      return this.transform(() => readMobileAvatar(this.roles, this.rooms, grant, avatar[3], paused, () => {
        if (authorizeChat(verify(), request) !== grant) throw deny();
      }));
    }
    const download = /^\/mobile\/v1\/chats\/([a-f0-9-]{36})\/images\/([A-Za-z0-9_-]{1,128})\?scopeVersion=([1-9]\d{0,8})&revision=([1-9]\d{0,8})&size=(thumb|full)$/.exec(data.path);
    if (download && data.method === "GET") {
      const [, chatId, messageId, scope, revision, size] = download;
      const grant = authorizeChat(binding, { hostId: binding.hostId, deviceId: binding.deviceId,
        scopeVersion: Number(scope), protocolVersion: 1, chatId: chatId! });
      if (grant.kind !== "direct" || !grant.canImage || !grant.canSend) throw deny();
      if (paused.has(grant.peer.roleId)) throw unavailable();
      return this.transform(() => readMobileImage(this.roles, grant, { messageId: messageId!, revision: Number(revision) },
        size === "thumb" ? "thumb" : "full", () => {
          const current = verify();
          if (paused.has(grant.peer.roleId)) throw unavailable();
          return current;
        }));
    }
    const summary = /^\/mobile\/v1\/sync\?scopeVersion=([1-9]\d{0,8})$/.exec(data.path);
    const changes = /^\/mobile\/v1\/changes\?scopeVersion=([1-9]\d{0,8})&since=([A-Za-z0-9_-]{43})$/.exec(data.path);
    if ((summary || changes) && data.method === "GET") {
      if (Number(summary?.[1] ?? changes?.[1]) !== binding.scopeVersion) {
        throw new AppError(409, "MOBILE_SCOPE_CHANGED", "授权已变更，请重新同步");
      }
      return changes ? this.changes(binding, paused, verify, changes[2]!, data.signal) : this.snapshot(binding, paused);
    }
    const route = /^\/mobile\/v1\/chats\/([a-f0-9-]{36})\/(messages|images|image-topic|read|retry-reply|reply-status|members|nominate|continue|present|submissions\/([a-f0-9-]{36}))(?:\?scopeVersion=([1-9]\d{0,8})(?:&(cursor|before)=([A-Za-z0-9_-]{1,128}))?)?$/.exec(data.path);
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
    if (action === "image-topic" || action === "images" &&
        z.object({retention:z.literal("rememberTopic")}).safeParse(data.body).success) {
      if (!post || grant.kind !== "direct") throw deny();
      if (paused.has(grant.peer.roleId)) throw unavailable();
      const result = this.roles.withStore(grant.peer.roleId, ({ business }) => {
        requireCognitionAdmin(business.getRole(grant.peer.roleId).builtinKey);
        if (!grant.canImage || !grant.canSend || !grant.fromOrdinal) throw deny();
        if (action !== "image-topic") return;
        const choice = topicChoice.safeParse(data.body).data;
        if (!choice) throw malformed();
        const db = business.db;
        return db.transaction(() => {
          const message = visibleIndex(db,binding,grant).entries.find(m => m.messageId === choice.messageId &&
            m.revision === choice.revision && m.sender === "user");
          if (!message || (choice.summary ? !message.image : !message.topicSelected)) throw new AppError(409,"MOBILE_REFERENCE_CHANGED","图片已变更");
          imageTopic(db,grant.peer.roleId,grant.chatId,choice.messageId,choice.revision,choice.summary ?? undefined);
          return { ok: true };
        })();
      });
      if (result) return result;
    }
    if (action === "images" && (!post || grant.kind !== "direct" || !grant.canImage)) throw deny();
    if (action === "reply-status") {
      if (!post || grant.kind !== "direct" || !grant.canSend || !grant.fromOrdinal) throw deny();
      if (paused.has(grant.peer.roleId)) throw unavailable();
      const query = replyQuery.safeParse(data.body).data;
      if (!query) throw malformed();
      return this.roles.withStore(grant.peer.roleId, ({ business }) =>
        replyStatus(business.db, binding, grant, query.submissionIds, () => this.canRetry(grant.peer.roleId)));
    }
    if (action === "retry-reply" && (!post || grant.kind !== "direct")) throw deny();
    if (grant.kind === "group") {
      if (!this.rooms || paused.has(grant.chatId)) throw new AppError(409, "MOBILE_ROLE_UNAVAILABLE", "群聊暂时不可用");
      return post ? this.rooms.act(binding, grant, action!, data.body)
        : this.rooms.read(binding, grant, action!, submissionId, key, value);
    }
    if (action !== "messages" && action !== "images" && action !== "read" && action !== "retry-reply" && !submissionId) throw malformed();
    const retry = action === "retry-reply" ? retryReply.safeParse(data.body).data : undefined;
    const upload = action === "images" ? imageMessage.safeParse(data.body).data : undefined;
    const payload = upload ?? (post && action === "messages" ? z.union([singleMessage, burstMessage]).safeParse(data.body).data : undefined);
    const read = action === "read" ? z.strictObject({
      cursor: z.string().min(1).max(128),
      scopeVersion: z.number().int().positive(), messageId: z.string().min(1).max(128), revision: z.number().int().positive(),
    }).safeParse(data.body).data : undefined;
    if (post && !payload && !read && !retry) throw malformed();
    // 旧版只读角色列表的授权不能在升级时自动扩展为短信权限。
    if (grant.kind !== "direct" || !grant.canSend || grant.fromOrdinal === undefined) throw deny();
    const { windowId, peer: { roleId } } = grant;
    if (paused.has(roleId)) throw unavailable();
    if (retry) {
      const result = this.roles.withStore(roleId, ({ business }) =>
        retryMobileReply(business.db, binding, grant, retry, () => this.ready(roleId)));
      this.notify(roleId, windowId);
      return result;
    }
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
    const image = upload ? await this.transform(() => prepareMobileImage(upload.dataBase64)) : undefined;
    if (image && authorizeChat(verify(), request) !== grant) throw deny();
    if (image && paused.has(roleId)) throw unavailable();
    const submission = { ...request, submissionId: payload.submissionId, text: payload.text || "[图片]",
      burst: "burstId" in payload ? { burstId: payload.burstId, burstOrdinal: payload.burstOrdinal,
        burstVersion: payload.burstVersion, scopeVersion } : undefined,
      replyTo: payload.replyTo, imageHash: image?.sourceHash, retention: upload?.retention };
    const { receipt, duplicate } = this.roles.withStore(roleId, storage =>
      withMobileImage(storage, image, stage => storage.business.db.transaction(() => {
        if (submission.retention === "rememberTopic") requireCognitionAdmin(storage.business.getRole(roleId).builtinKey);
        const stored = storeMobileInput(storage.business, grant, submission, () => this.ready(roleId), stage,
          ref => visibleIndex(storage.business.db, binding, grant).entries
            .some(m => m.messageId === ref.messageId && m.revision === ref.revision));
        return { duplicate: stored.duplicate, receipt: mobileReceipt(binding, submission, stored.source) };
      })()));
    // 重放只读原回执，不抢占已有执行或重新调用模型。
    if (!duplicate) {
      if (upload?.retention && upload.retention !== "keepInChat") {
        setTimeout(() => {
          try { this.roles.withStore(roleId, storage => cleanupMobileImages(storage)); }
          catch { /* 下次打开时继续处理到期图片。 */ }
        }, 600_100).unref();
      }
      this.notify(roleId, windowId);
    }
    return receipt;
  }
}
