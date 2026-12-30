/**
 * 真实窗口数据的视图映射：消息/句段 → 演出行，过场图任务 → 舞台区间。
 * 纯函数，不访问网络与 DOM，供接入层和 Node 测试共用。
 */
import type { MessageView, SceneTaskView, SegmentView } from './api-types';
import type { PerfRow } from './history';
import type { PerfScene, SceneLayerMode } from './performance';
import { replyFormat } from '../../../../backend/src/domain/reply-format';
import { legacyInlineReplySegments, segmentMessage } from '../../../../backend/src/domain/message-segments';

export interface RowIdRegistry {
  id(anchor: string): number;
}

/** 同轮共用一个入口。优先看最近成功的图片，没有成图才显示任务状态。 */
export function sceneForEachReply(scenes: readonly PerfScene[]): Map<string, PerfScene> {
  const replies = new Map<string, PerfScene>();
  const priority = { succeeded: 2, generating: 1, failed: 0 };
  for (const scene of scenes) {
    const previous = replies.get(scene.messageId);
    if (!previous || priority[scene.status] >= priority[previous.status]) replies.set(scene.messageId, scene);
  }
  return replies;
}

/** entries 已按窗口消息顺序排列；已有图片、在途和失败任务各有自己的操作。 */
export function latestSceneTarget(entries: readonly { record: MessageView; segments: SegmentView[] }[], excluded: ReadonlySet<string>) {
  for (let index = entries.length - 1; index >= 0; index--) {
    const { record, segments } = entries[index];
    if (record.sender === 'assistant' && record.status === 'completed' && segments.length && !excluded.has(record.messageId)) return record.messageId;
  }
  return null;
}

export type SceneRequestError = { reason: string; mode: SceneLayerMode; code?: string };
export type ScenePendingPhase = 'prechecking' | 'submitting' | 'queued' | 'planning' | 'generating';

/** 按实时阶段给出中文进度文案，便于生成与重生成期间感知当前步骤（DL-228）。 */
export function scenePendingLabel(phase: ScenePendingPhase): string {
  switch (phase) {
    case 'prechecking': return '正在检查生图配置…';
    case 'submitting': return '正在提交生图请求…';
    case 'queued': return '正在排队等待生成…';
    case 'planning': return '正在调用模型规划场景…';
    case 'generating': return '正在绘制过场图…';
  }
}

/** 请求错误与后台任务失败都保留原图层，重试时不需要再次选择。 */
export function sceneFeedback(scenes: readonly PerfScene[], requests: ReadonlySet<string>, errors: ReadonlyMap<string, SceneRequestError>, messageId: string) {
  const latest = scenes.filter(scene => scene.messageId === messageId).at(-1);
  const pending = requests.has(messageId) || latest?.status === 'generating';
  const error = errors.get(messageId) ?? (latest?.status === 'failed'
    ? { reason: latest.errorSummary || latest.errorCode || '暂时无法完成，请再试一次。', mode: latest.mode, ...(latest.errorCode ? { code: latest.errorCode } : {}) } : null);
  return { pending, error: pending ? null : error };
}

/** 独立计算过场图在途阶段，供消息区实时进度提示使用而不改变 sceneFeedback 返回结构。 */
export function sceneFeedbackPhase(scenes: readonly PerfScene[], requests: ReadonlySet<string>, messageId: string): ScenePendingPhase | null {
  if (requests.has(messageId)) return 'submitting';
  const latest = scenes.filter(scene => scene.messageId === messageId).at(-1);
  if (latest?.status !== 'generating') return null;
  if (latest.taskStatus === 'queued') return 'queued';
  if (latest.taskStatus === 'planning') return 'planning';
  return 'generating';
}

export function sceneAssetUrl(roleId: string, assetId: string): string {
  return `/v1/roles/${encodeURIComponent(roleId)}/scene-images/assets/${encodeURIComponent(assetId)}`;
}

/** 视图行需要稳定的数字标识；锚点取真实消息或句段编号。 */
export function createRowIdRegistry(): RowIdRegistry {
  let next = 0;
  const map = new Map<string, number>();
  return {
    id(anchor) {
      let value = map.get(anchor);
      if (value === undefined) {
        value = ++next;
        map.set(anchor, value);
      }
      return value;
    }
  };
}

export function messageStatusOf(terminal: string | null): 'completed' | 'interrupted' {
  return terminal === 'completed' ? 'completed' : 'interrupted';
}

