import { initialSpace, inFocus } from "../../domain/room-audience.js";
import { continuityFacts } from "../../domain/room-continuity.js";
import { roomDateJump } from "../../domain/player-input.js";
import type { RoomLedger, RoomSeat, RoomState, RoomTurn } from "../../domain/room-turn.js";
import { withoutDepartedRoomSeats } from "./room-ledger.js";

export function departureEpochs(state: RoomState, ids: readonly string[]) {
  return Object.fromEntries(ids.map(id => [id, state.reentry?.[id]?.departureEpoch ?? 0]));
}

export function departedAfter(state: RoomState, turn: RoomTurn, id: string) {
  return !!state.departedSinceTurn?.includes(id) ||
    (state.reentry?.[id]?.departureEpoch ?? 0) !== (turn.departureEpochs?.[id] ?? 0);
}

/** 场记可能漏记拿起或放下。只接受已经发表、由本人完成的动作，不从对话和其他人的讲述推断。 */
export function reconcileCarry(turn: RoomTurn) {
  if (!turn.speakerRoleId || turn.channel === "phone" || !turn.afterLedger) return;
  const name = "role:" + turn.speakerRoleId;
  let person = turn.afterLedger.positions.find(p => p.name === name);
  for (const fact of continuityFacts(turn)) {
    if (fact.domain !== "item") continue;
    if (fact.state === "held") {
      if (!person) {
        person = { name, kind: "role", position: "", action: "", mood: "", holding: "", appearanceDelta: "" };
        turn.afterLedger.positions.push(person);
      }
      if (!person.holding) person.holding = fact.key;
    } else if (person?.holding && (fact.state === "placed" || fact.state === "returned")) {
      person.holding = person.holding.split(/[、，,]/u).filter(item => !item.includes(fact.key)).join("、");
    }
  }
}

export function leaveScene(state: RoomState, seat: RoomSeat, latest: RoomTurn | undefined, now: Date) {
  const id = seat.roleId, space = state.spatialState ?? initialSpace(state);
  const prior = state.reentry?.[id];
  const clock = state.ledger?.timeAndScene;
  const holding = state.ledger?.positions.find(p => p.name === "role:" + id)?.holding.trim();
  const held = holding && !/^(?:无|空|空手|没有|未持有|无持物|无物品)$|放在|放下|搁在|留在|不在手|已交给/u.test(holding);
  (state.reentry ??= {})[id] = {
    departureEpoch: (prior?.departureEpoch ?? 0) + 1,
    ...(latest && { sourceTurnId: latest.turnId }), subLocation: clock?.subLocation ?? "",
    departedAtSequence: latest?.seq ?? 0, sourceRevision: latest?.revision ?? 0,
    lastZoneId: space.assignments[id] ?? space.focusZoneId, lastOutfitId: seat.outfitId ?? null,
    lastCarryRefs: held ? [holding] : [], confidence: held ? "confirmed" : "last_known",
    sceneGeneration: state.boundary?.generation ?? 0, location: clock?.location ?? "",
    storyTime: clock?.storyTime ?? "", departedAt: now.toISOString(),
  };
  if (!state.departedSinceTurn?.includes(id)) (state.departedSinceTurn ??= []).push(id);
  if (state.ledger) {
    const remaining = state.seats.filter(s => s.roleId !== id).map(s => s.roleId);
    state.ledger = { ...withoutDepartedRoomSeats(state.ledger, remaining)!, spatialRelations: "" };
  }
}

type FindTurn = (turnId: string) => RoomTurn | undefined;

