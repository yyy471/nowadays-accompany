import { DESKTOP_MODEL_MESSAGE_SQL } from "../../storage/role/mobile-history.js";
import { LIVE_MESSAGE_SQL } from "../../storage/memory/experience-reference-store.js";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import { isAdminSeat } from "../../domain/admin-seat.js";
import { memoryQueryTokens } from "../../domain/memory-query-tokens.js";
import type { AppStore } from "../../storage/core/app-store.js";
import { AutonomyStore } from "../../storage/conversation/autonomy-store.js";
import { localDateFromIso, SPOKEN_REPLY_SQL, upsertEvidence } from "../../storage/memory/evidence.js";
import { MemoryStore } from "../../storage/memory/memory-store.js";
import { PeerOutreachStore } from "../../storage/memory/peer-outreach-store.js";
import type { RoleAccess } from "../role/role-access.js";
import { isContactWake, PeerContacts, type PeerAvailability, type PeerClaim } from "./peer-contact.js";

export interface ExchangeSession {
  sessionId: string; initiatorRoleId: string; targetRoleId: string;
  initiatorName: string; targetName: string; topic: string;
  status: "active" | "completed" | "failed" | "cancelled";
  maxTurns: number; turnCount: number; startedAt: string; endedAt: string | null; reason: string | null;
}
interface ExchangeTurn {
  sessionId: string; turnIndex: number; exchangeId: string; speakerRoleId: string;
  speakerName: string; content: string; createdAt: string;
}
const columns = "sessionId, initiatorRoleId, targetRoleId, initiatorName, targetName, topic, status, maxTurns, turnCount, startedAt, endedAt, reason";
const wakePrefix = "role-exchange:";
export function exchangeWake(wakeId?: string | null) {
  if (!wakeId?.startsWith(wakePrefix) || isContactWake(wakeId)) return null;
  const [, sessionId, index] = wakeId.split(":");
  return sessionId && index ? { sessionId, after: Number(index) } : null;
}

function assertParticipant(session:ExchangeSession,roleId:string) {
  if (roleId!==session.initiatorRoleId && roleId!==session.targetRoleId)
    throw new AppError(404,"ROLE_EXCHANGE_NOT_FOUND","会话不存在");
}

function nextSpeaker(s: ExchangeSession) {
  return s.turnCount % 2 ? s.targetRoleId : s.initiatorRoleId;
}
function turns(db: Database.Database, id: string) {
  return db.prepare("SELECT * FROM role_exchange_turns WHERE sessionId=? ORDER BY turnIndex").all(id) as ExchangeTurn[];
}
function summary(db: Database.Database, id: string) {
  const s = db.prepare(`SELECT ${columns} FROM role_exchange_sessions WHERE sessionId=?`).get(id) as ExchangeSession | undefined;
  if (!s) throw new AppError(404, "ROLE_EXCHANGE_NOT_FOUND", "会话不存在");
  return s;
}

export class RoleExchangeService {
  private feedChange: ((roleId: string) => void) | null = null;
  readonly contacts: PeerContacts;

  constructor(private readonly app: AppStore, private readonly access: RoleAccess,
    private readonly now: () => Date, private readonly canStart: (id: string) => boolean,
    private readonly wakeChanged: (id: string) => void, private readonly memoryChanged: (id: string) => void,
    available: PeerAvailability, private readonly timeZone?: string, private readonly onExchange?: (session: ExchangeSession) => void) {
    this.contacts = new PeerContacts(app, access, now, available, timeZone);
  }

  /** 应用装配完成后再注入状态流广播；扩展宿主等构造期依赖无需传入此回调。 */
  setFeedChangeListener(listener: ((roleId: string) => void) | null): void {
    this.feedChange = listener;
  }

  private notifyFeed(roleId: string): void {
    try {
      this.feedChange?.(roleId);
    } catch {
      // 广播失败不得影响会话落库与镜像。
    }
  }

  private withDb<T>(roleId: string, fn: (db: Database.Database) => T) {
    return this.access.withStore(roleId, s => fn(s.business.db));
  }

