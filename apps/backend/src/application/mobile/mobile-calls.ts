import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import { authorizeChat, type MobileBinding } from "../../domain/mobile.js";
import type { MobilePacket } from "../../domain/mobile-link.js";
import type { CallRecord, CallSegment, LiveTransport } from "../../domain/mobile-live.js";
import { callOwner } from "../../storage/core/mobile-live-store.js";
import type { DirectGrant } from "../../storage/role/mobile-history.js";
import type { RoleAccess } from "../role/role-access.js";
import { MobileLiveCall } from "./mobile-live-call.js";
import { liveContext, savedCallText } from "./mobile-live-context.js";
import { liveBusy, liveDenied, liveUnavailable, liveUnconfirmed, MobileLiveSettings } from "./mobile-live-settings.js";

const token = z.string().uuid();
const version = z.strictObject({ scopeVersion: z.number().int().positive() });
const target = version.extend({ chatId: token });
const start = target.extend({ callId: token, offer: z.string().min(1).max(48_000), remember: z.boolean(),
  captions: z.boolean(), recall: z.boolean().optional(), consentLimitSeconds: z.number().int().min(30).max(3600) });
const heartbeat = version.extend({ media: z.enum(["connecting", "connected", "disconnected"]) });
const memory = version.extend({ segmentIds: z.array(token).max(80) });
const malformed = () => new AppError(400, "MOBILE_INVALID_REQUEST", "请检查通话请求");
const missing = () => new AppError(404, "MOBILE_CALL_NOT_FOUND", "找不到本次通话");
const conflict = () => new AppError(409, "MOBILE_CALL_CONFLICT", "本次通话编号或记忆选择与已登记的内容不符");
const expired = () => new AppError(409, "MOBILE_CALL_MEMORY_UNAVAILABLE", "本次没有可保存的片段");
const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

interface Pending {
  record: CallRecord;
  segments: CallSegment[];
  timer: ReturnType<typeof setTimeout>;
  expires: number;
}

interface Dependencies {
  roles: RoleAccess;
  transport: LiveTransport;
  ready: (roleId: string) => boolean;
  afterCall?: (roleId: string) => void;
  timeZone?: string | undefined;
}

function ownerOf(binding: MobileBinding, grant: DirectGrant) {
  return callOwner(binding, grant.chatId, grant.peer.roleId, grant.windowId);
}

function match(binding: MobileBinding, owner: string) {
  return binding.grants.find((g): g is DirectGrant =>
    g.kind === "direct" && !!g.canCall && g.canSend && ownerOf(binding, g) === owner);
}

function granted(binding: MobileBinding, paused: ReadonlySet<string>, scopeVersion: number, chatId: string) {
  const g = authorizeChat(binding, { ...binding, protocolVersion: 1, scopeVersion, chatId });
  if (g.kind !== "direct" || !g.canCall || !g.canSend || !g.fromOrdinal) throw liveDenied();
  if (paused.has(g.peer.roleId)) throw new AppError(409, "MOBILE_ROLE_UNAVAILABLE", "角色暂时不可用");
  return g;
}

export class MobileCalls {
  private active: MobileLiveCall | undefined;
  private readonly pending = new Map<string, Pending>();
  private authorized: (owner: string) => boolean = () => false;
  private readonly store;
  private readonly now;

  constructor(readonly settings: MobileLiveSettings, private readonly deps: Dependencies) {
    this.store = settings.store;
    this.now = settings.now;
  }

  bind(check: (owner: string) => boolean) { this.authorized = check; }
  owns(binding: MobileBinding, owner: string) { return match(binding, owner); }
  talking(roleId: string) { return this.active?.roleId === roleId; }
  context(owner: string) { return this.authorized(owner) && this.store.options().enabled ? savedCallText(this.store, owner) : ""; }
  notes(requestedPage = 1) {
    const pageSize = 30;
    const pages = Math.max(1, Math.ceil(this.store.noteCount / pageSize));
    const page = Math.min(requestedPage, pages);
    return { page, pages, notes: this.store.notes(undefined, pageSize, (page - 1) * pageSize) };
  }
  forget(callId: string) { this.store.forget(callId); }

  private attach(record: CallRecord, roleId: string, key: string, captions: boolean) {
    const allowed = () => {
      try { return this.authorized(record.owner) && this.deps.ready(roleId); }
      catch { return false; }
    };
    const call = new MobileLiveCall(record, roleId, key, captions, {
      now: this.now, transport: this.deps.transport, authorized: allowed,
      saveRemote: id => this.store.rememberRemote(record, id),
      save: state => this.store.update(state),
      finish: (state, segments) => {
        this.active = undefined;
        try {
          this.store.update(state);
          if (segments.length && state.memory === "available") {
            const expires = this.now() + 600_000;
            const timer = setTimeout(() => this.drop(state.callId), 600_000);
            timer.unref();
            this.pending.set(state.callId, { record: state, segments, timer, expires });
          }
        } catch { /* 占位未能落为终态时继续锁定，重启后按原会话核对。 */ }
        if (roleId) {
          try { this.deps.afterCall?.(roleId); } catch { /* 角色删除或正在关闭时不补发。 */ }
        }
      },
    });
    this.active = call;
    return call;
  }

