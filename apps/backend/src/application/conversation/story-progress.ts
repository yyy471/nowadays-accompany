import { StoryChoiceStore } from "../../storage/conversation/story-choice-store.js";
import type Database from "better-sqlite3";
import type { BuiltinSceneGroupKey } from "../../domain/dialogue-preset.js";
import { projectStoryProgress } from "../../domain/story-progress.js";
import { directAudience } from "../../domain/experience-visibility.js";
import { StoryProgressStore } from "../../storage/conversation/story-progress-store.js";
import { CharacterThreadStore } from "../../storage/memory/character-thread-store.js";
import { interactionSources } from "../../storage/memory/interaction-evidence.js";

// 每次续写按当前原件重建。编辑、撤回、异步场景差分及关注线变化不一定推进消息序号。
export function rebuildStoryProgress(db: Database.Database, roleId: string, windowId: string, now: string,
  groups: ReadonlySet<BuiltinSceneGroupKey> = new Set(), uncertain: readonly string[] = [],
  channel: "scene" | "phone" = "scene", hidden?: ReadonlySet<string>) {
  return db.transaction(() => {
    const store = new StoryProgressStore(db,roleId);
    const { lines, generation, changes } = store.source(windowId,groups,uncertain,channel,hidden);
    const threads = new CharacterThreadStore(db,roleId).list("direct",now,false,true).filter(t => t.status === "active");
    const sources = interactionSources(db,roleId,threads.flatMap(t => t.sourceEvidenceIds),directAudience(roleId,windowId,channel));
    const visible = new Set(sources.filter(s => s.scopeKey === "direct").map(s => s.evidenceId));
    const ids = threads.filter(t => t.sourceEvidenceIds.length && t.sourceEvidenceIds.every(id => visible.has(id))).map(t => t.threadId);
    const p = projectStoryProgress(windowId,lines,generation,changes,ids);
    if (channel === "scene") {
      const stored = new StoryChoiceStore(db, roleId).project(windowId, now, p.recentChanges, hidden);
      // 无执行快照的旧消息沿用可见窗口，已结算的问句不能由短窗口复活。
      if (stored.pendingPlayerChoices.length || stored.choiceBoundaries.length ||
          db.prepare("SELECT 1 FROM story_player_choices WHERE role_id=? AND window_id=? LIMIT 1").get(roleId, windowId)) {
        Object.assign(p, stored);
      }
    }
    store.save(p,now);
    return p;
  })();
}