/**
 * 一条消息展开为演出行。用户消息只有一行；角色回复按句段顺序展开，
 * 中断消息只把最后一段标为「未说完」。
 */
export function rowsForMessage(message: MessageView, segments: SegmentView[], idFor: (anchor: string) => number): PerfRow[] {
  if (message.sender === 'user' || message.channel === 'phone') {
    return [{
      id: idFor(`message:${message.messageId}`),
      messageId: message.messageId,
      segmentId: message.messageId,
      ordinal: 0,
      role: message.sender,
      channel: message.channel,
      ...(message.channel === "phone" ? { sequence: message.sequence } : {}),
      deliveredReceipt: message.deliveredReceipt,
      text: message.content,
      action: '',
      actionVisible: false,
      sprite: null,
      ...(message.attachments?.length ? { attachments: message.attachments } : {}),
      ...(message.references?.length ? { references: message.references } : {}),
      status: message.status === 'interrupted' ? 'interrupted' : 'completed',
      createdAt: parseTime(message.createdAt)
    }];
  }
  const ordered = [...segments].sort((left, right) => left.ordinal - right.ordinal);
  // 旧记录可能已把 Markdown 语法拆成台词与动作，直接读取原消息才能还原标点和换行。
  const wholeSegment = ordered.length === 1 && ordered[0].startOffset === 0 ? ordered[0].text : '';
  const original = wholeSegment.length > message.content.length ? wholeSegment : message.content;
  const format = replyFormat(original);
  if (format) {
    const last = ordered.at(-1);
    return [{ id: idFor(`message:${message.messageId}`), messageId: message.messageId,
      segmentId: last?.segmentId ?? '', ordinal: last?.ordinal ?? 0, role: 'assistant', text: original, format,
      action: '', actionVisible: false, sprite: last?.spriteAssetId ?? null, outfitId: last?.outfitId,
      homeAssetId: last?.homeAssetId,
      ...(last?.background ? { background: last.background } : {}),
      ...(message.attachments?.length ? { attachments: message.attachments } : {}),
      ...(message.references?.length ? { references: message.references } : {}),
      status: message.status === 'interrupted' ? 'interrupted' : 'completed',
      createdAt: parseTime(message.createdAt) }];
  }
  // 早期保存的消息可能没有句段或仅交付文件：保留原文与附件，不伪造可供语音/生图的句段 ID。
  if (ordered.length === 0 && message.status !== 'generating' && (message.content || message.attachments?.length)) {
    return [{
      id: idFor(`message:${message.messageId}`), messageId: message.messageId,
      segmentId: '', ordinal: 0, role: 'assistant', text: message.content,
      action: '', actionVisible: false, sprite: null, outfitId: null,
      ...(message.attachments?.length ? { attachments: message.attachments } : {}),
      ...(message.references?.length ? { references: message.references } : {}),
      status: message.status === 'interrupted' ? 'interrupted' : 'completed',
      createdAt: parseTime(message.createdAt)
    }];
  }
  const saved = ordered[0];
  // 旧整段仍由原句段播放，拆出的动作和后续台词仅用于展示。
  const legacy = ordered.length === 1 && saved.kind === 'speech' && saved.text === original
    ? legacyInlineReplySegments(original, saved.dialogueMode) : null;
  const firstSpeech = legacy?.findIndex(piece => piece.kind === 'speech' && !piece.otherSpeaker);
  const projected = legacy?.map((piece, index) => ({
    ...saved,
    ...piece,
    segmentId: index === (firstSpeech === -1 ? 0 : firstSpeech) ? saved.segmentId : '',
  })) ?? ordered;
  const quoted = /[“「『]/u;
  // 原文范围可以区分台词内的引用与旧混合段里尚未剥离的对白。
  const storySpeechRanges = projected.some(piece => piece.kind === 'speech' && quoted.test(piece.text))
    ? segmentMessage(original, 'story').filter(piece => piece.kind === 'speech') : [];
  return projected.map((segment, index) => ({
    id: idFor(segment.segmentId ? `segment:${segment.segmentId}` : `legacy:${saved.segmentId}:${index}`),
    messageId: message.messageId,
    segmentId: segment.segmentId,
    ordinal: segment.ordinal,
    role: 'assistant',
    text: segment.kind === 'speech' ? segment.text : '',
    ...(segment.otherSpeaker && { otherSpeaker: segment.otherSpeaker }),
    wholeStorySpeech: segment.kind === 'speech' && (legacy !== null || !message.content || (
      quoted.test(segment.text)
        ? storySpeechRanges.some(piece => piece.startOffset === segment.startOffset && piece.endOffset === segment.endOffset && piece.text === segment.text)
        : Boolean(segment.segmentId)
    )),
    action: segment.kind === 'narration' ? segment.text : '',
    actionVisible: segment.kind === 'narration',
    sprite: segment.spriteAssetId ?? null,
    ...(segment.performancePublished && { performancePublished: true as const }),
    ...(segment.spriteMotion && { spriteMotion: segment.spriteMotion }),
    outfitId: segment.outfitId ?? null,
    homeAssetId: segment.homeAssetId ?? null,
    ...(segment.background ? { background: segment.background } : {}),
    ...(segment.voiceEmotion ? { voiceEmotion: segment.voiceEmotion } : {}),
    ...(index === projected.length - 1 && message.attachments?.length ? { attachments: message.attachments } : {}),
    ...(index === 0 && message.references?.length ? { references: message.references } : {}),
    status: message.status === 'interrupted' && index === projected.length - 1 ? 'interrupted' : 'completed',
    createdAt: parseTime(message.createdAt)
  }));
}