  // 建会已登记但主机异常退出时，不允许借恢复流程创建新会话。
  recover() {
    if (this.active) return;
    const record = this.store.current();
    if (!record || record.status === "unconfirmed") return;
    const id = this.store.remote(record);
    if (id) {
      try { this.attach(record, "", this.settings.key(), false).recover(id); return; }
      catch { /* 无可用密钥时只保留未结算提示。 */ }
    }
    this.store.update({ ...record, status: "unconfirmed", finishedAt: this.now(), code: "MOBILE_CALL_UNCONFIRMED",
      memory: record.memory === "pending" ? "incomplete" : record.memory });
  }

  private drop(id: string) {
    const item = this.pending.get(id);
    if (!item) return;
    clearTimeout(item.timer);
    this.pending.delete(id);
  }

  changed(binding?: MobileBinding) {
    for (const [id, item] of this.pending) if (!binding || !match(binding, item.record.owner)) this.drop(id);
    if (this.active && (!binding || !match(binding, this.active.record.owner))) this.active.revoke();
  }

  end(callId: string) {
    if (this.active?.record.callId !== callId) throw missing();
    this.active.end();
  }

  async close() {
    const call = this.active;
    this.changed();
    if (!call) return;
    // 桌面宿主允许后端约五秒退出，预留时间写入未结算记录并关闭数据库。
    const finish = setTimeout(() => call.unknown(), 3000);
    try { await call.done; } finally { clearTimeout(finish); }
  }

  private present(binding: MobileBinding, grant: DirectGrant, record: CallRecord, check = false) {
    const now = this.now();
    const open = this.pending.get(record.callId);
    if (open && now >= open.expires) this.drop(record.callId);
    const segments = this.pending.get(record.callId)?.segments;
    const elapsed = record.connectedAt === undefined ? 0 : Math.max(0, (record.finishedAt ?? now) - record.connectedAt);
    return {
      scopeVersion: binding.scopeVersion, chatId: grant.chatId, callId: record.callId, status: record.status,
      limitSeconds: record.limitSeconds, elapsedSeconds: Math.floor(elapsed / 1000),
      usageSeconds: record.usageSeconds, usageFinal: record.usageFinal, reviewed: record.reviewedAt !== undefined,
      memory: record.memory === "available" && !segments ? "expired" : record.memory,
      ...(record.code && { code: record.code }), ...(segments && { segments }),
      ...(!check && this.active?.record.callId === record.callId && this.active.extra()),
    };
  }

  private check(binding: MobileBinding, grant: DirectGrant) {
    const state = this.settings.status();
    const last = this.store.last(ownerOf(binding, grant));
    return {
      scopeVersion: binding.scopeVersion, chatId: grant.chatId,
      enabled: state.enabled && state.credential === "stored" && this.deps.ready(grant.peer.roleId),
      supportsRecall: true,
      limitSeconds: state.limitSeconds, remainingSeconds: state.remainingSeconds,
      busy: !!state.current && state.current.status !== "unconfirmed", blocked: state.current?.status === "unconfirmed",
      ...(last && { last: this.present(binding, grant, last, true) }),
    };
  }

