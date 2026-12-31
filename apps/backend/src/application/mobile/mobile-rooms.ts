import { MobileRoomRun, runChanged } from "../conversation/mobile-room-run.js";
import { requireCognitionAdmin, type MobileCognitionPolicy, type Destination } from "../../domain/mobile-cognition.js";
import { observationHash } from "../../domain/room-observation.js";
import { invalidateMobileRoom } from "../../storage/conversation/mobile-room-interactions.js";
import type { DirectGrant } from "../../storage/role/mobile-history.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import { authorizeChat, type MobileBinding, type MobileReference } from "../../domain/mobile.js";
import type { MobileRoomScope } from "../../domain/room-turn.js";
import { recordRoomRequest, roomRequest } from "../../storage/conversation/mobile-room-data.js";
import type { RoomStore } from "../../storage/conversation/room-store.js";
import type { MobileSyncWatch } from "../../storage/role/mobile-sync.js";
import type { MobileRoomCommand } from "../conversation/mobile-room-engine.js";
import { type GroupGrant, MobileRoomGrants, permits, roomChanged, roomDenied, roomScope } from "./mobile-room-grants.js";
import { roomHistory, roomPage, roomRead, roomSummary, threadPage } from "./mobile-room-history.js";

const token = z.string().min(1).max(128);
const version = z.number().int().positive();
const ref = z.strictObject({ messageId: token, revision: version });
const request = z.strictObject({ scopeVersion: version, roomVersion: z.number().int().nonnegative() });
const command = request.extend({ submissionId: z.string().uuid() });
const text = command.extend({
  text: z.string().trim().min(1).max(2000).refine(v => !v.includes("\0")),
  replyTo: ref.optional(), mentions: z.array(z.string().uuid()).max(40).default([]),
});
const next = command.extend({ expected: ref.nullable() });
const nominate = next.extend({ memberId: z.string().uuid() });
const present = request.extend({ ...ref.shape, segmentId: token });
const read = ref.extend({ scopeVersion: version, cursor: token });
const threadRequest = z.strictObject({ scopeVersion: version, topicId: token, rootRef: ref, cursor: token.optional() });
const quoteSchema = request.extend({ expected: ref.nullable(), maxTurns: z.number().int().min(1).max(5),
  audienceToken: token });
const confirmSchema = quoteSchema.extend({ quoteId:z.string().uuid(), submissionId:z.string().uuid(),
  maxCalls:z.number().int().min(1).max(5), maxCostMicros:z.number().int().nonnegative(),
  currency:z.enum(["CNY","USD"]), expiresAt:version, confirmed:z.literal(true) });
const interruptSchema = command.extend({ audienceToken:token, activeTurnToken:token,
  action:z.enum(["pause","redirect"]), replyPolicy:z.enum(["hold","useRemainingAllowance","confirmedSingleReply"]),
  text:text.shape.text.optional(), confirmCharge:z.literal(true).optional() });
const malformed = () => new AppError(400, "MOBILE_INVALID_REQUEST", "请检查群聊操作");
const missing = () => new AppError(409, "MOBILE_REFERENCE_CHANGED", "被引用的消息已经失效");

function parse<T>(schema: z.ZodType<T>, input: unknown) {
  const item = schema.safeParse(input);
  if (!item.success) throw malformed();
  return item.data;
}

function reference(item: MobileReference) {
  return { turnId: item.messageId, revision: item.revision };
}

function role(grant: GroupGrant, memberId: string) {
  const member = grant.seats.find(seat => seat.phonePresent && seat.memberId === memberId);
  if (!member) throw roomDenied();
  return member.roleId;
}

function visible(room: RoomStore, binding: MobileBinding, grant: GroupGrant, target: MobileReference) {
  return roomHistory(room, binding, grant).entries.some(m => m.messageId === target.messageId && m.revision === target.revision);
}

