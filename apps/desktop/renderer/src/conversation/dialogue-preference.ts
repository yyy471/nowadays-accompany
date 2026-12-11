export function readPreference(name: string): boolean {
  try { return localStorage.getItem(`nowadays-dialogue-${name}`) === '1'; } catch { return false; }
}
export function savePreference(name: string, value: boolean): void {
  try { localStorage.setItem(`nowadays-dialogue-${name}`, value ? '1' : '0'); } catch { /* 当前会话仍保留偏好。 */ }
}