  private create(binding: MobileBinding, grant: DirectGrant, input: z.infer<typeof start>) {
    const owner = ownerOf(binding, grant);
    const { callId, offer, remember, captions } = input;
    // 旧版及未勾选时保持原始摘要。不能通过重放改变这次通话的外发范围。
    const hash = digest([owner, offer, remember, captions, input.consentLimitSeconds, ...(input.recall ? [true] : [])]);
    const previous = this.store.find(callId);
    if (previous) {
      if (previous.owner !== owner) throw liveDenied();
      if (previous.digest !== hash && previous.digest !== "cancelled") throw conflict();
      return this.present(binding, grant, previous);
    }
    const roleId = grant.peer.roleId;
    if (!this.deps.ready(roleId)) throw new AppError(409, "MOBILE_ROLE_STOPPED", "请先在电脑恢复角色活动");
    if (!this.authorized(owner) || !this.store.options().enabled) throw liveUnavailable();
    const key = this.settings.key();
    const now = this.now();
    const context = () => liveContext(this.deps.roles, this.store, binding, grant, now, this.deps.timeZone, input.recall);
    const { instructions, revision } = context();
    // 在第一次出站前持久登记占位。即使请求响应丢失和主机重启，也不再次建会。
    const record = this.store.transaction(() => {
      const opts = this.store.options();
      if (!opts.enabled) throw liveUnavailable();
      const active = this.store.current();
      if (active?.status === "unconfirmed") throw liveUnconfirmed();
      if (active || this.active) throw liveBusy();
      const limitSeconds = Math.min(input.consentLimitSeconds, opts.limitSeconds, this.store.remaining(now, opts));
      if (limitSeconds < 30) throw new AppError(409, "MOBILE_CALL_LIMIT", "最近 24 小时的语音额度不足");
      const entry: CallRecord = { callId, owner, digest: hash, registered: now, limitSeconds, status: "dialing",
        usageSeconds: 0, usageFinal: false, memory: remember ? "pending" : "off" };
      this.store.insert(entry);
      return entry;
    });
    void this.attach(record, roleId, key, captions).create(offer, instructions, () => {
      const live = context();
      return instructions === live.instructions && revision === live.revision;
    });
    return this.present(binding, grant, record);
  }

  private remember(record: CallRecord, grant: DirectGrant, ids: string[]) {
    const hash = digest(ids);
    if (record.memoryDigest) {
      if (record.memoryDigest !== hash) throw conflict();
      return record;
    }
    const pending = this.pending.get(record.callId);
    if (record.status !== "ended" || record.memory !== "available" || !pending || this.now() >= pending.expires) throw expired();
    const rows = pending.segments.filter(line => ids.includes(line.id));
    if (rows.length !== ids.length || rows.some((line, i) => line.id !== ids[i])) throw conflict();
    const update: CallRecord = { ...record, memory: ids.length ? "saved" : "discarded", memoryDigest: hash };
    this.store.transaction(() => {
      if (rows.length) this.store.archive(record, grant.peer.roleId, rows);
      this.store.update(update);
    });
    this.drop(record.callId);
    return update;
  }

  receive(binding: MobileBinding, packet: MobilePacket, paused: ReadonlySet<string>) {
    const { method, path, body } = packet;
    const check = /^\/mobile\/v1\/calls\?scopeVersion=([1-9]\d{0,8})&chatId=([a-f0-9-]{36})$/.exec(path);
    if (check && method === "GET") return this.check(binding, granted(binding, paused, Number(check[1]), check[2]!));
    if (path === "/mobile/v1/calls" && method === "POST") {
      const data = start.safeParse(body).data;
      if (!data) throw malformed();
      return this.create(binding, granted(binding, paused, data.scopeVersion, data.chatId), data);
    }
    const route = /^\/mobile\/v1\/calls\/([a-f0-9-]{36})(?:\?scopeVersion=([1-9]\d{0,8})|\/(heartbeat|memory|end))$/.exec(path);
    if (!route || !token.safeParse(route[1]).success || (route[2] ? method !== "GET" : method !== "POST")) throw malformed();
    const callId = route[1]!, op = route[3];
    const scope = route[2] ? Number(route[2]) : z.object(version.shape).safeParse(body).data?.scopeVersion;
    if (!scope) throw malformed();
    if (binding.scopeVersion !== scope) throw new AppError(409, "MOBILE_SCOPE_CHANGED", "授权已变更，请重新同步");
    const ending = op === "end" ? target.safeParse(body).data : undefined;
    if (op === "end" && !ending) throw malformed();
    let record = this.store.find(callId);
    if (!record) {
      if (!ending) throw missing();
      // 结束可能先于迟到的拨号抵达。登记取消编号，阻止其随后扣费。
      const grant = granted(binding, paused, scope, ending.chatId);
      record = { callId, registered: this.now(), owner: ownerOf(binding, grant), digest: "cancelled",
        status: "failed", finishedAt: this.now(), memory: "off", limitSeconds: this.store.options().limitSeconds,
        usageSeconds: 0, usageFinal: true, code: "MOBILE_CALL_CANCELLED" };
      this.store.insert(record);
    }
    const source = match(binding, record.owner);
    if (!source || ending && ending.chatId !== source.chatId) throw liveDenied();
    const grant = granted(binding, paused, scope, source.chatId);
    const call = this.active?.record.callId === callId ? this.active : undefined;
    if (op === "heartbeat") {
      const data = heartbeat.safeParse(body).data;
      if (!data) throw malformed();
      call?.heartbeat(data.media);
    } else if (ending) call?.end();
    else if (op === "memory") {
      const data = memory.safeParse(body).data;
      if (!data) throw malformed();
      record = this.remember(record, grant, data.segmentIds);
    }
    return this.present(binding, grant, call?.record ?? record);
  }
}
