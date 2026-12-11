import type { DragEvent } from 'react';

/** 只响应系统文件拖放，不拦截应用内排序、选区和链接。点击与拖放由页面交给同一处理函数。 */
export function fileDropProps(receive: (files: File[], target: HTMLElement) => void, disabled = false) {
  const accept = (event: DragEvent<HTMLElement>) => {
    if (!event.dataTransfer.types.includes('Files')) return false;
    event.preventDefault();
    event.stopPropagation();
    const zone = event.currentTarget;
    if (!zone.contains(event.target as Node)) return false;
    const parent = zone.parentElement?.closest<HTMLElement>('[data-file-drop]');
    if (parent) delete parent.dataset.fileDrop;
    if (!disabled && !zone.closest('[inert], [hidden]')) return true;
    delete zone.dataset.fileDrop;
    event.dataTransfer.dropEffect = 'none';
    return false;
  };
  return {
    onDragOver(event: DragEvent<HTMLElement>) {
      if (!accept(event)) return;
      event.dataTransfer.dropEffect = 'copy';
      event.currentTarget.dataset.fileDrop = 'active';
    },
    onDragLeave(event: DragEvent<HTMLElement>) {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
      delete event.currentTarget.dataset.fileDrop;
    },
    onDrop(event: DragEvent<HTMLElement>) {
      delete event.currentTarget.dataset.fileDrop;
      if (!accept(event)) return;
      const files = Array.from(event.dataTransfer.files);
      if (files.length) receive(files, event.currentTarget);
    },
  };
}
