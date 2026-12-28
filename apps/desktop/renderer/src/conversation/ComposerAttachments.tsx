import { Icon, IconButton } from '../ui';
import { attachmentSizeLabel, attachmentUrl, canRetryDraftAttachment, type DraftAttachment } from './attachments';

/**
 * DL-232：发送前的附件预览条。
 *
 * 上传与正式发送分开：这里只管理暂存项，发送时按展示顺序提交 attachmentIds。
 * 失败项可单独重试或移除；图片在未上传完成前用本地 object URL 预览。
 */
export function ComposerAttachments({
  roleId,
  items,
  onRemove,
  onRetry,
  onMove,
}: {
  roleId: string;
  items: DraftAttachment[];
  onRemove: (localId: string) => void;
  onRetry: (localId: string) => void;
  onMove: (localId: string, direction: -1 | 1) => void;
}) {
  if (items.length === 0) return null;
  return <ul className="dialogue-composer-attachments" aria-label="待发送附件">
    {items.map((item, index) => {
      const preview = item.kind === 'image'
        ? item.attachmentId ? attachmentUrl(roleId, item.attachmentId) : item.previewUrl
        : undefined;
      return <li key={item.localId} className="dialogue-composer-attachment" data-status={item.status}>
        <span className="dialogue-composer-attachment-thumb" data-kind={item.kind}>
          {preview
            ? <img src={preview} alt="" draggable={false} />
            : <Icon name={item.kind === 'document' ? 'notebook' : 'folder'} size={18} />}
          {item.status === 'uploading' ? <span className="spinner" aria-hidden="true" /> : null}
        </span>
        <span className="dialogue-composer-attachment-info">
          <span className="dialogue-composer-attachment-name" title={item.fileName}>{item.fileName}</span>
          <span className="dialogue-composer-attachment-meta">
            {item.status === 'uploading'
              ? '正在上传…'
              : item.status === 'failed'
                ? item.errorText ?? '上传失败，可重试或移除'
                : attachmentSizeLabel(item.byteSize)}
          </span>
        </span>
        <span className="dialogue-composer-attachment-actions">
          {canRetryDraftAttachment(item) ? <button type="button" className="dialogue-scene-chip" onClick={() => onRetry(item.localId)}>重试</button> : null}
          {items.length > 1 && <><IconButton className="dialogue-composer-attachment-move" icon="chev-left"
            label="向前移动附件" disabled={index === 0} onClick={() => onMove(item.localId, -1)} />
          <IconButton className="dialogue-composer-attachment-move" icon="chev-right"
            label="向后移动附件" disabled={index === items.length - 1} onClick={() => onMove(item.localId, 1)} /></>}
          <IconButton className="dialogue-composer-attachment-remove" icon="close"
            label={`移除附件 ${item.fileName}`} onClick={() => onRemove(item.localId)} />
        </span>
      </li>;
    })}
  </ul>;
}
