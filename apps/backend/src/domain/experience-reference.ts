export type ExperienceScope =
  | { kind: "direct"; windowId: string; channel: "scene" | "phone" }
  | { kind: "room"; roomId: string; revision: number }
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
export type ExperienceDerivation = "fact" | "event" | "daily_summary" | "diary" | "reflection" | "stage" | "thread" | "preference";
export const PLAYER_ID = "player";
