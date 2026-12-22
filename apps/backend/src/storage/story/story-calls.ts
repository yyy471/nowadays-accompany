import type Database from "better-sqlite3";
import type { ModelUsage } from "../../domain/model.js";
import type { StoryCosts, StoryModel, StoryPurpose } from "../../domain/story.js";

/** 独立计量，不把故事的 token、费用或执行记录塞入角色账本。 */
export class StoryCalls {
  constructor(private readonly app: Database.Database) {}

  start(id: string, owner: string, volume: number, purpose: StoryPurpose, automatic: boolean, model: StoryModel, now: string): void {
    this.app.prepare(`INSERT INTO story_calls(call_id,owner_id,volume,purpose,automatic,resource_id,model,started,status)
      VALUES(?,?,?,?,?,?,?,?,'running')`)
      .run(id, owner, volume, purpose, Number(automatic), model.resourceId, model.modelName, now);
  }
  settle(id: string, result: {
    status: "succeeded" | "failed" | "cancelled"; firstMs: number | null; elapsedMs: number;
    usage: ModelUsage | null; estimatedUsd: number | null; now: string;
  }): void {
    this.app.prepare(`UPDATE story_calls SET status=?,first_ms=?,elapsed_ms=?,usage_json=?,actual_usd=?,estimated_usd=?,settled=?
      WHERE call_id=? AND status='running'`).run(result.status, result.firstMs, result.elapsedMs,
      JSON.stringify(result.usage), result.usage?.costUsd ?? null, result.estimatedUsd, result.now, id);
  }

  attempted(id: string): boolean {
    return !!this.app.prepare("SELECT 1 FROM story_calls WHERE call_id=?").get(id);
  }

  costs(owner: string, volume: number): StoryCosts {
    return this.app.prepare(`SELECT count(*) AS requests,
      count(*) FILTER(WHERE purpose IN ('scene','cover','portrait','proof')) AS images,
      count(*) FILTER(WHERE automatic=1 AND volume=?) AS automatic,
      coalesce(sum(json_extract(usage_json,'$.inputTokens')),0) AS input,
      coalesce(sum(json_extract(usage_json,'$.outputTokens')),0) AS output,
      sum(actual_usd) AS actualUsd, sum(estimated_usd) AS estimatedUsd,
      count(*) FILTER(WHERE actual_usd IS NULL AND estimated_usd IS NULL) AS unknown
      FROM story_calls WHERE owner_id=?`).get(volume, owner) as StoryCosts;
  }
}
