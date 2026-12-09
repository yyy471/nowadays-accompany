import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import {
  LATEST_MESSAGE_ERROR_CODES,
  LatestMessageOperations,
  type WindowLatestRound,
} from "../../storage/conversation/latest-message-operations.js";

/**
 * DL-204：消息页的最新轮强类型能力投影。
 *
 * 只读取业务库，不落库、不启动执行。轮次边界、删除墓碑与可写状态直接复用
 * {@link LatestMessageOperations.latestRoundForWindow}，本模块只把逐条操作资格
 * 投影成桌面端 `LatestTurnCapability`。
 *
 * 最新消息始终包含 tombstone，删空末轮后 capability 仍停留在该轮，不回退。
 */

export type LatestTurnWriteState = "writable" | "earlier" | "in_progress";

export interface LatestTurnMessageCapability {
  messageId: string;
  sender: "user" | "assistant";
  canEdit: boolean;
  canDelete: boolean;
  canRegenerate: boolean;
}

export interface LatestTurnCapability {
  windowId: string;
  executionId: string | null;
  /** 窗口内最新消息（含软删除墓碑）的编号。 */
  latestMessageId: string;
  state: LatestTurnWriteState;
  /** 本轮未删除消息编号，按 sequence 升序。 */
  messageIds: string[];
  /** 本轮被软删除的消息编号。 */
  deletedMessageIds: string[];
  messages: LatestTurnMessageCapability[];
}

/**
 * 读取窗口最新轮并投影为消息页能力；没有消息或内部活动窗口返回 null。
 */
export function projectLatestTurn(
  db: Database.Database,
  roleId: string,
  windowId: string,
): LatestTurnCapability | null {
  const operations = new LatestMessageOperations(db, roleId);
  let round: WindowLatestRound | null;
  try {
    round = operations.latestRoundForWindow(windowId);
  } catch (error) {
    // 内部活动窗口不参与直接对话操作；消息页仍可读取，只是不提供能力。
    if (
      error instanceof AppError &&
      error.code === LATEST_MESSAGE_ERROR_CODES.WINDOW_NOT_DIRECT
    ) {
      return null;
    }
    throw error;
  }
  if (round === null) {
    return null;
  }
  const writable = round.state === "writable";
  const regenerable = writable && round.executionId !== null && operations.regenerationBlock(round.executionId) === null &&
    round.messages.some((message) => message.sender === "user" && message.deletedAt === null) &&
    round.messages.some((message) => message.sender === "assistant");
  const visible = round.messages.filter((message) => message.deletedAt === null);
  // 有可见回复时重生成入口只指向回复；回复已删光时由保留的用户消息触发。
  const hasVisibleAssistant = visible.some(
    (message) => message.sender === "assistant",
  );
  return {
    windowId,
    executionId: round.executionId,
    latestMessageId: round.latestMessageId,
    state: round.state,
    messageIds: visible.map((message) => message.messageId),
    deletedMessageIds: round.messages
      .filter((message) => message.deletedAt !== null)
      .map((message) => message.messageId),
    messages: visible.map((message) => ({
      messageId: message.messageId,
      sender: message.sender,
      canEdit: writable && message.sender === "user",
      canDelete: writable,
      canRegenerate:
        regenerable &&
        (message.sender === "assistant"
          ? hasVisibleAssistant
          : !hasVisibleAssistant),
    })),
  };
}
