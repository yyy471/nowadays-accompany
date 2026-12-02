/**
 * 点击消息区是否应推进下一句。
 *
 * 按钮、链接、输入框、可拖动控件和已选中的文字保留各自的交互；
 * 其余空白、正文与动作文字都可以推进。
 */

const INTERACTIVE_SELECTOR =
  'button, a, input, textarea, select, label, [contenteditable], [role="menu"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="dialog"], .dialogue-message-edit, .dialogue-round-tools, .dialogue-wait-notice, [data-no-advance]';

const KEYBOARD_IGNORE_SELECTOR =
  'button, a[href], input, textarea, select, summary, [contenteditable], [role="button"], [role="switch"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="slider"], [role="textbox"], [data-no-advance], .studio-header, .studio-dock, .dialogue-pane-toolbar';

export function shouldAdvanceFromClick(
  target: EventTarget | null,
  hasSelection: boolean,
): boolean {
  if (hasSelection) return false;
  const element =
    target !== null &&
    typeof target === 'object' &&
    'closest' in target &&
    typeof (target as Element).closest === 'function'
      ? (target as Element)
      : null;
  return element === null || element.closest(INTERACTIVE_SELECTOR) === null;
}

/** 焦点在消息区时按 Enter / 空格推进。 */
export function shouldAdvanceFromKey(
  key: string,
  target: EventTarget | null,
  currentTarget: EventTarget | null,
): boolean {
  return (key === "Enter" || key === " ") && target === currentTarget;
}

/** 对话页全局按空格 / Enter 推进，避开输入、按钮、菜单、浮层及外壳栏。 */
export function shouldAdvanceFromGlobalKey(input: {
  key: string;
  target: EventTarget | null;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  blocked?: boolean;
}): boolean {
  if (input.blocked || input.defaultPrevented || input.isComposing || input.repeat) return false;
  if (input.altKey || input.ctrlKey || input.metaKey || input.shiftKey) return false;
  if (input.key !== "Enter" && input.key !== " ") return false;
  const element =
    input.target !== null &&
    typeof input.target === 'object' &&
    'closest' in input.target &&
    typeof (input.target as Element).closest === 'function'
      ? (input.target as Element)
      : null;
  return element === null || element.closest(KEYBOARD_IGNORE_SELECTOR) === null;
}
