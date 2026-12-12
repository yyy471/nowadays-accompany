import { useEffect, useState } from 'react';
import { api } from '../api';
import { Icon, Modal } from '../ui';
import { PublicationLink } from '../components/config/OfficialSkillGuide';
import type { MessageAttachmentView, MessageReferenceInput, MessageReferenceLocator } from './api-types';
import {
  attachmentContentUrl,
  attachmentDownloadUrl,
  attachmentSizeLabel,
  attachmentUrl,
  isReadableDocumentAttachment,
  type DocumentContentSlice,
} from './attachments';

export type AttachmentPreviewTarget =
  | { mode: 'image'; messageId: string; attachmentId: string; fileName: string }
  | {
      mode: 'document';
      messageId: string;
      attachmentId: string;
      fileName: string;
      locator?: MessageReferenceLocator | null;
    };

/**
 * DL-232：消息内附件与角色交付展示，及图/文档原位预览与定位弹窗。
 *
 * - 图片以缩略图进入消息流，点击查看原图并支持另存与引用；
 * - 文档与角色交付文件显示文件卡，支持分片查看、页码/行段定位、另存与引用；
 * - 点击历史引用的页码徽章可直接弹出对应定位视图。
 */
export function AttachmentViewerModal({
  roleId,
  target,
  onClose,
  onQuote,
  onChangeLocator,
}: {
  roleId: string;
  target: AttachmentPreviewTarget | null;
  onClose: () => void;
  onQuote?: (reference: MessageReferenceInput & { fileName?: string; kind?: MessageAttachmentView['kind'] }) => void;
  onChangeLocator?: (locator: MessageReferenceLocator) => void;
}) {
  const [docSlice, setDocSlice] = useState<DocumentContentSlice | null>(null);
  const [docLoading, setDocLoading] = useState(false);
  const [docError, setDocError] = useState('');

  useEffect(() => {
    if (!target || target.mode !== 'document') {
      setDocSlice(null);
      setDocError('');
      setDocLoading(false);
      return;
    }
    let cancelled = false;
    setDocLoading(true);
    setDocError('');
    void api<DocumentContentSlice>(attachmentContentUrl(roleId, target.attachmentId, target.locator))
      .then(slice => {
        if (!cancelled) {
          setDocSlice(slice);
          setDocLoading(false);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setDocSlice(null);
          setDocError(error instanceof Error ? error.message : '文档读取失败');
          setDocLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [roleId, target]);

  return <Modal
    open={target !== null}
    title={target?.fileName ?? '查看附件'}
    onClose={onClose}
    className="dialogue-attachment-preview"
  >
    {target?.mode === 'image' ? <div className="dialogue-attachment-modal-body">
      <img
        className="dialogue-attachment-preview-image"
        src={attachmentUrl(roleId, target.attachmentId)}
        alt={target.fileName}
      />
      <div className="dialogue-attachment-modal-actions">
        <a
          className="dialogue-scene-chip"
          href={attachmentDownloadUrl(roleId, target.attachmentId)}
          download={target.fileName}
        >
          另存为
        </a>
        {onQuote ? <button
          type="button"
          className="dialogue-scene-chip"
          onClick={() => {
            onQuote({
              targetKind: 'attachment',
              messageId: target.messageId,
              attachmentId: target.attachmentId,
              fileName: target.fileName,
              kind: 'image',
            });
            onClose();
          }}
        >
          引用这张图
        </button> : null}
      </div>
    </div> : null}
    {target?.mode === 'document' ? <div className="dialogue-attachment-modal-body">
      <div className="dialogue-doc-toolbar">
        <span className="dialogue-doc-meta">
          {docSlice
            ? `${docSlice.label}${docSlice.totalPages ? ` / 共 ${docSlice.totalPages} 页` : docSlice.totalLines ? ` / 共 ${docSlice.totalLines} 行` : docSlice.totalRows !== undefined ? ` / 共 ${docSlice.totalRows} 行` : ''}`
            : '正在读取…'}
        </span>
        <span className="dialogue-doc-pager">
          {docSlice?.format === 'pdf' && docSlice.totalPages && docSlice.page ? <>
            <button
              type="button"
              className="dialogue-scene-chip"
              disabled={docSlice.page <= 1}
              onClick={() => onChangeLocator?.({ type: 'page', page: Math.max(1, docSlice.page! - 1) })}
            >
              上一页
            </button>
            <button
              type="button"
              className="dialogue-scene-chip"
              disabled={docSlice.page >= docSlice.totalPages}
              onClick={() => onChangeLocator?.({ type: 'page', page: Math.min(docSlice.totalPages!, docSlice.page! + 1) })}
            >
              下一页
            </button>
          </> : null}
          {docSlice?.format === 'text' && docSlice.totalLines && docSlice.startLine && docSlice.endLine ? <>
            <button
              type="button"
              className="dialogue-scene-chip"
              disabled={docSlice.startLine <= 1}
              onClick={() => {
                const span = Math.max(40, docSlice.endLine! - docSlice.startLine! + 1);
                const start = Math.max(1, docSlice.startLine! - span);
                onChangeLocator?.({ type: 'lines', startLine: start, endLine: start + span - 1 });
              }}
            >
              上一段
            </button>
            <button
              type="button"
              className="dialogue-scene-chip"
              disabled={docSlice.endLine >= docSlice.totalLines}
              onClick={() => {
                const span = Math.max(40, docSlice.endLine! - docSlice.startLine! + 1);
                const start = docSlice.endLine! + 1;
                onChangeLocator?.({ type: 'lines', startLine: start, endLine: Math.min(docSlice.totalLines!, start + span - 1) });
              }}
            >
              下一段
            </button>
          </> : null}
          <a
            className="dialogue-scene-chip"
            href={attachmentDownloadUrl(roleId, target.attachmentId)}
            download={target.fileName}
          >
            另存为
          </a>
          {onQuote && docSlice ? <button
            type="button"
            className="dialogue-scene-chip"
            onClick={() => {
              onQuote({
                targetKind: 'attachment',
                messageId: target.messageId,
                attachmentId: target.attachmentId,
                locator: docSlice.locator,
                fileName: target.fileName,
                kind: 'document',
                ...(docSlice.content ? { excerpt: docSlice.content.slice(0, 120) } : {}),
              });
              onClose();
            }}
          >
            引用当前位置
          </button> : null}
        </span>
      </div>
      {docLoading ? <p className="dialogue-doc-notice">正在读取文档片段…</p> : null}
      {docError ? <p className="dialogue-doc-notice" role="alert">{docError}</p> : null}
      {docSlice?.note ? <p className="dialogue-doc-notice">{docSlice.note}</p> : null}
      {docSlice && !docLoading ? <pre className="dialogue-doc-content">{docSlice.content || '（该页暂无可显示文本）'}</pre> : null}
    </div> : null}
  </Modal>;
}

export function MessageAttachments({
  roleId,
  messageId,
  attachments,
  onOpenPreview,
  onQuoteAttachment,
}: {
  roleId: string;
  messageId: string;
  attachments: MessageAttachmentView[];
  onOpenPreview?: (target: AttachmentPreviewTarget) => void;
  onQuoteAttachment?: (reference: MessageReferenceInput & { fileName?: string; kind?: MessageAttachmentView['kind'] }) => void;
}) {
  const [localPreview, setLocalPreview] = useState<AttachmentPreviewTarget | null>(null);
  if (attachments.length === 0) return null;
  const open = (target: AttachmentPreviewTarget) => {
    if (onOpenPreview) onOpenPreview(target);
    else setLocalPreview(target);
  };
  const images = attachments.filter(attachment => attachment.kind === 'image');
  const files = attachments.filter(attachment => attachment.kind !== 'image');
  return <div className="dialogue-attachment-list" data-no-advance>
    {files.map(item => item.publication && <PublicationLink key={item.attachmentId} work={{ roleId, ...item.publication }}/>)}
    {images.length > 0 ? <div className="dialogue-attachment-images">
      {images.map(attachment => <button key={attachment.attachmentId} type="button"
        className="dialogue-attachment-image"
        aria-label={`查看图片 ${attachment.fileName}`}
        onClick={() => open({
          mode: 'image',
          messageId,
          attachmentId: attachment.attachmentId,
          fileName: attachment.fileName,
        })}>
        <img src={attachmentUrl(roleId, attachment.attachmentId)} alt={attachment.fileName} loading="lazy" draggable={false} />
      </button>)}
    </div> : null}
    {files.map(attachment => {
      const readable = isReadableDocumentAttachment(attachment.fileName, attachment.kind);
      return <div key={attachment.attachmentId} className="dialogue-attachment-file" data-kind={attachment.kind} data-no-advance>
        <span className="dialogue-attachment-file-icon" aria-hidden="true">
          <Icon name={attachment.kind === 'document' ? 'notebook' : 'folder'} size={18} />
        </span>
        <span className="dialogue-attachment-file-info">
          <span className="dialogue-attachment-file-name">{attachment.fileName}</span>
          <span className="dialogue-attachment-file-meta">{attachmentSizeLabel(attachment.byteSize)}</span>
        </span>
        <span className="dialogue-attachment-file-actions">
          {readable ? <button
            type="button"
            className="dialogue-scene-chip"
            onClick={() => open({
              mode: 'document',
              messageId,
              attachmentId: attachment.attachmentId,
              fileName: attachment.fileName,
            })}
          >
            查看
          </button> : null}
          <a
            className="dialogue-scene-chip"
            href={attachmentDownloadUrl(roleId, attachment.attachmentId)}
            download={attachment.fileName}
          >
            另存为
          </a>
          {onQuoteAttachment ? <button
            type="button"
            className="dialogue-scene-chip"
            onClick={() => onQuoteAttachment({
              targetKind: 'attachment',
              messageId,
              attachmentId: attachment.attachmentId,
              fileName: attachment.fileName,
              kind: attachment.kind,
            })}
          >
            引用
          </button> : null}
        </span>
      </div>;
    })}
    {!onOpenPreview ? <AttachmentViewerModal
      roleId={roleId}
      target={localPreview}
      onClose={() => setLocalPreview(null)}
      onQuote={onQuoteAttachment}
      onChangeLocator={locator => setLocalPreview(current => current?.mode === 'document' ? { ...current, locator } : current)}
    /> : null}
  </div>;
}
