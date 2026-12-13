import type {
  ConversationActiveReply,
  FailedReply,
  MessageDetail,
  MessageSegmentRecord,
} from "../../domain/conversation.js";
import type { SceneImageTaskRecord } from "../../domain/scene-image.js";
import type {
  ListMessagesResult,
  MessagePageQuery,
  SubmitMessageInput,
  SubmitMessageResult,
} from "../../storage/role/role-store.js";
import {
  ConversationStore,
  type StoryContinueIntentRecord,
} from "../../storage/conversation/conversation-store.js";
import { SceneImageStore } from "../../storage/media/scene-image-store.js";
import { MessageAttachmentStore } from "../../storage/conversation/message-attachments.js";
import { MessageReferenceStore } from "../../storage/conversation/message-references.js";
import type { AttachmentHistoryFilter } from "../../domain/message-reference.js";
import { AppError } from "../../domain/errors.js";
import type { RoleAccess } from "../role/role-access.js";
import {
  projectLatestTurn,
  type LatestTurnCapability,
} from "./latest-turn-capability.js";

export interface MessagePageResult extends ListMessagesResult {
  segments: MessageSegmentRecord[];
  activeReply: ConversationActiveReply | null;
  failedReply: FailedReply | null;
  awaitingReply: ReturnType<ConversationStore["getAwaitingReply"]>;
  /** 与本次读取同一快照边界的 SSE 游标。 */
  cursor: number;
  /** 本页消息关联的过场图任务与结果引用。 */
  sceneImages: SceneImageTaskRecord[];
  /** DL-204：当前窗口最新轮能力；内部窗口或无消息时为 null。 */
  latestTurn: LatestTurnCapability | null;
  /** DL-203：整页重载后仍可原位重试的最新失败故事续写；不可重试时为 null。 */
  storyRetry: StoryContinueIntentRecord | null;
  /** DL-235：窗口是否已锁定开场白切换（含软删用户消息与故事续写墓碑）。 */
  openingLocked: boolean;
}

export interface MessageDetailResult extends MessageDetail {
  sceneImages: SceneImageTaskRecord[];
}

/**
 * DL-203：失败故事续写原位重试结果。
 * 只复用存储里同一条失败意图，不新建意图或伪造用户消息。
 */
export interface StoryContinueRetryResult {
  intent: StoryContinueIntentRecord;
  /** 意图已在排队／执行，重复点击未再次调度。 */
  duplicate: boolean;
  /** 本次真正把失败意图改回待领取，调用方可唤醒统一调度。 */
  requeued: boolean;
}

export class MessageService {
  constructor(
    private readonly access: RoleAccess,
    private readonly now: () => Date = () => new Date(),
  ) {}

  submit(
    roleId: string,
    windowId: string,
    input: SubmitMessageInput,
  ): SubmitMessageResult {
    return this.access.withStore(roleId, (storage) =>
      storage.business.submitMessage(roleId, windowId, input, this.now().toISOString()),
    );
  }

  /**
   * DL-203：失败故事续写原位重试。
   *
   * 按窗口读取最新一条已持久化的失败意图并复用其编号改回待领取，
   * 不提交新消息也不构造伪造用户输入。没有可重试的失败意图、
   * 意图已完成或窗口内已有更新轮次时返回 `STORY_RETRY_STALE`。
   */
  retryFailedStory(
    roleId: string,
    windowId: string,
    intentId?: string,
  ): StoryContinueRetryResult {
    return this.access.withStore(roleId, (storage) => {
      const store = new ConversationStore(storage.business.db, roleId);
      const result = store.retryLatestFailedStoryContinue({
        windowId,
        ...(intentId === undefined ? {} : { intentId }),
        now: this.now().toISOString(),
      });
      if (result.status === "stale") {
        throw new AppError(
          409,
          "STORY_RETRY_STALE",
          "这次故事推进的处理状态已更新，请查看最新进度。",
          { windowId, intentId: result.intent?.intentId ?? null },
        );
      }
      return {
        intent: result.intent,
        duplicate: result.status === "inflight",
        requeued: result.status === "requeued",
      };
    });
  }

  list(
    roleId: string,
    windowId: string,
    after: number | null,
    limit: number,
    before: number | null = null,
    attachmentFilter: AttachmentHistoryFilter = "all",
    channel?: MessagePageQuery["channel"],
  ): MessagePageResult {
    return this.access.withStore(roleId, (storage) => {
      const db = storage.business.db;
      // 消息、句段、过场图任务、未完成回复与游标在同一读事务内取得，
      // 避免快照与 SSE 之间漏事件。
      return db.transaction(() => {
        const page = storage.business.listMessagePage(roleId, windowId, {
          after,
          before,
          limit,
          ...(attachmentFilter === "all" ? {} : { attachmentFilter }),
          ...(channel === undefined ? {} : { channel }),
        });
        const store = new ConversationStore(db, roleId);
        const messageIds = page.items.map((message) => message.messageId);
        return {
          ...page,
          segments: store.listMessageSegmentsForMessages(windowId, messageIds),
          activeReply: store.getActiveReply(windowId, channel),
          failedReply: store.getFailedReply(windowId, true),
          awaitingReply: store.getAwaitingReply(windowId),
          cursor: store.latestEventId(windowId),
          sceneImages: new SceneImageStore(db, roleId).listForMessages(
            windowId,
            messageIds,
          ),
          latestTurn: projectLatestTurn(db, roleId, windowId),
          storyRetry: store.latestRetryableFailedStoryContinue(windowId),
          openingLocked: store.isOpeningLocked(windowId),
        };
      })();
    });
  }

  records(roleId: string, windowId: string, query: MessagePageQuery): ListMessagesResult {
    return this.access.withStore(roleId, storage => storage.business.listMessagePage(roleId, windowId, query));
  }

  get(
    roleId: string,
    windowId: string,
    messageId: string,
  ): MessageDetailResult {
    return this.access.withStore(roleId, (storage) => {
      const db = storage.business.db;
      return db.transaction(() => {
        const detail = new ConversationStore(db, roleId).getMessageDetail(
          windowId,
          messageId,
        );
        const attachments = new MessageAttachmentStore(db, roleId)
          .listViewsForMessages([messageId])
          .get(messageId);
        const references = new MessageReferenceStore(db, roleId)
          .listViewsForMessages([messageId])
          .get(messageId);
        return {
          ...detail,
          message: {
            ...detail.message,
            ...(attachments === undefined ? {} : { attachments }),
            ...(references === undefined ? {} : { references }),
          },
          sceneImages: new SceneImageStore(db, roleId).listForMessages(windowId, [
            messageId,
          ]),
        };
      })();
    });
  }
}
