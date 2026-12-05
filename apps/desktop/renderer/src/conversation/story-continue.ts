/**
 * DL-203：故事续写入口的纯判定与就地文案。
 * 仅故事模式且开启自动推进、输入为空、当前没有在途回合时，才提供一次「推进故事」。
 */
import type { DialogueMode } from './api-types';

export interface StoryContinueOfferInput {
  dialogueMode: DialogueMode;
  storyAutoContinue: boolean;
  /** 输入区当前文本；有草稿时必须走普通发送。 */
  draft: string;
  /** DL-232：有待发送附件时即使正文为空也走普通发送，不推进故事。 */
  hasAttachments?: boolean;
  /** 当前已有在途回复或等待中的回合。 */
  busy: boolean;
}

export function canOfferStoryContinue(input: StoryContinueOfferInput): boolean {
  return input.dialogueMode === 'story'
    && input.storyAutoContinue
    && input.draft.trim() === ''
    && !input.hasAttachments
    && !input.busy;
}

/** 故事续写等待或失败时就地展示的中文短句，避免复用普通消息的「消息已接收」。 */
export function storyWaitText(reason: string | null): string {
  if (reason === 'ROLE_STOPPED') return '故事还没能继续，角色已停止。恢复活动后会重新推进。';
  if (reason === 'MODEL_MISSING') return '故事还没能继续，还没有可用的对话模型。';
  if (reason === 'WINDOW_BLOCKED') return '故事还没能继续；这个窗口当前无法续写。';
  if (reason === 'BUSY' || reason === 'QUEUE_PENDING') return '故事续写正在排队，稍后会自动继续。';
  return '故事续写正在等待处理。';
}

/** 「推进故事」提交与续写中的状态文本。 */
export function storySubmissionText(awaitingReceipt: boolean): string {
  return awaitingReceipt ? '正在提交故事续写…' : '正在续写故事…';
}

/**
 * 故事续写失败的就地原因：与提交响应里的 intent.errorCode 对齐。
 * 未知错误沿用通用提示，失败意图仍可按原编号原位重试。
 */
export function storyFailureText(errorCode: string | null | undefined): string {
  if (errorCode === 'STORY_MODE_REQUIRED') return '当前窗口已不是故事模式，无法继续推进。';
  if (errorCode === 'STORY_AUTO_CONTINUE_DISABLED') return '故事自动推进已关闭。';
  if (errorCode === 'NEW_MESSAGE') return '新的消息已取代这次故事续写。';
  return '这次故事续写没有完成，请稍后再试。';
}