  start(initiatorRoleId: string, targetRoleId: string, topic: string, opening: string, maxTurns = 6, autonomousExecutionId?:string) {
    if (!isAdminSeat(this.access.requireReady(initiatorRoleId).builtinKey)) throw new AppError(403, "ROLE_EXCHANGE_INITIATOR", "仅主角色可以发起会话");
    if (initiatorRoleId === targetRoleId || !topic.trim() || !opening.trim() || !Number.isInteger(maxTurns) || maxTurns < 2 || maxTurns > 12)
      throw new AppError(400, "ROLE_EXCHANGE_ARGUMENTS", "请指定另一角色、话题、开场白及 2 至 12 的整数轮数");
    // 主动分享不是新的玩家指令。两次真实来信之间，不把自己的分享或上一场互聊再当成开场依据。
    if (autonomousExecutionId) this.withDb(initiatorRoleId,db => {
      const loop = db.prepare(`WITH latest AS (
        SELECT coalesce(max(m.created_at),'') AS at FROM messages m JOIN windows w USING(window_id)
        WHERE w.role_id=? AND w.source<>'nowadays-autonomy' AND m.sender='user' AND ${LIVE_MESSAGE_SQL}
      ) SELECT 1 FROM role_exchange_sessions,latest WHERE initiatorRoleId=? AND startedAt>=latest.at
        UNION ALL SELECT 1 FROM proactive_share_candidates,latest WHERE role_id=? AND status IN ('pending','delivered')
          AND (execution_id=? OR created_at>=latest.at) LIMIT 1`)
        .get(initiatorRoleId,initiatorRoleId,initiatorRoleId,autonomousExecutionId);
      if (loop) throw new AppError(409,"ROLE_EXCHANGE_FEEDBACK_LOOP","等待新的用户来信后再发起互聊");
    });
    return this.create(initiatorRoleId, targetRoleId, topic, opening, maxTurns);
  }

  openContact(roleId: string, wakeId: string, claim: PeerClaim, topic: string, content: string, preparation?: string) {
    if (!topic.trim() || topic.length > 120 || !content.trim() || content.length > 2000)
      throw new AppError(400, "ROLE_EXCHANGE_ARGUMENTS", "请提供简短的话题和一段开场白");
    const {peerId,context} = this.contacts.opening(roleId, wakeId, claim.executionId, claim.shown);
    const draft = preparation?.trim();
    if (preparation !== undefined && (context.purpose !== "plan" || !draft || draft.length > 400 ||
        /[\p{Cc}<>]/u.test(draft.replace(/\r?\n/gu,""))))
      throw new AppError(400,"ROLE_EXCHANGE_ARGUMENTS","只有筹备时可附上自己的材料");
    const opening = draft ? content.trim() + "\n" + draft : content;
    if (opening.length > 2000) throw new AppError(400,"ROLE_EXCHANGE_ARGUMENTS","含材料的发言过长");
    return this.create(roleId,peerId,topic,opening,6,context.purpose ? {wakeId,chars:draft?.length ?? 0} : undefined);
  }

  private create(initiatorRoleId: string, targetRoleId: string, topic: string, opening: string, maxTurns: number,
      outreach?: {wakeId:string; chars:number}) {
    const name = (id: string) => this.access.withStore(id, s => s.business.getRole(id).displayName);
    const startedAt = this.now().toISOString();
    const s: ExchangeSession = { sessionId: randomUUID(), initiatorRoleId, targetRoleId, initiatorName: name(initiatorRoleId),
      targetName: name(targetRoleId), topic: topic.trim(), status: "active", maxTurns, turnCount: 1, startedAt, endedAt: null, reason: null };
    return this.commit(s, this.turn(s, initiatorRoleId, opening, startedAt),outreach);
  }