function validCarry(state: RoomState, seat: RoomSeat, epoch: number, now: Date, find?: FindTurn) {
  const id = seat.roleId, prior = state.reentry?.[id];
  if (!prior || prior.confidence !== "confirmed" || prior.departureEpoch !== epoch || !prior.lastCarryRefs.length ||
      !seat.present || state.channelOnly?.[id] === "phone" || !inFocus(state,id)) return false;
  const source = prior.sourceTurnId && find?.(prior.sourceTurnId);
  if (prior.departedAtSequence || prior.sourceRevision || prior.sourceTurnId) {
    if (!source || source.deleted || source.status !== "completed" || source.channel === "phone" ||
        source.seq <= 0 || source.revision <= 0 || source.seq !== prior.departedAtSequence ||
        source.revision !== prior.sourceRevision || source.turnId !== prior.sourceTurnId) return false;
  }
  const time = state.ledger?.timeAndScene, space = state.spatialState ?? initialSpace(state);
  const elapsed = now.getTime() - Date.parse(prior.departedAt);
  const day = (s: string) => s.match(/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}|(?:周|星期|礼拜)[一二三四五六日天]|第[一二三四五六七八九十\d]+天/u)?.[0];
  return !!time && space.assignments[id] === prior.lastZoneId && time.location === prior.location &&
    time.subLocation === prior.subLocation && (state.boundary?.generation ?? 0) === prior.sceneGeneration &&
    (seat.outfitId ?? null) === prior.lastOutfitId && elapsed >= 0 && elapsed < 86_400_000 &&
    (time.storyTime === prior.storyTime || !roomDateJump(time.storyTime, prior.storyTime) &&
      !/次日|翌日|隔天|[天日周月年]后/u.test(time.storyTime) && day(time.storyTime) === day(prior.storyTime));
}

/** 只从本人的随身物重建空白记录。回场证明仅供下一次现场投影使用。 */
export function returnToScene(state: RoomState, seat: RoomSeat, now: Date, find?: FindTurn) {
  const id = seat.roleId, prior = state.reentry?.[id];
  if (!prior || prior.returnEpoch !== undefined) return;
  if (!validCarry(state,seat,prior.departureEpoch,now,find) || state.ledger!.positions.some(p => p.name === "role:"+id)) {
    prior.confidence = "last_known";
    return;
  }
  prior.returnEpoch = prior.departureEpoch;
  state.ledger!.positions.push({ name: "role:" + id, kind: "role", position: "", action: "", mood: "",
    holding: prior.lastCarryRefs.join("、"), appearanceDelta: "" });
}

export function visibleCarry(state: RoomState, ledger: RoomLedger | undefined, returning: ReadonlyMap<string,number>,
    now: Date, find: FindTurn, consumeProof = true) {
  for (const [id,epoch] of returning) {
    const prior = state.reentry?.[id], seat = state.seats.find(s => s.roleId === id);
    if (!prior || prior.returnEpoch === undefined || !seat) continue;
    const current = state.ledger?.positions.find(p => p.name === "role:"+id);
    const projected = ledger?.positions.find(p => p.name === "role:"+id);
    const carry = prior.lastCarryRefs.join("、");
    // 初始人工场记没有来源棒，只能在原有听众内续接，不能作为扩大投影的凭据。
    const valid = prior.returnEpoch === epoch && (!ledger || !!prior.sourceTurnId) && validCarry(state, seat, epoch, now, find);
    if (!valid) {
      if (current?.holding === carry) current.holding = "";
      if (projected?.holding === carry) projected.holding = "";
    } else if (current?.holding && current.holding === carry && projected) {
      projected.holding = current.holding;
    }
    // 玩家先发言仅验证与隔离，不提前消耗回场一次性持物凭据；无效凭据仍立即作废。
    if (!valid || consumeProof) {
      delete prior.returnEpoch;
      prior.confidence = "last_known";
    }
  }
}

export function validateRestoredScene(state: RoomState, turn: RoomTurn) {
  if (turn.channel === "phone") return;
  const present: string[] = [];
  for (const seat of state.seats) {
    const id = seat.roleId;
    if (departedAfter(state, turn, id)) {
      const prior = state.reentry?.[id];
      if (prior && prior.departedAtSequence >= turn.seq) prior.confidence = "last_known";
    } else if (seat.present && state.channelOnly?.[id] !== "phone" && inFocus(state, id)) present.push(id);
  }
  if (state.ledger) state.ledger = withoutDepartedRoomSeats(state.ledger, present)!;
}
