import type Database from "better-sqlite3";

/** 与真实来信共享提交边界。上一次请求的幂等重放不调用这里。 */
export function cancelQueuedStory(db:Database.Database,roleId:string,windowId:string,now:string) {
  return db.prepare(`UPDATE story_continue_intents SET status='superseded',error_code='NEW_MESSAGE',updated_at=?
    WHERE role_id=? AND window_id=? AND status IN ('pending','paused')`).run(now,roleId,windowId).changes;
}
