import { AppError } from "../../domain/errors.js";
import { sharedWith } from "../../domain/experience-visibility.js";
import { invalidatesPlan, publicTurn, type DisclosureProof } from "../../domain/room-knowledge.js";
import { observationHash, roomSourceHash } from "../../domain/room-observation.js";
import type { RoomSeat, RoomTurn } from "../../domain/room-turn.js";
import type { RoomStore } from "../../storage/conversation/room-store.js";
import { judgePrivately, privateOutputGuard } from "./room-private-judgement.js";

export { publicTurn } from "../../domain/room-knowledge.js";

export function actorSeatForDisclosure(room: RoomStore, seat: RoomSeat, turn: RoomTurn) {
  const result = { ...seat };
  const epoch = turn.audienceSnapshot?.audienceEpoch ?? 0;
  if (seat.summary && ((seat.summaryEpoch ?? 0) !== epoch ||
      !sharedWith(seat.summaryWitnessIds ?? [], turn.witnesses) || !sharedWith(turn.witnesses, seat.summaryWitnessIds ?? []))) {
    delete result.summary;
    delete result.summaryWitnessIds;
    delete result.summaryEpoch;
    delete result.summarizedThrough;
  }
  const scene = seat.privateScene;
  const source = scene?.source && room.resolveObservation(scene.source);
  const proven = source && scene?.source && source.seq < turn.seq && source.speakerRoleId === seat.roleId &&
    source.status === "completed" && source.audienceSnapshot?.playerWitnessed !== false &&
    observationHash(source) === scene.source.sourceHash && sharedWith(source.witnesses, turn.witnesses) &&
    sharedWith(scene.witnessIds ?? [], turn.witnesses) && scene.audienceEpoch === epoch;
  if (!proven) {
    delete result.privateScene;
    delete result.subtext;
    delete result.mood;
    delete result.attire;
    // 旧提议有明确棒号时仍可按共同原件复核，其他无来源自由文本不带到新场合。
    if (scene && !scene.source && !epoch) {
      const goals = scene.goals.filter(g => g.lastStep?.source === "self" && g.lastStep.step === "proposal");
      if (goals.length) result.privateScene = { goals, characterProfiles: [], notes: [],
        relationshipAndTone: { tone: "", relationshipDynamics: "" } };
    }
  }
  return result;
}

export function disclosureProof(room: RoomStore, turn: RoomTurn): DisclosureProof {
  const actorId = turn.speakerRoleId!;
  const audienceEpoch = turn.audienceSnapshot?.audienceEpoch ?? 0;
  const scopeKey = turn.audienceSnapshot?.scopeKey ?? roomSourceHash([turn.channel, turn.witnesses]);
  return { roomId: room.info.roomId, actorId, turnId: turn.turnId, revision: turn.revision, audienceEpoch, scopeKey,
    policyVersion: 1, evidenceRevision: room.knowledge.revision(turn.seq),
    sourceHash: roomSourceHash([room.sourceRevision(actorId, turn.seq), turn.witnesses, turn.addressedTo, turn.channel,
      turn.before, turn.replyToTurnId, turn.replyToRevision, turn.beatIntent, room.stagePolicy(),
      room.read().seats.find(s => s.roleId === actorId)?.privateScene]) };
}

const stale = () => new AppError(409, "ROOM_DISCLOSURE_CHANGED", "本棒的听众或依据已变化，停止发表");

export function projectRoomContext(room: RoomStore, turn: RoomTurn, seat: RoomSeat, limit: number,
    audienceCurrent: () => boolean, continuing: boolean) {
  const epoch = turn.audienceSnapshot?.audienceEpoch ?? 0;
  if (!audienceCurrent() || !turn.witnesses.includes(seat.roleId) || turn.audienceSnapshot?.playerWitnessed === false ||
      turn.addressedTo?.some(id => id !== "player" && !turn.witnesses.includes(id))) throw stale();
  const personal = room.personalHistory(seat.roleId, turn.seq, limit);
  const disclosed = room.publicHistory(seat.roleId, turn.witnesses, turn.seq, limit, epoch);
  const project = (t: RoomTurn) => publicTurn(t, turn.witnesses, epoch, seat.roleId);
  const constraints = judgePrivately(personal, disclosed);
  const safe = privateOutputGuard(personal, disclosed, ref => room.personalEarlierLine(seat.roleId, turn.seq, ref));
  const proof = disclosureProof(room, turn);
  if ((continuing && !turn.disclosureProof) || (turn.disclosureProof && roomSourceHash(turn.disclosureProof) !== roomSourceHash(proof))) throw stale();
  turn.disclosureProof = proof;
  room.update(turn);
  let stamp = room.changeStamp();
  const check = (text?: string) => {
    if (text && !safe(text)) throw stale();
    const next = room.changeStamp();
    if (!audienceCurrent()) throw stale();
    if (next === stamp) return;
    const current = room.latest();
    if (!current || current.status !== "generating" || current.deleted || current.sealed ||
        roomSourceHash(disclosureProof(room, current)) !== roomSourceHash(proof)) throw stale();
    stamp = next;
  };
  const blocked = new Set(personal.facts.filter(f => invalidatesPlan(f.operation))
    .flatMap(f => f.sources.map(ref => ref.turnId)));
  const canUsePlan = (sourceId: string) => !blocked.has(sourceId);
  // 执行层只需要棒前外观。撤回复原件及披露凭据都留在宿主。
  const { previousScene, priorSpace, budgetEvent, disclosureProof: proofRecord, seatSnapshot, preSeat,
    environmentUsage, audienceDetails, departureEpochs, ...actorTurn } = turn;
  const acting: RoomTurn = actorTurn;
  if (preSeat) acting.preSeat = { roleId: preSeat.roleId, name: preSeat.name, present: true, assetId: preSeat.assetId,
    ...(preSeat.homeAssetId && { homeAssetId: preSeat.homeAssetId }), ...(preSeat.outfitId && { outfitId: preSeat.outfitId }) };
  const published = () => { stamp = room.changeStamp(); };
  return { actorTurn: acting, history: disclosed.history, seat: actorSeatForDisclosure(room, seat, turn),
    constraints, check, project, canUsePlan, published };
}
