import type Database from "better-sqlite3";
import { choiceCoreObjects, classifyUserChoiceResolution, playerQuestions, revisedChoice, type ChoiceStatus } from "../../domain/story-progress.js";
import { VISIBLE_HISTORY_MESSAGE_SQL } from "../memory/evidence.js";
import { DESKTOP_MODEL_MESSAGE_SQL } from "../role/desktop-model-message.js";

interface Choice {
  id: string;
  text: string;
  sequence: number;
  status: ChoiceStatus;
  evidence: string | null;
}
interface Source { messageId: string; sequence: number; sender: "user" | "assistant"; content: string; roleName: string }

/** 正式消息为原件。正常提交只处理新轮，撤改时在同一事务按可见原件重放。 */
export class StoryChoiceStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) {}

  private choices(windowId: string): Choice[] {
    // 老版本可能已索引只读回答，复用缓存也要重新核对原件。
    return this.db.prepare(`SELECT c.choice_id AS id, c.question AS text, c.source_sequence AS sequence, c.status, c.evidence
      FROM story_player_choices c JOIN messages m ON m.message_id=c.source_message_id AND m.window_id=c.window_id
      WHERE c.role_id=? AND c.window_id=? AND c.status IN ('open','deferred','declined')
        AND ${VISIBLE_HISTORY_MESSAGE_SQL} AND ${DESKTOP_MODEL_MESSAGE_SQL}
        AND m.status='completed' AND m.channel='scene' AND m.sender='assistant'
        AND instr(m.content,c.question)>0 ORDER BY c.source_sequence,c.rowid`).all(this.roleId, windowId) as Choice[];
  }

  private apply(windowId: string, lines: Source[], now?: string) {
    // 回拨时仅在内存里重放。未来的回答不应提前结算旧问题，已发生的拒绝也不能消失。
    const choices = now === undefined ? [] : this.choices(windowId);
    const update = now === undefined ? null : this.db.prepare(`UPDATE story_player_choices SET status=?, evidence_message_id=?, evidence=?, updated_at=?
      WHERE role_id=? AND window_id=? AND choice_id=?`);
    const insert = now === undefined ? null : this.db.prepare(`INSERT INTO story_player_choices
      (choice_id,role_id,window_id,source_message_id,source_sequence,question,status,updated_at)
      VALUES (?,?,?,?,?,?,'open',?) ON CONFLICT(choice_id) DO UPDATE SET status='open',
        evidence_message_id=NULL,evidence=NULL,question=excluded.question,updated_at=excluded.updated_at`);
    for (const line of lines) {
      if (line.sender === "assistant") {
        for (const [index, text] of playerQuestions(line.content, line.roleName).entries()) {
          // 重问不代表玩家撤回拒绝。延后事项仅由重新提及唤回，不转成已决定。
          const existing = choices.find(c => c.text === text);
          if (existing) {
            if (existing.status === "deferred") {
              existing.status = "open";
              update?.run("open", line.messageId, "重提，仍未获准", now, this.roleId, windowId, existing.id);
            }
            continue;
          }
          const id = line.messageId + ":" + index;
          insert?.run(id, this.roleId, windowId, line.messageId, line.sequence, text, now);
          choices.push({ id, text, sequence: line.sequence, status: "open", evidence: null });
        }
      } else {
        const revision = revisedChoice(choices, line.content);
        const active = revision ? choices : choices.filter(c => c.status === "open" || c.status === "deferred");
        for (const hit of revision ? [revision] : classifyUserChoiceResolution(active, line.content, line.sequence)) {
          const target = active[hit.index]!;
          target.status = hit.status;
          target.evidence = hit.evidence;
          update?.run(hit.status, line.messageId, hit.evidence, now, this.roleId, windowId, target.id);
        }
      }
    }
    return choices;
  }

  commit(windowId: string, executionId: string, now: string) {
    if (!this.initialized(windowId)) {
      this.rebuild(windowId, now);
      // 首次回建已重放所有已完成的剧情执行；若本轮已入库完成，避免重复 apply 误将刚提出的新问题判为已答。
      if (this.db.prepare(`SELECT 1 FROM executions WHERE execution_id=? AND trigger_type='user_message'
          AND dialogue_mode='story' AND status='completed'`).get(executionId)) return;
    }
    const lines = this.db.prepare(`SELECT m.message_id AS messageId, m.sender, m.sequence, m.content, r.display_name AS roleName
      FROM messages m JOIN windows w ON w.window_id=m.window_id JOIN roles r ON r.role_id=w.role_id
      WHERE m.window_id=? AND m.channel='scene' AND ${VISIBLE_HISTORY_MESSAGE_SQL} AND ${DESKTOP_MODEL_MESSAGE_SQL} AND
        ((m.sender='user' AND m.processed_by_execution_id=?) OR
         (m.sender='assistant' AND m.status='completed' AND m.execution_id=?)) ORDER BY sequence`)
      .all(windowId, executionId, executionId) as Source[];
    this.apply(windowId, lines, now);
  }

  // 每个连接、每个窗口只回建一次。临时标记和原件事务一起回滚，重开可修复旧版不完整索引。
  private initialized(windowId: string) {
    this.db.exec("CREATE TEMP TABLE IF NOT EXISTS rebuilt_choices(role_id TEXT,window_id TEXT,PRIMARY KEY(role_id,window_id))");
    return !!this.db.prepare("SELECT 1 FROM temp.rebuilt_choices WHERE role_id=? AND window_id=?").get(this.roleId,windowId);
  }

  private sources(windowId: string, hidden?: ReadonlySet<string>) {
    return this.db.prepare(`SELECT m.message_id AS messageId, m.sender, m.sequence, m.content, r.display_name AS roleName
        FROM messages m JOIN windows w ON w.window_id=m.window_id JOIN roles r ON r.role_id=w.role_id
        JOIN executions e ON e.execution_id=coalesce(m.processed_by_execution_id,m.execution_id)
        WHERE w.role_id=? AND m.window_id=? AND m.channel='scene' AND ${VISIBLE_HISTORY_MESSAGE_SQL} AND ${DESKTOP_MODEL_MESSAGE_SQL}
          AND e.trigger_type='user_message' AND e.dialogue_mode='story' AND e.status='completed'
          AND m.message_id NOT IN (SELECT value FROM json_each(?))
          AND (m.sender='user' OR m.status='completed') ORDER BY m.sequence`)
      .all(this.roleId, windowId, JSON.stringify([...(hidden ?? [])])) as Source[];
  }

  rebuild(windowId: string, now: string) {
    this.db.transaction(() => {
      this.db.prepare(`UPDATE story_player_choices SET status='invalidated',evidence_message_id=NULL,evidence=NULL,updated_at=?
        WHERE role_id=? AND window_id=?`).run(now, this.roleId, windowId);
      this.apply(windowId, this.sources(windowId), now);
      if (!this.initialized(windowId)) this.db.prepare("INSERT INTO temp.rebuilt_choices VALUES(?,?)").run(this.roleId,windowId);
    })();
  }

  project(windowId: string, now: string, recent: readonly string[], hidden?: ReadonlySet<string>) {
    if (!hidden?.size && !this.initialized(windowId)) this.rebuild(windowId, now);
    const rows = hidden?.size
      ? this.apply(windowId, this.sources(windowId, hidden)).filter(c => ["open","deferred","declined"].includes(c.status))
      : this.choices(windowId);
    const pending = rows.filter(c => c.status === "open").reverse();
    const boundaries = rows.filter(c => c.status !== "open").reverse();
    const focus = recent.join("\n");
    const relevant = (c: Choice) => choiceCoreObjects(c.text).some(object => focus.includes(object));
    for (const candidates of [pending, boundaries]) candidates.sort((a, b) => Number(relevant(b)) - Number(relevant(a)));
    return {
      pendingPlayerChoices: pending.slice(0, 2).map(c => c.text),
      choiceBoundaries: boundaries.slice(0, 2).map(c => [c.text, c.evidence]),
    };
  }
}