/** 按 segmentId 合并（终态列表沿用原 ID），按 ordinal 排序。 */
export function mergeSegments(existing: SegmentView[], incoming: SegmentView[]): SegmentView[] {
  const map = new Map(existing.map(segment => [segment.segmentId, segment]));
  for (const segment of incoming) {
    const previous = map.get(segment.segmentId);
    map.set(segment.segmentId, previous === undefined ? { ...segment } : { ...previous, ...segment });
  }
  return [...map.values()].sort((left, right) => left.ordinal - right.ordinal);
}

/** 终态列表是完整快照，已阅读进度按位置保留，不保留被替换的临时句段。 */
export function reconcileFinalSegments(existing: SegmentView[], incoming: SegmentView[], shown: number): { segments: SegmentView[]; shown: number } {
  const previous = new Map(existing.map(segment => [segment.segmentId, segment]));
  const segments = incoming.map(segment => ({ ...previous.get(segment.segmentId), ...segment }))
    .sort((left, right) => left.ordinal - right.ordinal);
  return { segments, shown: Math.min(shown, segments.length) };
}

/** 分页与事件可能乱序抵达，同次尝试不能用旧快照回退终态。 */
export function newerSceneTask(previous: SceneTaskView | undefined, incoming: SceneTaskView): SceneTaskView {
  if (!previous) return incoming;
  if (incoming.attempt !== previous.attempt) return incoming.attempt > previous.attempt ? incoming : previous;
  const terminal = (status: SceneTaskView['status']) => status === 'succeeded' || status === 'failed' || status === 'skipped';
  if (terminal(previous.status) && !terminal(incoming.status)) return previous;
  return parseTime(incoming.updatedAt) < parseTime(previous.updatedAt) ? previous : incoming;
}

/** 晚到表情标注按句段定位更新；不引入未提供的字段。 */
export function applySegmentAnnotations(
  segments: SegmentView[],
  items: Array<{
    segmentId: string;
    outfitId?: string | null;
    homeAssetId?: string | null;
    spriteAssetId?: string | null;
    spriteMotion?: SegmentView['spriteMotion'];
    voiceEmotion?: string | null;
  }>,
  now = new Date().toISOString()
): SegmentView[] {
  if (!Array.isArray(items) || items.length === 0) return segments;
  const byId = new Map(items.map(item => [item.segmentId, item]));
  return segments.map(segment => {
    const item = byId.get(segment.segmentId);
    if (!item || segment.performancePublished) return segment;
    return {
      ...segment,
      outfitId: item.outfitId ?? segment.outfitId,
      homeAssetId: item.homeAssetId ?? segment.homeAssetId,
      spriteAssetId: item.spriteAssetId ?? segment.spriteAssetId,
      ...(item.spriteMotion !== undefined && { spriteMotion: item.spriteMotion }),
      ...(item.voiceEmotion !== undefined || segment.voiceEmotion !== undefined
        ? { voiceEmotion: item.voiceEmotion !== undefined ? item.voiceEmotion : segment.voiceEmotion }
        : {}),
      annotatedAt: now
    };
  });
}

