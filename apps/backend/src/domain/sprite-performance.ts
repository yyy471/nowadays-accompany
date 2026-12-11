import { z } from "zod";

export const spritePerformanceSchema = z.strictObject({
  voice: z.string().trim().min(1).max(100).regex(/^[^\r\n\0]+$/u).optional(),
  motion: z.enum(["lean", "back", "nod", "hop", "shiver"]).optional(),
});
export type SpritePerformance = z.infer<typeof spritePerformanceSchema>;
export type SpriteMotion = NonNullable<SpritePerformance["motion"]>;

/** 差分绑定由角色作者指定。模型给出的语气仅用于未绑定的表情。 */
export function resolveSpritePerformance(
  performance: SpritePerformance | undefined,
  segment: { kind?: string; otherSpeaker?: string },
  modelVoice?: string | null,
) {
  const own = !segment.otherSpeaker;
  return {
    voiceEmotion: own && segment.kind === "speech" ? performance?.voice ?? modelVoice ?? null : null,
    spriteMotion: own ? performance?.motion ?? null : null,
  };
}
