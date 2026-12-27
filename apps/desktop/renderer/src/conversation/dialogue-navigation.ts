import type { RoomChannel } from './room-sync';

export type ConversationMode = 'single' | 'group';
export type RoomPosition = {
  channel?: RoomChannel;
  read?: { key: string; index: number; chars: number };
  phoneScroll?: number;
  sceneScroll?: number;
  editing?: boolean;
};

/** 仅显式进入才记住模式。对话内容、草稿和逐句位置不落到外观偏好里。 */
export function createDialogueNavigation(storage?: Pick<Storage, 'getItem' | 'setItem'>) {
  const key = 'nowadays.dialogue.destination.v1';
  let mode: ConversationMode | null = null;
  let roomId = '';
  let recentId = '';
  const positions = new Map<string, RoomPosition>();
  try {
    storage ??= window.localStorage;
    const saved = JSON.parse(storage.getItem(key) || '{}');
    if (saved.mode === 'single' || saved.mode === 'group') mode = saved.mode;
    if (typeof saved.roomId === 'string' && saved.roomId) {
      roomId = recentId = saved.roomId;
      if (saved.channel === 'scene' || saved.channel === 'phone') positions.set(roomId, { channel: saved.channel });
    }
  } catch { /* 损坏或不可写的偏好不阻塞对话。 */ }
  function persist() {
    try { storage?.setItem(key, JSON.stringify({ mode, roomId, channel: positions.get(roomId)?.channel })); }
    catch { /* 继续使用当前会话内的导航记录。 */ }
  }
  return {
    get mode() { return mode; },
    get roomId() { return roomId; },
    get recentId() { return recentId; },
    choose(next: ConversationMode) { mode = next; persist(); },
    directory() { roomId = ''; persist(); },
    enter(id: string, channel?: RoomChannel) {
      roomId = recentId = id;
      const position = positions.get(id) ?? { channel };
      positions.set(id, position);
      persist();
      return position;
    },
    rememberChannel(id: string, channel: RoomChannel) {
      const position = positions.get(id);
      if (!position || position.channel === channel) return;
      position.channel = channel;
      if (roomId === id) persist();
    },
  };
}
export type DialogueNavigation = ReturnType<typeof createDialogueNavigation>;
