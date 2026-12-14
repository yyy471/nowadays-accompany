/** DL-232：对话附件与普通引用的前端共用形状、地址与纯逻辑。 */
import type {
  MessageAttachmentKind,
  MessageReferenceInput,
  MessageReferenceLocator,
  MessageReferenceView,
} from './api-types';

/** DL-232：单条消息附件数量与单文件体积上限，与后端保持一致。 */
export const MAX_DRAFT_ATTACHMENTS = 9;
export const MAX_DRAFT_REFERENCES = 9;
export const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;

export interface DraftReference extends MessageReferenceInput {
  localId: string;
  fileName?: string;
  kind?: MessageAttachmentKind;
}

export interface DocumentContentSlice {
  attachmentId: string;
  fileName: string;
  format: 'text' | 'csv' | 'pdf';
  locator: MessageReferenceLocator;
  label: string;
  content: string;
  truncated: boolean;
  nextOffset?: number;
  totalPages?: number;
  page?: number;
  pageStatus?: 'text' | 'scanned_or_empty';
  totalLines?: number;
  startLine?: number;
  endLine?: number;
  headers?: string[];
  totalRows?: number;
  startRow?: number;
  endRow?: number;
  note?: string;
}

export type DraftAttachmentStatus = 'uploading' | 'ready' | 'failed';

export interface DraftAttachment {
  localId: string;
  fileName: string;
  mediaType: string;
  byteSize: number;
  kind: MessageAttachmentKind;
  status: DraftAttachmentStatus;
  /** 上传成功后由后端返回；移除时用于撤销暂存。 */
  attachmentId?: string;
  /** 上传前图片的本地预览地址；发送成功后释放。 */
  previewUrl?: string;
  /** 仅单文件大小等不可恢复校验报错为 false，避免展示无效重试按钮。 */
  retryable?: boolean;
  errorText?: string;
}

export function attachmentUrl(roleId: string, attachmentId: string): string {
  return `/v1/roles/${encodeURIComponent(roleId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

export function attachmentDownloadUrl(roleId: string, attachmentId: string): string {
  return `${attachmentUrl(roleId, attachmentId)}?download=1`;
}

export function attachmentContentUrl(
  roleId: string,
  attachmentId: string,
  locator?: MessageReferenceLocator | null,
  offset?: number,
): string {
  const base = `${attachmentUrl(roleId, attachmentId)}/content`;
  if (!locator) return base;
  const params = new URLSearchParams();
  if (locator.type === 'page') {
    params.set('page', String(locator.page));
  } else if (locator.type === 'lines') {
    params.set('startLine', String(locator.startLine));
    params.set('endLine', String(locator.endLine));
  } else {
    params.set('startRow', String(locator.startRow));
    params.set('endRow', String(locator.endRow));
  }
  if (offset) params.set('offset', String(offset));
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

export interface DocumentPosition { locator: MessageReferenceLocator; offset?: number }

export function rowNavigation(slice: DocumentContentSlice) {
  const csv = slice.format === 'csv';
  const start = csv ? slice.startRow : slice.startLine;
  const end = csv ? slice.endRow : slice.endLine;
  const total = csv ? slice.totalRows : slice.totalLines;
  if (!start || !end || total === undefined) return null;
  const range = (from: number, to: number): MessageReferenceLocator => csv
    ? { type: 'csv_rows', startRow: from, endRow: to }
    : { type: 'lines', startLine: from, endLine: to };
  const span = csv ? 40 : 80;
  const nextStart = slice.nextOffset ? end : end + 1;
  return {
    previous: start > 1 ? { locator: range(Math.max(1, start - span), start - 1) } : null,
    next: nextStart <= total || slice.nextOffset
      ? { locator: range(nextStart, Math.min(total || 1, nextStart + span - 1)), offset: slice.nextOffset }
      : null
  };
}

export function formatReferenceLabel(
  ref: Pick<MessageReferenceView, 'targetKind' | 'fileName' | 'locator' | 'excerpt'>,
): string {
  const loc = ref.locator?.label
    ?? (ref.locator?.type === 'page'
      ? `第 ${ref.locator.page} 页`
      : ref.locator?.type === 'lines'
        ? (ref.locator.startLine === ref.locator.endLine
            ? `第 ${ref.locator.startLine} 行`
            : `第 ${ref.locator.startLine}-${ref.locator.endLine} 行`)
        : ref.locator?.type === 'csv_rows'
          ? (ref.locator.startRow === ref.locator.endRow
              ? `第 ${ref.locator.startRow} 行`
              : `第 ${ref.locator.startRow}-${ref.locator.endRow} 行`)
          : '');
  if (ref.targetKind === 'attachment') {
    const base = ref.fileName || '附件';
    return loc ? `${base} · ${loc}` : base;
  }
  const preview = ref.excerpt?.trim() ? ref.excerpt.trim().slice(0, 24) : '上一条消息';
  return loc ? `消息（${loc}）：${preview}` : `引用：${preview}`;
}

export function isReadableDocumentAttachment(fileName: string, kind: MessageAttachmentKind): boolean {
  if (kind === 'document') return true;
  return /\.(?:txt|md|markdown|csv|pdf|json|log|yaml|yml)$/iu.test(fileName);
}

export function attachmentSizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 仅允许对可重传的失败条目展示「重试」。 */
export function canRetryDraftAttachment(item: Pick<DraftAttachment, 'status' | 'retryable'>): boolean {
  return item.status === 'failed' && item.retryable !== false;
}

/** 窗口或角色任一变化时，按原作用域删除遗留暂存附件。 */
export function shouldDeleteStagedOnScopeChange(
  previous: { roleId: string; windowId: string | null },
  next: { roleId: string; windowId: string | null },
): boolean {
  return previous.windowId !== next.windowId || previous.roleId !== next.roleId;
}

/** 发送失败回滚时恢复原暂存附件，保留用户在此期间新拖入的其他条目。 */
export function restoreSentAttachments<T extends Pick<DraftAttachment, 'localId'>>(
  current: readonly T[],
  sent: readonly T[],
  maxCount: number = MAX_DRAFT_ATTACHMENTS,
): T[] {
  const restoredIds = new Set(sent.map(item => item.localId));
  return [...sent, ...current.filter(item => !restoredIds.has(item.localId))].slice(0, maxCount);
}

export function restoreSentReferences(
  current: readonly DraftReference[],
  sent: readonly DraftReference[],
  maxCount: number = MAX_DRAFT_REFERENCES,
): DraftReference[] {
  const restoredIds = new Set(sent.map(item => item.localId));
  return [...sent, ...current.filter(item => !restoredIds.has(item.localId))].slice(0, maxCount);
}
