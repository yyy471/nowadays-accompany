import { projectRoomHistory, ROOM_STAGE_HISTORY_LIMIT } from "../../src/application/conversation/room-actor.ts";
import { RoomSharedPrefixExperiment } from "../../src/application/conversation/room-shared-prefix-experiment.ts";

// 离线只序列化，不接触服务。也允许传入真实首轮请求快照、换人顺序及独立采集的供应商计量。
export function prefixFixture(protocol = "openai-chat") {
  const cast = [{ roleId: "a", name: "阿澄" }, { roleId: "b", name: "晓枫" }];
  const ids = cast.map(s => s.roleId);
  function line(seq, speaker, content) {
    return { seq, turnId: "turn-" + seq, revision: 1, status: "completed", trigger: speaker ? "director" : "user",
      kind: speaker ? "role" : "user", name: speaker?.name ?? "玩家", speakerRoleId: speaker?.roleId ?? null,
      content, addressedTo: [speaker ? "player" : "a"], before: { cast, background: null, present: ids },
      witnesses: [...ids], sealed: true, deliveryPending: false, segments: [], assetId: null, createdAt: "2026-12-16T11:00:00Z" };
  }
  const history = [line(1, null, "船还没开吗？"), line(2, cast[0], "等退潮。"), line(3, cast[1], "三声。回港。")];
  const actors = cast.map(seat => {
    const input = { roomId: "port", name: "海港", seat: { ...seat, present: true, assetId: null },
      history: structuredClone(history), turn: { ...line(4, seat, ""), status: "generating", sealed: false } };
    const roleId = seat.roleId;
    const card = seat.name + "的作者卡：只写眼前看见的事。";
    const note = "密封日记-" + roleId;
    const identity = { ownerId: roleId, card, privateHistory: [{ ownerId: roleId, text: note }] };
    const route = { provider: protocol === "openai-responses" ? "xai" : "openrouter", protocol,
      baseUrl: "https://offline.invalid/v1", cacheScope: "offline-test", shareable: true };
    const actor = { input, identity, route, independent: { modelName: "offline", system: card + "\n" + note,
      turnContext: "接续第三棒，回应玩家。", tools: [{ name: "recall", description: "查阅", inputSchema: { type: "object" } }] } };
    refreshProjection(actor);
    return actor;
  });
  return { actors, order: ["a", "b", "a", "a", "b"] };
}

export function refreshProjection(actor) {
  const projection = projectRoomHistory(actor.input, ROOM_STAGE_HISTORY_LIMIT);
  actor.independent.messages = [...projection.committed, projection.currentRequest];
}

export function comparePrefixes(trial, enabled = false) {
  const result = new RoomSharedPrefixExperiment(enabled).evaluate(trial);
  // 日志绝不输出原请求、角色卡或私有片段。
  return { mode: result.mode, reason: result.reason, report: result.report };
}
