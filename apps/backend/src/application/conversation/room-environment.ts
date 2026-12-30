import { sharedWith } from "../../domain/experience-visibility.js";
import { initialSpace } from "../../domain/room-audience.js";
import { roomEnvironmentAnchor } from "../../domain/room-environment-anchor.js";
import type { RoomBackground, RoomState, RoomTurn } from "../../domain/room-turn.js";
import type { RoomWorldbookRef } from "../../domain/room-worldbook.js";
import type { WorldbookRuntime } from "../../domain/worldbook.js";
import type { RoomStore } from "../../storage/conversation/room-store.js";
import { reentryLedger } from "./room-ledger.js";
import { roomStoryBeat } from "./room-story.js";

export interface RoomEnvironmentSources {
  environmentBook(ref: RoomWorldbookRef): WorldbookRuntime | undefined;
  backgroundCurrent(source: RoomBackground): boolean;
}

/** 导演、演员和原棒画面共用同一听众、幕次和分区的公开原件。手机棒不经过这里。 */
export function roomEnvironment(room: RoomStore, state: RoomState, audience: string[], deps: RoomEnvironmentSources,
    turn?: RoomTurn, options?: { recompute?: boolean; associationUsed?: boolean }) {
  const space = state.spatialState ?? initialSpace(state);
  const zoneId = turn?.before?.zoneId ?? space.focusZoneId;
  const sceneGeneration = turn?.before?.boundary?.generation ?? state.boundary?.generation ?? 0;
  const history = room.recent(turn?.seq, 16, true).filter(t => sharedWith(t.witnesses, audience));
  const beat = roomStoryBeat({ ...state, channel: "scene" }, history);
  const image = turn?.status === "completed";
  const unconfirmed = !image && beat.sceneEntry && !beat.declaredPlace;
  const sharedScene = !state.sceneScope || sharedWith(state.sceneScope.witnesses, audience);
  const current = sharedScene ? state.ledger : !state.sceneScope?.paused && !space.revision
    ? reentryLedger(state.ledger, audience) : undefined;
  const ledger = turn ? turn.afterLedger ?? turn.before?.ledger : current;
  const material = turn ? turn.segments.slice().reverse().find(s => s.background)?.background ?? turn.before?.background :
    sharedScene ? state.background : null;
  const valid = material && deps.backgroundCurrent(material);
  const latest = history.at(-1);
  const sameScene = latest && latest.channel !== "phone" && latest.before?.zoneId === zoneId &&
    (latest.boundary?.generation ?? latest.before?.boundary?.generation ?? 0) === sceneGeneration &&
    (latest.audienceSnapshot?.audienceEpoch ?? 0) === (state.audienceEpoch ?? 0);
  const ref = state.sharedWorldbook;
  const book = ref && state.seats.some(s => s.roleId === ref.roleId) && deps.environmentBook(ref);
  const frozen = image && !options?.recompute ? turn.environmentUsage : undefined;
  const associationUsed = options?.associationUsed ?? frozen?.associationUsed;
  return roomEnvironmentAnchor({
    sceneGeneration, zoneId, zoneLabel: space.zones.find(z => z.zoneId === zoneId)?.name ?? "现场",
    audienceEpoch: turn?.audienceSnapshot?.audienceEpoch ?? state.audienceEpoch ?? 0,
    ledger: unconfirmed ? undefined : ledger,
    change: unconfirmed ? { storyTime: ledger?.timeAndScene.storyTime ?? "" } :
      sameScene && sharedScene && ledger ? latest.afterLedger?.timeAndScene : undefined,
    speech: sameScene ? latest.content : undefined,
    background: !unconfirmed && valid ? material : undefined,
    shared: book && ref ? { ref, book } : undefined,
    prior: book ? room.environmentUsageBefore(turn?.seq) : undefined,
    ...(frozen && { frozen }),
    ...(associationUsed && { associationUsed }),
  });
}
