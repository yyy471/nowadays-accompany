// 等待页面提交或纸笺卸载时，用户可能已打开菜单或用键盘移到别处。
// 菜单打开到首项获焦之间也要让出焦点，避免触发菜单的失焦关闭。
export function canRestoreConfigFocus(previous: Element | null): boolean {
  const active = document.activeElement;
  if (active && active !== document.body && active !== previous) return false;
  return !active?.closest('[role="menu"]') &&
    !document.querySelector('[aria-haspopup="menu"][aria-expanded="true"]');
}