function receipt(binding: MobileBinding, grant: GroupGrant, room: RoomStore, scope: MobileRoomScope,
    submissionId: string, digest?: string) {
  const row = roomRequest(room, scope, submissionId);
  if (!row) return;
  if (!permits(grant, row.operation)) throw roomDenied();
  if (digest && (digest !== row.requestHash || scope.action !== row.operation))
    throw new AppError(409, "MOBILE_SUBMISSION_CONFLICT", "该编号已用于不同群聊操作");
  const base = { chatId: grant.chatId, submissionId, status: "accepted" as const };
  if (row.operation !== "send") return { ...base, operation: row.operation };
  const entry = roomHistory(room, binding, grant).entries.find(m => m.sender === "user" && m.messageId === row.turnId);
  if (!entry) {
    if (digest) throw missing();
    return;
  }
  return { ...base, messageId: entry.messageId };
}

export class MobileRooms extends MobileRoomGrants {
  private readonly runs = new Map<string,MobileRoomRun>();
  private completedByUser(scope: MobileRoomScope) {
    for (const prior of this.runs.values()) {
      if (prior.state === "waitingForUser" && prior.matches(scope)) prior.state = "completed";
    }
  }

  disconnect() {
    for (const run of this.runs.values()) {
      if (run.active) this.rooms.stopRun(run);
      if (run.state === "quoted") run.state = "cancelled";
    }
  }

  control(binding: MobileBinding, grant: GroupGrant, action:string, input:unknown, runId?:string) {
    const room = this.rooms.mobileStore(grant.roomId);
    if (action === "interrupt") {
      if (!grant.canSend) throw roomDenied();
      const data = parse(interruptSchema,input);
      if (data.audienceToken !== grant.audienceVersion ||
          (data.action === "pause" ? data.text || data.replyPolicy !== "hold" : !data.text) ||
          data.replyPolicy === "confirmedSingleReply" && !data.confirmCharge) throw malformed();
      const scope = roomScope(binding,grant,"send");
      const digest = createHash("sha256").update(JSON.stringify(data)).digest("hex");
      const original = receipt(binding,grant,room,scope,data.submissionId,digest);
      if (original) return original;
      const messageId = this.rooms.interruptMobile(scope,data.roomVersion,data.activeTurnToken,
        data.action,data.replyPolicy,data.text,(store,turn) => recordRoomRequest(store,scope,data.submissionId,digest,turn.turnId));
      return { status:"accepted",chatId:grant.chatId,submissionId:data.submissionId,messageId };
    }
    if (!grant.canContinue) throw roomDenied();
    const scope = roomScope(binding,grant,"continue");
    for (const [id,run] of this.runs) {
      if (run.expired && run.active) {
        this.rooms.stopRun(run, "expired");
      }
      if (Date.now() > run.expiresAt + 60000) this.runs.delete(id);
    }
    if (runId) {
      const run = this.runs.get(runId);
      if (!run || !run.matches(scope) || !run.submissionId) throw runChanged();
      if (action === "stop") {
        parse(z.strictObject({scopeVersion:version}),input);
        if (run.active) this.rooms.stopRun(run);
      } else run.touch();
      return run.publicState();
    }
    if (action === "quote") {
      const data = parse(quoteSchema,input);
      const state = roomSummary(room,binding,grant).room;
      if (data.roomVersion !== state.version || data.audienceToken !== grant.audienceVersion ||
          !["idle","awaiting","interrupted"].includes(state.status) ||
          JSON.stringify(data.expected) !== JSON.stringify(state.expected)) throw roomChanged();
      const price = this.rooms.mobilePrice(grant.roomId);
      if (!price) return { available:false, maxCalls:0, reason:"MOBILE_PRICE_UNAVAILABLE" };
      const run = new MobileRoomRun(scope,data.roomVersion,data.expected,data.maxTurns,price);
      this.runs.set(run.runId,run);
      return { available:true, ...run.publicState() };
    }
    const data = parse(confirmSchema,input);
    const run = [...this.runs.values()].find(r => r.quoteId === data.quoteId && r.matches(scope));
    if (!run || run.roomVersion !== data.roomVersion || data.audienceToken !== grant.audienceVersion ||
        data.expiresAt !== run.expiresAt || data.maxCalls !== run.maxCalls || data.maxTurns !== run.maxCalls ||
        data.currency !== run.price.currency || data.maxCostMicros !== run.maxCalls*run.price.cost ||
        JSON.stringify(run.expected) !== JSON.stringify(data.expected)) throw runChanged();
    if (run.submissionId === data.submissionId) return run.publicState();
    if (run.state !== "quoted" || [...this.runs.values()].some(r => r.submissionId === data.submissionId)) throw runChanged();
    run.touch();
    if (run.state !== "quoted") throw runChanged();
    run.state = "authorized";
    run.check(this.rooms.mobilePrice(grant.roomId));
    run.submissionId = data.submissionId;
    try {
      this.rooms.mobileCommand(scope,{kind:"continue",expectedVersion:run.roomVersion,
        expected:run.expected ? reference(run.expected) : null},{
        replay: store => { if (roomRequest(store,scope,data.submissionId)) throw runChanged(); return undefined; },
        validate: store => { if (run.expected && !visible(store,binding,grant,run.expected)) throw missing(); },
        record: store => recordRoomRequest(store,scope,data.submissionId,run.quoteId),
      },run);
      this.completedByUser(scope);
    } catch (error) { run.state = "cancelled"; throw error; }
    return run.publicState();
  }

