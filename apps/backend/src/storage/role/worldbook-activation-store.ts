import type Database from "better-sqlite3";
import type { WorldbookActivationState } from "../../domain/worldbook.js";

export type ActivationScope = {kind:"direct" | "room"; id:string};

export class WorldbookActivationStore {
  constructor(private readonly db: Database.Database, private readonly roleId:string,
    private readonly scope: ActivationScope, private readonly revision:number) {}

  private get key() { return this.scope.kind + ":" + this.scope.id; }

  read() {
    // 仅成功的对话执行推进一轮。失败、中断、工具续行及重生成均不另计。
    const predicate = this.scope.kind === "room" ? "room_id=?" : "window_id=? AND decision_round IS NOT NULL";
    const turn = 1 + Number(this.db.prepare(`SELECT count(*) FROM executions WHERE role_id=? AND ${predicate}
      AND trigger_type='user_message' AND status='completed'`).pluck().get(this.roleId,this.scope.id));
    const rows = this.db.prepare(`SELECT entry_id AS id,last_matched_turn AS lastMatchedTurn,last_injected_turn AS lastInjectedTurn,
      sticky_until_turn AS stickyUntilTurn,cooldown_until_turn AS cooldownUntilTurn,delay_until_turn AS delayUntilTurn,
      activated_count AS activatedCount FROM worldbook_activation_states WHERE role_id=? AND scope_key=? AND entry_version=?`)
      .all(this.roleId,this.key,this.revision) as (WorldbookActivationState & {id:string})[];
    return {turn,states:new Map(rows.map(({id,...state}) => [id,state]))};
  }

  commit(executionId:string, changes: ReadonlyMap<string,WorldbookActivationState>, now:string) {
    if (!changes.size || !this.db.prepare(`SELECT 1 FROM executions WHERE execution_id=? AND role_id=?
      AND status='completed' AND trigger_type='user_message' AND (room_id IS NOT NULL OR decision_round IS NOT NULL)`)
      .get(executionId,this.roleId)) return;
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
