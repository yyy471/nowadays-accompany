/**
 * DL-210 窗口级场景账本仓储。
 *
 * `window_scene_states` 保存每窗口最新合并后的账本与乐观锁版本；
 * `message_scene_snapshots` 按助手消息保存该轮提交后的快照与变化标记，
 * 供历史过场图重画以及 DL-204 末轮删改／重生成时回退。
 *
 * 注意：用户锁定区 `userLocked` 只属于当前窗口账本。快照回退时不允许用
 * 历史快照覆盖用户当前锁定的规则与主角外观。
 */

import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import {
  createEmptyWindowSceneState,
  normalizeWindowSceneState,
  sceneChangeFlagsSchema,
  type DialogueMode,
  type SceneChangeFlags,
  type SceneUserLocked,
  type WindowSceneState,
} from "../../domain/scene-ledger.js";

export interface WindowSceneStateRecord {
  version: number;
  state: WindowSceneState;
  lastMessageId: string | null;
  updatedAt: string | null;
}

export interface MessageSceneSnapshotRecord {
  messageId: string;
  windowId: string;
  sequence: number;
  snapshot: WindowSceneState;
  changeFlags: SceneChangeFlags;
  createdAt: string;
}

interface WindowStateRow {
  version: number;
  state_json: string;
  last_message_id: string | null;
  updated_at: string;
}

interface SnapshotRow {
  message_id: string;
  window_id: string;
  sequence: number;
  snapshot_json: string;
  change_flags_json: string;
  created_at: string;
}

const EMPTY_CHANGE_FLAGS: SceneChangeFlags = {
  locationChanged: false,
  charactersChanged: false,
  outfitChanged: false,
  lightingChanged: false,
  majorBeat: false,
  summary: "",
};

function decodeState(raw: string, dialogueMode: DialogueMode): WindowSceneState {
  try {
    return normalizeWindowSceneState(JSON.parse(raw) as unknown, dialogueMode);
  } catch {
    return createEmptyWindowSceneState(dialogueMode);
  }
}

function decodeChangeFlags(raw: string): SceneChangeFlags {
  try {
    const parsed = sceneChangeFlagsSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : { ...EMPTY_CHANGE_FLAGS };
  } catch {
    return { ...EMPTY_CHANGE_FLAGS };
  }
}

function cloneUserLocked(state: WindowSceneState): SceneUserLocked {
  return {
    windowRules: [...state.userLocked.windowRules],
    protagonistAppearance: state.userLocked.protagonistAppearance,
  };
}

export class SceneLedgerStore {
  constructor(
    private readonly db: Database.Database,
    private readonly roleId: string,
  ) {}

  /** 读取窗口最新账本；尚无记录时返回对应模式的空状态与版本 0。 */
  getWindowState(
    windowId: string,
    dialogueMode: DialogueMode,
  ): WindowSceneStateRecord {
    const row = this.db
      .prepare(
        `SELECT version, state_json, last_message_id, updated_at
           FROM window_scene_states WHERE window_id = ?`,
      )
      .get(windowId) as WindowStateRow | undefined;
    if (row === undefined) {
      return {
        version: 0,
        state: createEmptyWindowSceneState(dialogueMode),
        lastMessageId: null,
        updatedAt: null,
      };
    }
    return {
      version: row.version,
      state: decodeState(row.state_json, dialogueMode),
      lastMessageId: row.last_message_id,
      updatedAt: row.updated_at,
    };
  }