  invalidate(grant: GroupGrant) {
    for (const run of this.runs.values()) if (run.scope.chatId === grant.chatId && run.active) this.rooms.stopRun(run);
    try { invalidateMobileRoom(this.rooms.mobileStore(grant.roomId), grant.chatId); }
    catch { /* 房间删除或不可用时，密文授权已先失效。 */ }
  }

  private witnessed(binding: MobileBinding, group: GroupGrant, roleId: string, turnId: string, revision: number) {
    if (this.refresh(group) !== group || !group.seats.some(s => s.roleId === roleId && s.phonePresent)) return;
    const room = this.rooms.mobileStore(group.roomId);
    const turn = room.find(turnId);
    if (!turn?.mobile || turn.witnesses.length || !turn.mobileWitnesses?.includes(roleId) ||
        !this.history(binding, group).entries.some(e => e.messageId === turnId && e.revision === revision)) return;
    const proof = room.db.prepare(`SELECT 1 FROM room_mobile_cognition c JOIN room_mobile_witnesses w USING(turn_id)
      WHERE c.chat_id=? AND c.room_generation=? AND c.grant_id=? AND c.audience_version=? AND c.turn_id=?
      AND c.revision=? AND w.role_id=? AND c.source_hash=? AND EXISTS(SELECT 1 FROM json_each(c.original_witness_set) WHERE value=?)`)
      .get(group.chatId, group.generation!, group.chatId, group.audienceVersion!, turnId, revision, roleId, observationHash(turn), roleId);
    if (proof) return { room, turn };
  }

