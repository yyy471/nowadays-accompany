/** 房间只保存玩家确认的原件和修订，正文须在角色库中即时重读。 */
export interface RoomMemoryRef {
  evidenceId: string;
  sourceRevision: number;
}

/** 仅用于玩家选择和获准的本人发言，禁止作为房间公开状态返回。 */
export interface RoomMemoryItem extends RoomMemoryRef {
  channel: "phone" | "scene";
  sender: "user" | "assistant";
  createdAt: string;
  text: string;
}
