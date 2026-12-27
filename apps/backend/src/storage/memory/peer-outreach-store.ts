import type Database from "better-sqlite3";
import { PeerMemoryStore } from "./peer-memory-store.js";
import { AppError } from "../../domain/errors.js";

export interface Outreach {
  reason: "plan" | "reconnect";
  basis: string;
}

/** 只存机会、会话指针及作者明确留给计划的作品长度，不另抄一份私聊内容。 */
export class PeerOutreachStore {
  constructor(private readonly db: Database.Database, private readonly owner: string) {}

  get(wakeId: string, peerId: string) {
    return this.db.prepare(`SELECT reason,basis FROM peer_outreach
      WHERE role_id=? AND wake_id=? AND peer_id=?`).get(this.owner,wakeId,peerId) as Outreach | undefined;
  }

  offered(peerId: string, item: Outreach) {
    return !!this.db.prepare(`SELECT 1 FROM peer_outreach WHERE role_id=? AND peer_id=? AND reason=? AND basis=?`)
      .get(this.owner,peerId,item.reason,item.basis);
  }

  register(wakeId: string, peerId: string, item: Outreach) {
    this.db.prepare(`INSERT INTO peer_outreach(wake_id,role_id,peer_id,reason,basis) VALUES (?,?,?,?,?)`)
      .run(wakeId,this.owner,peerId,item.reason,item.basis);
  }

  attach(wakeId: string, peerId: string, sessionId: string, chars: number) {
    const updated = this.db.prepare(`UPDATE peer_outreach SET session_id=?,preparation_chars=?
      WHERE role_id=? AND peer_id=? AND wake_id=? AND session_id IS NULL AND (reason='plan' OR ?=0)`)
      .run(sessionId,chars,this.owner,peerId,wakeId,chars);
    if (!updated.changes) throw new AppError(409,"ROLE_CONTACT_UNAVAILABLE","本次联系机会已失效");
  }

  usedSession(sessionId: string) {
    return !!this.db.prepare("SELECT 1 FROM peer_outreach WHERE role_id=? AND session_id=?").get(this.owner,sessionId);
  }

  planForSession(sessionId: string, peerId: string) {
    return this.db.prepare(`SELECT basis FROM peer_outreach
      WHERE session_id=? AND role_id=? AND peer_id=? AND reason='plan'`).pluck()
      .get(sessionId,this.owner,peerId) as string | undefined;
  }

  /** 只允许作者重用亲自准备的部分。即使正文相邻，也不能把私信正文、接收者的回复带进另一场合。 */
  preparations(planId: string, memory: PeerMemoryStore) {
    const rows = this.db.prepare(`SELECT e.evidence_id AS id, o.preparation_chars AS chars, o.peer_id AS peerId
      FROM peer_outreach o JOIN role_exchange_sessions s ON s.sessionId=o.session_id
      JOIN role_exchange_turns t ON t.sessionId=s.sessionId AND t.turnIndex=1 AND t.speakerRoleId=o.role_id
      JOIN evidence_records e ON e.source_kind='role_exchange' AND e.role_id=o.role_id AND e.source_id=t.exchangeId
      WHERE o.role_id=? AND o.reason='plan' AND o.basis=? AND o.preparation_chars>0
        AND s.initiatorRoleId=o.role_id AND s.targetRoleId=o.peer_id AND s.status='completed' AND s.mirrorPending=0
      ORDER BY t.createdAt DESC LIMIT 3`).all(this.owner,planId) as { id:string; chars:number; peerId:string }[];
    if (!rows.length) return [];
    const sources = memory.sources(rows.map(r => r.id));
    return rows.flatMap(r => {
      const s = sources.get(r.id);
      if (!s || s.actorId !== this.owner || s.witnessIds.length !== 2 || !s.witnessIds.includes(r.peerId) ||
          s.text.at(-r.chars-1) !== "\n") return [];
      return [{ source:s, text:s.text.slice(-r.chars) }];
    });
  }
}