  candidates(binding: MobileBinding, grant: DirectGrant, p: MobileCognitionPolicy, builtinKey?: string | null) {
    requireCognitionAdmin(builtinKey);
    const roleId = grant.peer.roleId;
    const items = binding.grants.flatMap(group => {
      if (group.kind !== "group" || this.refresh(group) !== group ||
          !group.seats.some(seat => seat.roleId === roleId && seat.phonePresent)) return [];
      const room = this.rooms.mobileStore(group.roomId);
      const rows = room.db.prepare(`SELECT c.turn_id,c.revision FROM room_mobile_cognition c
        JOIN room_mobile_witnesses w USING(turn_id)
        WHERE c.chat_id=? AND c.audience_version=? AND w.role_id=?
          AND NOT EXISTS(SELECT 1 FROM room_mobile_exports x WHERE x.turn_id=c.turn_id
            AND x.revision=c.revision AND x.role_id=w.role_id AND x.grant_id=?)
        ORDER BY c.seq DESC`).all(group.chatId, group.audienceVersion, roleId, p.grantId) as
        { turn_id: string; revision: number }[];
      const candidates = [];
      for (const row of rows) {
        const source = this.witnessed(binding, group, roleId, row.turn_id, row.revision);
        if (!source || !(Date.parse(source.turn.createdAt) >= p.validFrom)) continue;
        const { turn } = source;
        candidates.push({ roomChatId: group.chatId, title: group.title, turnId: turn.turnId,
          revision: turn.revision, speaker: turn.name, text: turn.content, createdAt: turn.createdAt });
        if (candidates.length === 24) break;
      }
      return candidates;
    });
    return { items: items.sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 24) };
  }

  approve(binding: MobileBinding, grant: DirectGrant, p: MobileCognitionPolicy,
      input: { roomChatId: string; turnId: string; revision: number }, builtinKey: string | null | undefined, now = Date.now()) {
    requireCognitionAdmin(builtinKey);
    const group = binding.grants.find(g => g.chatId === input.roomChatId);
    if (group?.kind !== "group") throw roomDenied();
    const source = this.witnessed(binding, group, grant.peer.roleId, input.turnId, input.revision);
    if (!source || !(Date.parse(source.turn.createdAt) >= p.validFrom)) throw roomDenied();
    // V9 没有独立批准时间列。在不透明的导出键前记录毫秒时间，旧哈希按插入顺序兼容。
    const { turnId, revision } = input, roleId = grant.peer.roleId;
    const id = now + ":" + createHash("sha256").update(JSON.stringify([turnId, revision, roleId, p.grantId])).digest("hex");
    source.room.db.prepare(`INSERT INTO room_mobile_exports SELECT ?,?,?,?,? WHERE NOT EXISTS(
      SELECT 1 FROM room_mobile_exports WHERE turn_id=? AND role_id=? AND grant_id=? AND revision=?)`)
      .run(id, turnId, roleId, p.grantId, revision, turnId, roleId, p.grantId, revision);
    return { ok: true };
  }

  evidence(binding: MobileBinding, grant: DirectGrant, p: MobileCognitionPolicy, dest: Destination,
      builtinKey?: string | null) {
    if (!p.sources.includes("mobileRoom") || dest === "concernTracking") return [];
    requireCognitionAdmin(builtinKey);
    return binding.grants.flatMap(g => {
      if (g.kind !== "group") return [];
      const rows = this.rooms.mobileStore(g.roomId).db.prepare(`SELECT turn_id,revision,
          CASE WHEN instr(export_id,':')>0 THEN CAST(export_id AS INTEGER) END AS approved_at
        FROM room_mobile_exports WHERE grant_id=? AND role_id=? ORDER BY approved_at DESC,rowid DESC`)
        .all(p.grantId, grant.peer.roleId) as { turn_id: string; revision: number; approved_at: number | null }[];
      // 见证、原件修订、分类与遗忘记录都须在最终限量之前核对。
      return rows.flatMap(row => {
        const source = this.witnessed(binding, g, grant.peer.roleId, row.turn_id, row.revision);
        return source ? [{ source: "mobileRoom" as const, ref: row.turn_id, revision: String(row.revision),
          speaker: source.turn.kind === "user" ? "user" as const : "role" as const,
          // 只保存与接收者的相对身份，不带出群成员名字和内部编号。
          ...(source.turn.kind !== "user" && source.turn.speakerRoleId !== grant.peer.roleId && { otherMember: true as const }),
          approvedAt: row.approved_at ?? Date.parse(source.turn.createdAt),
          at: Date.parse(source.turn.createdAt), text: source.turn.content }] : [];
      });
    });
  }

  subscribe(grant: GroupGrant, listener: () => void) {
    return this.rooms.subscribe(grant.roomId, listener);
  }

  avatar(grant: GroupGrant, memberId?: string) {
    if (!grant.seats.some(s => s.phonePresent)) throw roomDenied();
    const room = this.rooms.mobileStore(grant.roomId);
    if (!memberId) {
      const { avatarId } = room.info;
      return avatarId ? { version: avatarId, read: () => this.rooms.avatar(grant.roomId, avatarId) } : undefined;
    }
    // 群内只展示该席位的形象，不能借群成员编号去读角色在单聊里换上的服饰。
    const roleId = role(grant, memberId);
    const state = room.read();
    const seat = state.seats.find(s => s.roleId === roleId);
    if (!seat?.present || (state.channelOnly?.[roleId] ?? "phone") !== "phone" ||
        !this.rooms.mobileMemberExists(roleId)) throw roomDenied();
    const assetId = seat.homeAssetId ?? seat.assetId;
    return assetId ? { roleId, assetId } : undefined;
  }

  history(binding: MobileBinding, grant: GroupGrant) {
    return roomHistory(this.rooms.mobileStore(grant.roomId), binding, grant);
  }

  thread(binding: MobileBinding, chatId: string, paused: ReadonlySet<string>, body: unknown) {
    const request = parse(threadRequest, body);
    const grant = authorizeChat(binding, { ...binding, protocolVersion: 1, scopeVersion: request.scopeVersion, chatId });
    if (grant.kind !== "group" || paused.has(chatId) || !grant.seats.some(s => s.phonePresent)) throw roomDenied();
    return threadPage(this.history(binding, grant), grant.chatId, binding.scopeVersion,
      request.topicId, request.rootRef, request.cursor);
  }

  summary(binding: MobileBinding, grant: GroupGrant, watch?: MobileSyncWatch) {
    const room = this.rooms.mobileStore(grant.roomId);
    watch?.observe(room.db);
    return roomSummary(room, binding, grant);
  }

  read(binding: MobileBinding, grant: GroupGrant, action: string, submissionId?: string, key?: string, value?: string) {
    const room = this.rooms.mobileStore(grant.roomId);
    if (action === "messages")
      return roomPage(room, binding, grant, key === "cursor" ? value : undefined, key === "before" ? value : undefined);
    if (action === "members") return { chatId: grant.chatId, scopeVersion: binding.scopeVersion,
      members: grant.seats.filter(s => s.phonePresent).map(({ memberId, name }) => ({ memberId, name })) };
    if (!submissionId) throw malformed();
    const original = receipt(binding, grant, room, roomScope(binding, grant, "send"), submissionId);
    return original ? { found: true, receipt: original } : { found: false };
  }

  act(binding: MobileBinding, grant: GroupGrant, action: string, input: unknown) {
    const room = this.rooms.mobileStore(grant.roomId);
    if (action === "read") return roomRead(room, binding, grant, parse(read, input));
    if (action === "present") {
      if (!grant.canContinue) throw roomDenied();
      const target = parse(present, input);
      if (!visible(room, binding, grant, target)) throw missing();
      return { ok: true, advanced: this.rooms.mobilePresented(roomScope(binding, grant, "continue"),
        target.messageId, target.revision, target.segmentId, target.roomVersion) };
    }
    let change: MobileRoomCommand;
    let id: string;
    if (action === "messages") {
      const payload = parse(text, input);
      id = payload.submissionId;
      change = { kind: "send", text: payload.text, expectedVersion: payload.roomVersion,
        mentions: payload.mentions.map(m => role(grant, m)),
        ...(payload.replyTo && { replyTo: reference(payload.replyTo) }) };
    } else if (action === "nominate" || action === "continue") {
      const payload = action === "nominate" ? parse(nominate, input) : parse(next, input);
      id = payload.submissionId;
      const check = { expectedVersion: payload.roomVersion, expected: payload.expected ? reference(payload.expected) : null };
      change = "memberId" in payload && typeof payload.memberId === "string"
        ? { kind: "nominate", ...check, roleId: role(grant, payload.memberId) }
        : { kind: "continue", ...check };
    } else throw malformed();
    if (!permits(grant, change.kind)) throw roomDenied();
    const scope = roomScope(binding, grant, change.kind);
    const digest = createHash("sha256").update(JSON.stringify(change)).digest("hex");
    const accepted = (store: RoomStore) => receipt(binding, grant, store, scope, id, digest);
    // 查重、核对原文、房间状态变更与写回执位于同一事务中。重试不再唤醒调度。
    const result = this.rooms.mobileCommand(scope, change, {
      replay: accepted,
      validate: store => {
        const target = change.kind === "send" ? change.replyTo : change.expected;
        if (target && !visible(store, binding, grant, { messageId: target.turnId, revision: target.revision })) throw missing();
      },
      record: (store, turn) => {
        recordRoomRequest(store, scope, id, digest, turn?.turnId);
        const saved = accepted(store);
        if (!saved) throw roomChanged();
        return saved;
      },
    });
    this.completedByUser(scope);
    return result;
  }
}