  reply(roleId: string, sessionId: string, after: number, content: string, endConversation: boolean, claim?: PeerClaim) {
    const s = this.current(roleId, sessionId);
    if (after !== s.turnCount || s.status !== "active" || nextSpeaker(s) !== roleId)
      throw new AppError(409, "ROLE_EXCHANGE_TURN_CLOSED", "该发言轮次已结束");
    if (!content.trim()) throw new AppError(400, "ROLE_EXCHANGE_EMPTY", "发言不能为空");
    if (this.isPeerSession(s)) {
      if (!claim) throw new AppError(403, "ROLE_CONTACT_UNAVAILABLE", "仅限本次私聊");
      if (content.length > 2000) throw new AppError(400, "ROLE_EXCHANGE_ARGUMENTS", "一次只发一段简短的话");
      const peerId = roleId === s.initiatorRoleId ? s.targetRoleId : s.initiatorRoleId;
      this.withDb(roleId, db => {
        const now = this.now().toISOString();
        this.contacts.assertClaim(db, roleId, `${wakePrefix}${sessionId}:${after}`, claim.executionId, now);
        this.contacts.context(db, roleId, peerId, now, {shown:claim.shown,session:s});
      });
    }
    s.turnCount++;
    const now = this.now().toISOString();
    if (endConversation || s.turnCount === s.maxTurns) {
      s.status = "completed";
      s.endedAt = now;
    }
    return this.commit(s, this.turn(s, roleId, content, now));
  }

  private current(roleId: string, sessionId: string) {
    const local = this.withDb(roleId, db => summary(db, sessionId));
    assertParticipant(local,roleId);
    if (local.initiatorRoleId===roleId) return local;
    const original = this.withDb(local.initiatorRoleId,db => summary(db,sessionId));
    assertParticipant(original,roleId);
    return original;
  }

  private isPeerSession(session: ExchangeSession) {
    return !isAdminSeat(this.app.getRoleIndex(session.initiatorRoleId)?.builtinKey ?? null);
  }

  recallContext(roleId: string, sessionId: string, turn?: { after: number; executionId: string }) {
    return this.withDb(roleId, db => {
      const session = summary(db, sessionId);
      assertParticipant(session,roleId);
      const peerId = roleId === session.initiatorRoleId ? session.targetRoleId : session.initiatorRoleId;
      if (this.isPeerSession(session)) {
        const now = this.now().toISOString();
        if (turn) {
          if (turn.after !== session.turnCount || session.status !== "active" || nextSpeaker(session) !== roleId)
            throw new AppError(409, "ROLE_EXCHANGE_TURN_CLOSED", "该发言轮次已结束");
          this.contacts.assertClaim(db, roleId, `${wakePrefix}${sessionId}:${turn.after}`, turn.executionId, now);
        }
        const context = this.contacts.context(db, roleId, peerId, now, {session});
        const history = turns(db, sessionId).map(t => ({speaker: t.speakerRoleId === roleId ? "本人" : "对方", content: t.content}));
        return { query: "", spoken: [], peerId, peer: { ...context,
          dialogue: JSON.stringify({ topic: session.topic, turn: session.turnCount, limit: session.maxTurns, history }) } };
      }
      const last = db.prepare("SELECT content FROM role_exchange_turns WHERE sessionId=? ORDER BY turnIndex DESC LIMIT 1")
        .get(sessionId) as {content: string};
      const topic = session.topic.slice(0, 180) + " " + last.content.slice(0, 240);
      const peer = roleId === session.initiatorRoleId ? session.targetName : session.initiatorName;
      const terms = memoryQueryTokens(topic, "auto").filter(term => term.length >= 2);
      // 仅检索自己在本机直接窗口实际发表的回复，避免把用户私下原话带进互聊。
      const recent = db.prepare(`SELECT m.created_at AS at, substr(m.content,1,2000) AS text FROM messages m
        JOIN windows w USING(window_id) WHERE w.role_id=? AND w.source='nowadays' AND ${LIVE_MESSAGE_SQL} AND ${DESKTOP_MODEL_MESSAGE_SQL} AND m.is_opening=0 AND ${SPOKEN_REPLY_SQL}
        ORDER BY m.created_at DESC,m.rowid DESC LIMIT 32`).all(roleId) as {at: string; text: string}[];
      const spoken = recent.flatMap(row => {
        const text = row.text.toLowerCase();
        const hits = terms.filter(term => text.includes(term));
        if (!hits.length) return [];
        const start = Math.max(0, text.indexOf(hits[0]!) - 80);
        return [{at: row.at, excerpt: row.text.slice(start, start + 400), score: hits.length}];
      }).sort((a,b) => b.score - a.score).slice(0,3).map(({at,excerpt}) => ({at,excerpt}));
      return { query: peer + " " + topic, spoken, peerId };
    });
  }

