import type Database from "better-sqlite3";
import { worldbookEntryKey, type WorldbookActivationState } from "../../domain/worldbook.js";

interface RoomActivation {
  seq: number;
  scope: string;
  version: number;
  before: [string, WorldbookActivationState | null][];
}

/** 重演和撤回可能先于原棒封存，没有群聊镜像也能定位原执行。 */
export function invalidateRoomWorldbook(db: Database.Database, roleId: string, roomId: string, seq: number, revision: number) {
  db.transaction(() => {
    const row = db.prepare(`SELECT rowid AS id, json_extract(room_result_json,'$.worldbookActivation') AS activation
      FROM executions WHERE role_id=? AND room_id=? AND room_turn_revision=? AND status='completed'
      AND json_extract(room_result_json,'$.worldbookActivation.seq')=?
      AND json_extract(room_result_json,'$.worldbookActivation.revoked') IS NULL`)
      .get(roleId, roomId, revision, seq) as { id: number; activation: string } | undefined;
    if (!row) return;
    const saved = JSON.parse(row.activation) as RoomActivation;
    db.prepare(`UPDATE executions SET room_result_json=json_set(room_result_json,'$.worldbookActivation.revoked',1)
      WHERE rowid=?`).run(row.id);
    if (!saved.before.length) return;
    // 延迟补偿不能覆盖重演的新版本或此后实际结算的条目。
    const later = new Set(db.prepare(`SELECT json_extract(change.value,'$[0]')
      FROM executions e, json_each(e.room_result_json,'$.worldbookActivation.before') change
      WHERE e.role_id=? AND e.room_id=? AND e.rowid>?
      AND json_extract(e.room_result_json,'$.worldbookActivation.scope')=?
      AND json_extract(e.room_result_json,'$.worldbookActivation.version')=?
      AND json_extract(e.room_result_json,'$.worldbookActivation.revoked') IS NULL`).pluck()
      .all(roleId, roomId, row.id, saved.scope, saved.version));
    const clear = db.prepare(`DELETE FROM worldbook_activation_states
      WHERE role_id=? AND scope_key=? AND entry_version=? AND entry_id=?`);
    const restore = db.prepare(`UPDATE worldbook_activation_states SET last_matched_turn=?,last_injected_turn=?,
      sticky_until_turn=?,cooldown_until_turn=?,delay_until_turn=?,activated_count=?
      WHERE role_id=? AND scope_key=? AND entry_version=? AND entry_id=?`);
    for (const [key, state] of saved.before) {
      if (later.has(key)) continue;
      if (!state) clear.run(roleId, saved.scope, saved.version, key);
      else restore.run(state.lastMatchedTurn, state.lastInjectedTurn, state.stickyUntilTurn, state.cooldownUntilTurn,
        state.delayUntilTurn, state.activatedCount, roleId, saved.scope, saved.version, key);
    }
  })();
}

export type ActivationScope = {kind:"direct"; id:string}
  | {kind:"autonomy"; id:string; logicalTurnId:string}
  | {kind:"room"; id:string; turnId:string; turnSeq:number; channel:"scene" | "phone"; stageId:string | null};

export class WorldbookActivationStore {
  constructor(private readonly db: Database.Database, private readonly roleId:string,
    private readonly scope: ActivationScope, private readonly revision:number) {}

  private get key() {
    const scope = this.scope;
    // 保留旧房间默认同场、无阶段的键。阶段编号只在对应角色自己的库内解释。
    if (scope.kind === "room" && (scope.stageId || scope.channel === "phone")) {
      return "room:" + JSON.stringify([scope.id, scope.channel, scope.stageId]);
    }
    return scope.kind + ":" + scope.id;
  }

