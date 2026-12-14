import type { KeyboardEvent } from 'react';

/** 输入法选词保留默认行为，按住回车也只提交第一次。 */
export function sendOnEnter(event: KeyboardEvent<HTMLTextAreaElement>, composing: boolean, submit: () => void) {
  if (event.defaultPrevented || event.key !== 'Enter' || event.shiftKey || composing ||
      event.nativeEvent.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!event.repeat) submit();
}

export function clipboardFiles(data: DataTransfer) {
  const files = Array.from(data.items).filter(item => item.kind === 'file')
    .map(item => item.getAsFile()).filter((file): file is File => !!file);
  return files.length ? files : Array.from(data.files);
}