  private turn(s: ExchangeSession, id: string, content: string, createdAt: string): ExchangeTurn {
    return { sessionId: s.sessionId, turnIndex: s.turnCount, exchangeId: randomUUID(), speakerRoleId: id,
      speakerName: id === s.initiatorRoleId ? s.initiatorName : s.targetName, content: content.trim(), createdAt };
  }

  private commit(s: ExchangeSession, turn?: ExchangeTurn, outreach?: {wakeId:string; chars:number}) {
    if (s.status === "active") {
      const id = nextSpeaker(s);
      const budget = this.withDb(id, db => new AutonomyStore(db, id, this.timeZone).getBudget(this.now().toISOString()));
      const required = this.isPeerSession(s) ? 2 : 1;
      const reason = !this.canStart(id) ? "ROLE_STOPPED" :
        !budget.unlimited && budget.dailyLimit - budget.usedPoints < required ? "AUTONOMY_BUDGET_EXHAUSTED" : null;
      if (reason) Object.assign(s, { status: "cancelled", reason, endedAt: this.now().toISOString() });
    }
    // 发起方保存决策及待同步标志。另一侧、证据和轮次唤醒可按相同编号安全重放。
    this.withDb(s.initiatorRoleId, db => db.transaction(() => {
      this.persist(db, s.initiatorRoleId, s, turn ? [turn] : []);
      if (outreach) new PeerOutreachStore(db,s.initiatorRoleId).attach(outreach.wakeId,s.targetRoleId,s.sessionId,outreach.chars);
      db.prepare("UPDATE role_exchange_sessions SET mirrorPending=1 WHERE sessionId=?").run(s.sessionId);
    }).immediate());
    this.mirror(s);
    return s;
  }

  private mirror(s: ExchangeSession) {
    this.withDb(s.initiatorRoleId, db => {
      const history = turns(db, s.sessionId);
      this.withDb(s.targetRoleId, peer => peer.transaction(() => this.persist(peer, s.targetRoleId, s, history)).immediate());
      db.prepare("UPDATE role_exchange_sessions SET mirrorPending=0 WHERE sessionId=?").run(s.sessionId);
    });
    this.onExchange?.(s);
    // 每次提交都广播：会话开始时、每轮发言入库后，以及 completed/failed/cancelled 收尾。
    this.notifyFeed(s.initiatorRoleId);
    this.notifyFeed(s.targetRoleId);
    if (s.status === "active") this.wakeChanged(nextSpeaker(s));
    if (s.status === "completed") {
      this.memoryChanged(s.initiatorRoleId);
      this.memoryChanged(s.targetRoleId);
    }
  }

  private persist(db: Database.Database, id: string, s: ExchangeSession, incoming: ExchangeTurn[]) {
    const now = this.now().toISOString();
    assertParticipant(s,id);
    if (incoming.some(t => t.sessionId!==s.sessionId || ![s.initiatorRoleId,s.targetRoleId].includes(t.speakerRoleId)))
      throw new AppError(409,"ROLE_EXCHANGE_SOURCE_INVALID","互聊发言来源不符");
    const previous = db.prepare("SELECT status FROM role_exchange_sessions WHERE sessionId=?").get(s.sessionId) as {status: string} | undefined;
    db.prepare(`INSERT INTO role_exchange_sessions (${columns})
      VALUES (@sessionId,@initiatorRoleId,@targetRoleId,@initiatorName,@targetName,@topic,@status,@maxTurns,@turnCount,@startedAt,@endedAt,@reason)
      ON CONFLICT(sessionId) DO UPDATE SET status=excluded.status, turnCount=excluded.turnCount, endedAt=excluded.endedAt, reason=excluded.reason`).run(s);
    for (const t of incoming) {
      db.prepare(`INSERT INTO role_exchange_turns(sessionId,turnIndex,exchangeId,speakerRoleId,speakerName,content,createdAt)
        VALUES (@sessionId,@turnIndex,@exchangeId,@speakerRoleId,@speakerName,@content,@createdAt) ON CONFLICT(sessionId,turnIndex) DO NOTHING`).run(t);
      upsertEvidence(db, { roleId: id, sourceKind: "role_exchange", sourceId: t.exchangeId, sourceStatus: "completed",
        occurredAt: t.createdAt, localDate: localDateFromIso(t.createdAt, this.timeZone), windowId: null, taskId: null, executionId: null }, now);
    }
    if (s.status === "active" && nextSpeaker(s) === id) {
      const wakeId = `${wakePrefix}${s.sessionId}:${s.turnCount}`;
      if (!db.prepare("SELECT 1 FROM autonomy_wakes WHERE wake_id=?").get(wakeId)) {
        const history = turns(db, s.sessionId);
        new AutonomyStore(db, id, this.timeZone).createWake({ wakeId, kind: "scheduled", scheduledAt: now, now,
          intent: this.isPeerSession(s) ? "考虑是否回应熟人的私聊。" :
            `角色间对话。话题：${s.topic}。参与者：${s.initiatorName}、${s.targetName}。最多 ${s.maxTurns} 轮。使用 role_chat_reply 发言，可设置 endConversation 提前结束。转述只代表发言者的说法，不能当作玩家本人表示。以下是按轮次存证的发言：\n${JSON.stringify(history)}` });
      }
    } else if (s.status !== "active") {
      db.prepare(`UPDATE autonomy_wakes SET status='cancelled', completed_at=?, updated_at=?, last_error_code=?
        WHERE wake_id GLOB ? AND status='pending'`).run(now, now, s.reason, `${wakePrefix}${s.sessionId}:*`);
      if (s.status === "completed" && previous?.status !== "completed")
        new MemoryStore(db).enqueueTrigger({ roleId: id, kind: "idle", now });
    }
  }