/** 把过场图任务映射为舞台区间；起止句段取同轮已读句段的首尾序号。 */
export function sceneView(task: SceneTaskView, segmentsByMessage: Map<string, SegmentView[]>, roleId: string): PerfScene | null {
  // 自动与手动任务共用排队／规划阶段的加载态；只有 skip 的结果不作为图片展示（DL-189）。
  if (task.status === 'skipped') return null;
  const segments = segmentsByMessage.get(task.messageId) ?? [];
  const start = segments.find(segment => segment.segmentId === task.startSegmentId);
  const end = segments.find(segment => segment.segmentId === task.endSegmentId);
  const validRange = Boolean(start && end && end.ordinal >= start.ordinal);
  const startOrdinal = validRange && start ? start.ordinal : -1;
  const endOrdinal = validRange && end ? end.ordinal : -1;
  return {
    id: task.taskId,
    messageId: task.messageId,
    mode: task.layerMode,
    start: startOrdinal,
    end: endOrdinal,
    startSegmentId: task.startSegmentId,
    endSegmentId: task.endSegmentId,
    status: task.status === 'succeeded' ? 'succeeded' : task.status === 'failed' ? 'failed' : 'generating',
    source: task.trigger,
    taskStatus: task.status,
    prompt: task.plan?.finalPrompt ?? task.plan?.description ?? null,
    ...(task.plan?.negativePrompt !== undefined ? { negativePrompt: task.plan.negativePrompt } : {}),
    ...(task.plan?.negativePromptSource ? { negativePromptSource: task.plan.negativePromptSource } : {}),
    planDescription: task.plan?.description ?? null,
    ...(task.plan?.rawPrompt ? { rawPrompt: true } : {}),
    errorCode: task.errorCode,
    errorSummary: task.errorSummary,
    assetId: task.result?.assetId ?? null,
    assetUrl: task.result === null ? null : sceneAssetUrl(roleId, task.result.assetId)
  };
}

/**
 * 页面快照里已有同一提交标识的消息，说明原提交已经被确认。
 * 窗口快照或补放事件据此收敛重试记录（283 §7 R02）。
 */
export function isSubmissionConfirmed(
  record: { submissionId: string } | null | undefined,
  messages: readonly MessageView[]
): boolean {
  if (!record || typeof record.submissionId !== "string") return false;
  return (messages ?? []).some(
    (message) => message?.submissionId === record.submissionId
  );
}

/**
 * 快照确认原提交时，是否应清空当前恢复草稿。
 * 只清理由那次恢复带来且未被用户编辑过的内容；用户手动改成相同文本
 * 也算编辑过，不能被清空（283 §9 R02）。
 */
export function shouldClearRecoveredDraft(
  record: { value: string; edited: boolean } | null | undefined,
  confirmedContent: string
): boolean {
  if (!record || record.edited === true) return false;
  return String(record.value ?? "").trim() === String(confirmedContent ?? "").trim();
}

/** 把页面快照里的句段按消息分组。 */
export function groupSegments(segments: SegmentView[]): Map<string, SegmentView[]> {
  const map = new Map<string, SegmentView[]>();
  for (const segment of segments) {
    const list = map.get(segment.messageId) ?? [];
    list.push(segment);
    map.set(segment.messageId, list);
  }
  for (const list of map.values()) list.sort((left, right) => left.ordinal - right.ordinal);
  return map;
}

export function parseTime(value: string | number): number {
  const parsed = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function lastRowOf(rows: readonly PerfRow[]): PerfRow | null {
  return rows.length ? rows[rows.length - 1] : null;
}

/** 差分仅从当前句段及其之前的同轮句段回退，不能提前采用后续句段的姿态。 */
export function spriteForRow(rows: readonly PerfRow[], current: PerfRow | null): string | null {
  if (!current) return null;
  // 已发布的空差分表示回到当时穿搭的主页立绘，不能用旧句重新延长表情。
  if (current.performancePublished) return current.sprite;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row.messageId !== current.messageId || row.ordinal > current.ordinal) continue;
    if (row.outfitId !== current.outfitId) break;
    if (row.sprite) return row.sprite;
  }
  return null;
}

/** 计算下一条本地消息序号：取现有有限序号最大值加 1，避免 MAX_SAFE_INTEGER 导致后续真实消息倒序。 */
export function nextMessageSequence(messages: Iterable<{ sequence: number }>): number {
  let max = 0;
  for (const item of messages) {
    const seq = item && typeof item.sequence === 'number' ? item.sequence : 0;
    if (Number.isFinite(seq) && seq < Number.MAX_SAFE_INTEGER && seq > max) {
      max = seq;
    }
  }
  return max + 1;
}