  prepare(executionId: string) {
    const scope = this.scope;
    let turn: number;
    let earlierDeliveries: string[] = [];
    if (scope.kind === "autonomy") {
      const prior = this.db.prepare(`SELECT turn_no FROM worldbook_autonomy_turns
        WHERE role_id=? AND scope_key=? AND logical_turn_id=?`).pluck().get(this.roleId,this.key,scope.logicalTurnId);
      turn = Number(prior ?? this.db.prepare(`SELECT coalesce(max(turn_no),0)+1 FROM worldbook_autonomy_turns
        WHERE role_id=? AND scope_key=?`).pluck().get(this.roleId,this.key));
    } else if (scope.kind === "room") {
      const current = this.db.prepare(`SELECT room_turn_revision AS revision, trigger_type AS triggerType FROM executions
        WHERE role_id=? AND room_id=? AND room_turn_id=? AND execution_id=? AND status='running'`)
        .get(this.roleId, scope.id, scope.turnId, executionId) as { revision: number; triggerType: string } | undefined;
      // 补偿投递若被其他镜像阻塞，重演仍从本棒发生前的状态开始。
      if (current && current.revision > 1)
        invalidateRoomWorldbook(this.db, this.roleId, scope.id, scope.turnSeq, current.revision - 1);
      if (current?.triggerType === "tool_result") {
        const rows = this.db.prepare(`SELECT DISTINCT u.revision, u.book_id AS bookId, u.entry_id AS entryId
          FROM executions e JOIN worldbook_usage u ON u.execution_id=e.execution_id AND u.role_id=e.role_id
          WHERE e.role_id=? AND e.room_id=? AND e.room_turn_id=? AND e.room_turn_revision=? AND e.status='completed'
          AND COALESCE(json_extract(e.room_result_json,'$.channel'),'scene')=?
          AND json_extract(e.room_result_json,'$.seat.stageId') IS ?
          AND json_type(e.room_result_json,'$.pendingTask')='object' AND u.status='included'`)
          .all(this.roleId, scope.id, scope.turnId, current.revision, scope.channel, scope.stageId) as Parameters<typeof worldbookEntryKey>[0][];
        earlierDeliveries = rows.map(worldbookEntryKey);
      }
      // 一棒可能有多个已完成的工具执行，只有最终能交付的版本计一次。当前重演永不借用原棒的轮次。
      turn = 1 + Number(this.db.prepare(`SELECT count(DISTINCT room_turn_id) FROM executions
        WHERE role_id=? AND room_id=? AND room_turn_id<>? AND status='completed' AND room_result_json IS NOT NULL
        AND json_extract(room_result_json,'$.pendingTask') IS NULL
        AND json_extract(room_result_json,'$.worldbookActivation.revoked') IS NULL
        AND COALESCE(json_extract(room_result_json,'$.channel'),'scene')=?
        AND json_extract(room_result_json,'$.seat.stageId') IS ?`).pluck()
        .get(this.roleId, scope.id, scope.turnId, scope.channel, scope.stageId));
    } else {
      turn = 1 + Number(this.db.prepare(`SELECT count(*) FROM executions WHERE role_id=? AND window_id=?
        AND decision_round IS NOT NULL AND trigger_type='user_message' AND status='completed'`).pluck().get(this.roleId, scope.id));
    }
    const rows = this.db.prepare(`SELECT entry_id AS id,last_matched_turn AS lastMatchedTurn,last_injected_turn AS lastInjectedTurn,
      sticky_until_turn AS stickyUntilTurn,cooldown_until_turn AS cooldownUntilTurn,delay_until_turn AS delayUntilTurn,
      activated_count AS activatedCount FROM worldbook_activation_states WHERE role_id=? AND scope_key=? AND entry_version=?`)
      .all(this.roleId,this.key,this.revision) as (WorldbookActivationState & {id:string})[];
    return {turn,states:new Map(rows.map(({id,...state}) => [id,state])),earlierDeliveries};
  }

  commit(executionId:string, changes: ReadonlyMap<string,WorldbookActivationState>, now:string,
    previous?: ReadonlyMap<string,WorldbookActivationState>, turn?:number) {
    if (!this.db.inTransaction) {
      this.db.transaction(() => this.commit(executionId,changes,now,previous,turn)).immediate();
      return;
    }
    const scope = this.scope;
    if (scope.kind === "autonomy") {
      // 只在完成事务里推进，失败、并发重放及同一活动的工具续轮均不能多占轮次。
      const next = turn ?? this.prepare(executionId).turn;
      const result = this.db.prepare(`INSERT OR IGNORE INTO worldbook_autonomy_turns
        SELECT ?,?,?,?,?,?,'committed',? WHERE EXISTS (SELECT 1 FROM executions
          WHERE execution_id=? AND role_id=? AND status='completed')`)
        .run(this.roleId,this.key,scope.logicalTurnId,next,this.revision,executionId,now,executionId,this.roleId);
      if (!result.changes) return;
    } else if (scope.kind === "room") {
      // 与本席完成执行同事务留存回滚所需的最小前值。等待中的工具不在此推进或消费粘性轮次。
      const saved: RoomActivation = {
        seq: scope.turnSeq, scope: this.key, version: this.revision,
        before: [...changes.keys()].map(key => [key, previous?.get(key) ?? null]),
      };
      const result = this.db.prepare(`UPDATE executions
        SET room_result_json=json_set(room_result_json,'$.worldbookActivation',json(?))
        WHERE execution_id=? AND role_id=? AND room_id=? AND room_turn_id=? AND status='completed'
        AND room_result_json IS NOT NULL AND json_extract(room_result_json,'$.pendingTask') IS NULL
        AND json_type(room_result_json,'$.worldbookActivation') IS NULL`)
        .run(JSON.stringify(saved), executionId, this.roleId, scope.id, scope.turnId);
      if (!result.changes) return;
    } else if (!this.db.prepare(`SELECT 1 FROM executions WHERE execution_id=? AND role_id=?
      AND status='completed' AND trigger_type='user_message' AND decision_round IS NOT NULL`)
      .get(executionId, this.roleId)) return;
    if (!changes.size) return;
    const upsert = this.db.prepare(`INSERT INTO worldbook_activation_states
      (role_id,scope_key,entry_version,entry_id,last_matched_turn,last_injected_turn,sticky_until_turn,
       cooldown_until_turn,delay_until_turn,activated_count,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(role_id,scope_key,entry_version,entry_id) DO UPDATE SET
      last_matched_turn=excluded.last_matched_turn,last_injected_turn=excluded.last_injected_turn,
      sticky_until_turn=excluded.sticky_until_turn,cooldown_until_turn=excluded.cooldown_until_turn,
      delay_until_turn=excluded.delay_until_turn,activated_count=excluded.activated_count,updated_at=excluded.updated_at`);
    // 同一本库可有多本书复用 entry.id。持久键沿用用量回执的 [revision,bookId,entryId]。
    for (const [id,s] of changes) upsert.run(this.roleId,this.key,this.revision,id,s.lastMatchedTurn,
      s.lastInjectedTurn,s.stickyUntilTurn,s.cooldownUntilTurn,s.delayUntilTurn,s.activatedCount,now);
  }
}
