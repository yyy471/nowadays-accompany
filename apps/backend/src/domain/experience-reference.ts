export type ExperienceScope =
  | { kind: "direct"; windowId: string; channel: "scene" | "phone" }
  | { kind: "room"; roomId: string; revision: number; channel?: "scene" | "phone" }
  | { kind: "exchange"; sessionId: string }
  | { kind: "autonomy"; wakeId: string };

export interface ExperienceReference {
  evidenceId: string;
  roleId: string;
  scope: ExperienceScope;
  sourceId: string;
  sourceRevision: number;
  actorId?: string;
  recipientIds: readonly string[];
  witnessIds: readonly string[];
  occurredAt: string;
  storyTime?: string;
  contentHash: string;
  status: "completed" | "interrupted" | "revoked";
}

/** 这些投影只能引用 L0，不能相互引用来增加独立来源数。 */
export type ExperienceDerivation = "fact" | "event" | "daily_summary" | "diary" | "reflection" | "stage" | "thread" | "preference"
  | "concern_signal" | "schedule" | "share_candidate" | "formation_unit" | "project_step" | "relationship_episode" | "preference_version" | "thread_observation";
export const PLAYER_ID = "player";

/** 只使用原件记录的渠道，群消息不作同场见闻。 */
export function roomExperienceLabel(channel: "phone" | "scene" | null | undefined) {
  return channel === "phone" ? "手机群聊" : channel === "scene" ? "同场群聊" : "群聊";
}