  finishUnanswered(roleId: string, wakeId: string | null, reason: string) {
    const bound = exchangeWake(wakeId);
    if (!bound) return false;
    const s = this.current(roleId, bound.sessionId);
    if (s.status === "active" && s.turnCount === bound.after && nextSpeaker(s) === roleId) {
      s.status = ["ROLE_STOPPED","AUTONOMY_BUDGET_EXHAUSTED","ROLE_EXCHANGE_DECLINED","ROLE_CONTACT_UNAVAILABLE"].includes(reason)
        ? "cancelled" : "failed";
      s.reason = reason;
      s.endedAt = this.now().toISOString();
      this.commit(s);
      return true;
    }
    return false;
  }

  stop(roleId: string) {
    const active = this.withDb(roleId, db => db.prepare(`SELECT ${columns} FROM role_exchange_sessions WHERE status='active'`).all() as ExchangeSession[]);
    for (const local of active) {
      const s = this.current(roleId, local.sessionId);
      if (s.status === "active") this.commit({ ...s, status: "cancelled", reason: "ROLE_STOPPED", endedAt: this.now().toISOString() });
      else this.mirror(s);
    }
  }

  recover(roleId: string) {
    const pending = this.withDb(roleId, db => db.prepare(`SELECT ${columns} FROM role_exchange_sessions WHERE mirrorPending=1`).all() as ExchangeSession[]);
    for (const s of pending) this.mirror(s);
  }

  list(limit: number, offset: number, from: string | null = null, to: string | null = null) {
    const items = new Map<string, ExchangeSession>();
    for (const role of this.app.listRoleIndexes().filter(r => r.initStatus === "ready")) {
      const rows = this.withDb(role.roleId, db => db.prepare(`SELECT ${columns} FROM role_exchange_sessions WHERE
        (@from IS NULL OR startedAt >= @from) AND (@to IS NULL OR startedAt <= @to)
        ORDER BY startedAt DESC, sessionId DESC LIMIT @count`).all({ from, to, count: limit + offset }) as ExchangeSession[]);
      for (const s of rows) if (s.initiatorRoleId === role.roleId || !items.has(s.sessionId)) items.set(s.sessionId, s);
    }
    return [...items.values()].sort((a,b) => b.startedAt.localeCompare(a.startedAt) || b.sessionId.localeCompare(a.sessionId)).slice(offset, offset + limit);
  }

  detail(sessionId: string) {
    for (const role of this.app.listRoleIndexes().filter(r => r.initStatus === "ready")) {
      const detail = this.withDb(role.roleId, db => db.prepare("SELECT 1 FROM role_exchange_sessions WHERE sessionId=?").get(sessionId)
        ? { ...summary(db, sessionId), turns: turns(db, sessionId) } : null);
      if (detail) return detail;
    }
    throw new AppError(404, "ROLE_EXCHANGE_NOT_FOUND", "会话不存在");
  }
}
