import { prepareFirstPlan } from "./story.js";
import type { Timeline } from "./novel-events.js";
import { defaultStoryPreset } from "./illustration-style.js";
import type { Bookmark, StoryHead, StoryPlan, StoryOptions, Supplement, StoryTurn, StoryVolume } from "./story.js";

/** 只存当时的原文和时间，既不猜测同意，也不把角色的转述或摘要变成玩家指令。 */
export interface StoryTrack {
  seq: number;
  volume?: number;
  at?: number;
  action: string;
}

/** 仅后端使用。公开接口必须显式挑出 head 和 progress。 */
export interface Continuity {
  timeline?: Timeline;
  tracks?: StoryTrack[];
  partyAt?: Omit<StoryTrack, "action"> | undefined;
  memoryAt?: Omit<StoryTrack, "action"> | undefined;
  backstage: string;
  memory: string;
  dwell: number;
  handback: number;
  awaiting?: boolean;
  manualDirection?: { revision: number; value: string };
  appearanceRevision?: number;
  unsettled?: boolean;
  drift?: string[];
  updateLog?: Array<{ seq: number; label: string; previous: string; next: string }>;
  visits: string[];
  supplements?: Array<{ revision: number; changes: Supplement }>;
  corrections?: Array<{ subject: string; detail: string }>;
}
export interface Manuscript {
  head: StoryHead;
  continuity: Continuity;
}
export interface Edition {
  manuscript: Manuscript;
  progress: Bookmark;
}
export function currentVolume(head: StoryHead): StoryVolume {
  return head.volumes[head.volumes.length - 1]!;
}
export function firstEdition(id: string, turnId: string, created: string, proposal: StoryPlan, preferences: StoryOptions) {
  // 在新作品和首帧落下具体画法。旧作品中没有画风字段的分镜仍按历史缺省画法回画。
  const { plan, options } = prepareFirstPlan(proposal, {
    ...preferences, artStyle: preferences.artStyle ?? { preset: defaultStoryPreset },
  });
  const { volume, outline, opening, world, review: _review, ...page } = plan;
  const turn: StoryTurn = {
    ...(options.artStyle && { artStyle: options.artStyle }),
    id: turnId, volume: 1, sequence: 1, imageFrom: 1, frames: opening, action: "", summary: world.summary || page.premise,
    focus: world.focus, place: world.place, clock: world.clock,
    people: world.people.filter(p => p.present).map(p => p.name), created,
  };
  const edition: Edition = {
    manuscript: {
      head: { id, revision: 1, page, world, options, finished: false, validFrom: 1,
        volumes: [{ number: 1, title: volume, outline, chronicle: "", cover: null }] },
      continuity: { backstage: "", memory: "", dwell: 0, handback: 0, visits: world.place ? [world.place] : [] },
    },
    progress: { turnId, frame: 0, offset: 0, draft: "", novel: false, reveal: true, speed: 1 },
  };
  return { turn, edition };
}