  /**
   * 在事务内校验乐观锁并整体保存账本。
   * 提供 `expectedVersion` 时若与当前版本不符抛出 409 `SCENE_STATE_VERSION_CONFLICT`；
   * 未提供 `lastMessageId` 时保留既有锚点，显式 `null` 才清空。
   */
  saveWindowState(input: {
    windowId: string;
    state: WindowSceneState;
    lastMessageId?: string | null;
    expectedVersion?: number;
    now: string;
  }): WindowSceneStateRecord {
    const state = normalizeWindowSceneState(input.state);
    return this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT version, last_message_id FROM window_scene_states
            WHERE window_id = ?`,
        )
        .get(input.windowId) as
        | { version: number; last_message_id: string | null }
        | undefined;
      const actualVersion = row?.version ?? 0;
      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== actualVersion
      ) {
        throw new AppError(
          409,
          "SCENE_STATE_VERSION_CONFLICT",
          "窗口场景账本版本已变化，请刷新后重试",
          {
            windowId: input.windowId,
            expectedVersion: input.expectedVersion,
            actualVersion,
          },
        );
      }
      const nextVersion = actualVersion + 1;
      const lastMessageId =
        input.lastMessageId === undefined
          ? (row?.last_message_id ?? null)
          : input.lastMessageId;
      this.upsertWindowState(input.windowId, nextVersion, state, lastMessageId, input.now);
      return {
        version: nextVersion,
        state,
        lastMessageId,
        updatedAt: input.now,
      };
    })();
  }

  /**
   * 清空窗口账本；可选择保留用户锁定区。版本同样递增，
   * 使并发的旧版本写入能够按乐观锁失败而不是覆盖重置结果。
   */
  resetWindowState(input: {
    windowId: string;
    dialogueMode: DialogueMode;
    preserveUserLocked: boolean;
    now: string;
  }): WindowSceneStateRecord {
    return this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT version, state_json FROM window_scene_states
            WHERE window_id = ?`,
        )
        .get(input.windowId) as
        | { version: number; state_json: string }
        | undefined;
      const actualVersion = row?.version ?? 0;
      const state = createEmptyWindowSceneState(input.dialogueMode);
      if (input.preserveUserLocked && row !== undefined) {
        state.userLocked = cloneUserLocked(
          decodeState(row.state_json, input.dialogueMode),
        );
      }
      const nextVersion = actualVersion + 1;
      this.upsertWindowState(input.windowId, nextVersion, state, null, input.now);
      return {
        version: nextVersion,
        state,
        lastMessageId: null,
        updatedAt: input.now,
      };
    })();
  }

  /** 保存助手消息提交后的场景快照；同一消息重放按主键覆盖。 */
  saveMessageSnapshot(input: {
    messageId: string;
    windowId: string;
    sequence: number;
    snapshot: WindowSceneState;
    changeFlags: SceneChangeFlags;
    invalidScenePatch?: boolean;
    now: string;
  }): void {
    const snapshot = normalizeWindowSceneState(input.snapshot);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO message_scene_snapshots
           (message_id, role_id, window_id, sequence, snapshot_json,
            change_flags_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.messageId,
        this.roleId,
        input.windowId,
        input.sequence,
        JSON.stringify(snapshot),
        JSON.stringify({
          ...input.changeFlags,
          ...(input.invalidScenePatch ? { invalidScenePatch: true } : {}),
        }),
        input.now,
      );
  }

  /** 与快照同进退，旧快照没有校验失败标记。 */
  hasInvalidPatch(windowId: string, messageId: string | null): boolean {
    if (messageId === null) return false;
    const row = this.db.prepare(
      `SELECT json_extract(change_flags_json, '$.invalidScenePatch') AS invalid
         FROM message_scene_snapshots
        WHERE message_id = ? AND window_id = ? AND role_id = ?`,
    ).get(messageId, windowId, this.roleId) as { invalid: number | null } | undefined;
    return row?.invalid === 1;
  }

  /** 读取某条消息的场景快照；不存在时返回空。 */
  getMessageSnapshot(messageId: string): MessageSceneSnapshotRecord | null {
    const row = this.db
      .prepare(
        `SELECT message_id, window_id, sequence, snapshot_json,
                change_flags_json, created_at
           FROM message_scene_snapshots WHERE message_id = ?`,
      )
      .get(messageId) as SnapshotRow | undefined;
    if (row === undefined) {
      return null;
    }
    return {
      messageId: row.message_id,
      windowId: row.window_id,
      sequence: row.sequence,
      snapshot: decodeState(row.snapshot_json, "chat"),
      changeFlags: decodeChangeFlags(row.change_flags_json),
      createdAt: row.created_at,
    };
  }

  /**
   * 回退到该窗口最新一条未删除、已完成或已中断的助手消息快照。
   *
   * 必须以当前窗口账本的 `userLocked` 覆盖快照中的锁定区；末轮消息被软删除后
   * 自然退到上一条有效快照，若没有任何有效历史快照则回到空状态。
   */
  rollbackToLatestActiveMessage(
    windowId: string,
    dialogueMode: DialogueMode,
    now: string,
  ): WindowSceneStateRecord {
    return this.db.transaction(() => {
      const current = this.db
        .prepare(
          `SELECT version, state_json FROM window_scene_states
            WHERE window_id = ?`,
        )
        .get(windowId) as
        | { version: number; state_json: string }
        | undefined;
      const actualVersion = current?.version ?? 0;
      const userLocked =
        current === undefined
          ? createEmptyWindowSceneState(dialogueMode).userLocked
          : cloneUserLocked(decodeState(current.state_json, dialogueMode));

      const row = this.db
        .prepare(
          `SELECT s.message_id AS message_id, s.snapshot_json AS snapshot_json
             FROM messages m
             JOIN message_scene_snapshots s ON s.message_id = m.message_id
            WHERE m.window_id = ?
              AND m.sender = 'assistant'
              AND m.deleted_at IS NULL
              AND m.status IN ('completed', 'interrupted')
              AND s.role_id = ?
            ORDER BY m.sequence DESC, m.rowid DESC
            LIMIT 1`,
        )
        .get(windowId, this.roleId) as
        | { message_id: string; snapshot_json: string }
        | undefined;

      const state =
        row === undefined
          ? createEmptyWindowSceneState(dialogueMode)
          : decodeState(row.snapshot_json, dialogueMode);
      // 用户锁定区始终以当前窗口为准，历史快照不得改写。
      state.userLocked = userLocked;

      // 回退后的锚点必须指向实际回退到的那条助手消息；无有效快照时才清空。
      const lastMessageId = row?.message_id ?? null;
      const nextVersion = actualVersion + 1;
      this.upsertWindowState(windowId, nextVersion, state, lastMessageId, now);
      return {
        version: nextVersion,
        state,
        lastMessageId,
        updatedAt: now,
      };
    })();
  }

  private upsertWindowState(
    windowId: string,
    version: number,
    state: WindowSceneState,
    lastMessageId: string | null,
    now: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO window_scene_states
           (window_id, role_id, version, state_json, last_message_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(window_id) DO UPDATE SET
           role_id = excluded.role_id,
           version = excluded.version,
           state_json = excluded.state_json,
           last_message_id = excluded.last_message_id,
           updated_at = excluded.updated_at`,
      )
      .run(windowId, this.roleId, version, JSON.stringify(state), lastMessageId, now);
  }
}
