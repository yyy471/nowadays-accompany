import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { PreferenceProposal } from "../../src/domain/learned-preference.js";
import { createBackendApp, listen } from "../../src/bootstrap/app.js";
import { parseBackendConfig } from "../../src/bootstrap/config.js";
import { loadAgentTools } from "../../src/application/conversation/agent-tools.js";
import { CharacterThreadService } from "../../src/application/memory/character-thread-service.js";
import { LearnedPreferenceService } from "../../src/application/memory/learned-preference-service.js";
import { MemoryService } from "../../src/application/memory/memory-service.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import { CharacterThreadStore } from "../../src/storage/memory/character-thread-store.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { createFixture, createFixtureWithModel } from "../fixtures/conversation-fixture.js";
import { api, errorCode, start } from "../fixtures/fixture-http.js";
import { teaEvidence } from "../fixtures/interaction-evidence.js";

const now = "2026-11-04T10:00:00.000Z";

test("DL-271 整理、HTTP 来源回查、并发锁定、删除、晚间反思和真实角色库重启", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const base = await start(f);
  const route = "/v1/roles/" + roleId + "/learned-preferences";
  const { proposal, workspaceDir } = await app.roleAccess.withStoreAsync(roleId, async ({ business, paths }) => {
    const proposal = teaEvidence(business, roleId, windowId);
    const memory = new MemoryService(new MemoryStore(business.db), {
      async form() {
        return {
          operations: [], learnedPreferences: [proposal], characterThreads: [{
            kind: "promise", subjectIds: ["player"],
            description: "明天一起喝红茶", storyDeadline: "明天", salience: 0.9, sourceEvidenceIds: [proposal.sourceEvidenceIds[0]]
          }]
        };
      }
    }, { now: () => new Date(now) });
    memory.enqueueManual(roleId);
    assert.equal((await memory.runBatch(roleId, { includeAllPending: true })).status, "completed");
    assert.equal(business.db.prepare("SELECT count(*) FROM character_threads").pluck().get(), 1);
    return { proposal, workspaceDir: paths.workspaceDir };
  });
  const list = await api(base, "GET", route);
  assert.equal(list.status, 200);
  const [item] = list.body.items as { preferenceId: string; revision: number; locked: boolean; sources: { evidenceId: string; excerpt: string }[] }[];
  assert.equal(item?.locked, false);
  assert.equal(item.sources.length, 3);
  assert.match(item.sources[0]!.excerpt, /喜欢和你喝红茶/);
  const evidence = await api(base, "GET", "/v1/roles/" + roleId + "/memory/evidence/" + item.sources[0]!.evidenceId);
  assert.match(evidence.raw, /喜欢和你喝红茶/);
  const path = route + "/" + item.preferenceId;
  assert.equal((await api(base, "PATCH", path, { locked: true })).status, 400);
  assert.equal((await api(base, "DELETE", path, {})).status, 400);
  assert.equal((await api(base, "PATCH", path, { expectedRevision: item.revision, locked: true, description: "偷偷改写" })).status, 400);
  const writers = await Promise.all([1, 2].map(() => api(base, "PATCH", path, { expectedRevision: item.revision, locked: true })));
  assert.deepEqual(writers.map(r => r.status).sort(), [200, 409]);
  assert.equal(errorCode(writers.find(r => r.status === 409)!), "PREFERENCE_REVISION_CONFLICT");
  const locked = writers.find(r => r.status === 200)!;
  assert.equal(locked.body.status, "locked");
  assert.equal((await api(base, "DELETE", path, { expectedRevision: item.revision })).status, 409);
  const unlocked = await api(base, "PATCH", path, { expectedRevision: locked.body.revision, locked: false });
  assert.equal(unlocked.body.status, "active");
  const revision = unlocked.body.revision;
  const deleted = await api(base, "DELETE", path, { expectedRevision: revision });
  assert.equal(deleted.body.status, "deleted");
  assert.equal((await api(base, "DELETE", path, { expectedRevision: revision })).status, 409);
  const catalog = await loadAgentTools({
    roleId, roleAccess: app.roleAccess, appRoot: f.root, workspaceDir, appStore: app.appStore,
    audience: directAudience(roleId, windowId, "scene"), memory: app.services.memory, reflection: true
  });
  try {
    const write = catalog.tools.find(tool => tool.name === "memory_write")!;
    const result = await write.execute({ action: "propose_preference", preference: { ...proposal, description: "总喜欢红茶" } },
      { roleId, windowId, executionId: randomUUID(), taskId: null, signal: new AbortController().signal });
    assert.equal(result.status, "success");
    assert.doesNotMatch(JSON.stringify(result), /红茶|deleted|suppressed/);
  } finally { await catalog.close(); }
  assert.deepEqual((await api(base, "GET", route)).body.items, []);
  await app.close();
  const next = createBackendApp(parseBackendConfig(["--app-root", f.root, "--port", "0"]),
    { disableMemoryRuntime: true, disablePresetAssistant: true, now: () => new Date("2026-11-05T20:00:00.000Z") });
  try {
    const port = await listen(next.server, 0, "127.0.0.1");
    next.services.memory.proposePreference(roleId, { ...proposal, description: "又想喝红茶" }, directAudience(roleId, windowId, "scene"));
    assert.deepEqual((await api("http://127.0.0.1:" + port, "GET", route)).body.items, []);
    next.roleAccess.withStore(roleId, ({ business }) => {
      assert.equal(business.db.prepare("SELECT count(*) FROM preference_suppressions").pluck().get(), 1);
      assert.equal(business.db.prepare("SELECT status FROM learned_preferences").pluck().get(), "deleted");
    });
  } finally { await next.close(); }
});

test("次日晚间真实唤醒只开放候选工具，旧经历改写不能恢复用户删除项", async t => {
  let clock = "2026-11-04T02:00:00.000Z";
  let proposal: PreferenceProposal;
  let submitted = false;
  let acknowledged = false;
  const f = createFixtureWithModel({
    async *stream(request) {
      const write = request.tools.find(tool => tool.name === "memory_write");
      const allowed = JSON.stringify(write ?? {}).includes("propose_preference");
      if (request.tools.some(tool => tool.name === "autonomy_share")) {
        assert.ok(allowed);
        assert.doesNotMatch(request.turnContext ?? "", /【相处偏好】/);
        if (!submitted) {
          submitted = true;
          yield {
            type: "tool_call", callId: "evening-retry", name: "memory_write",
            arguments: { action: "propose_preference", preference: { ...proposal, description: "相处时喜欢红茶" } }
          };
          yield { type: "completed", stopReason: "tool_calls" };
          return;
        }
        acknowledged = request.messages.some(m => m.role === "tool" && m.content.includes("submitted"));
      } else assert.equal(allowed, false);
      yield { type: "text_delta", text: "今天很安静。" };
      yield { type: "completed", stopReason: "stop" };
    },
  }, {
    now: () => new Date(clock), timeZone: "Asia/Shanghai",
    autonomyReflection: {
      idleBaseMs: 48 * 3_600_000, idleJitterMaxMs: 0, eveningJitterMaxMs: 0,
      startupDelayBaseMs: 0, startupJitterMaxMs: 0
    },
  });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  proposal = app.roleAccess.withStore(roleId, ({ business }) => {
    const original = teaEvidence(business, roleId, windowId);
    const service = new LearnedPreferenceService(business.db, roleId);
    const p = service.propose(original, clock)!;
    service.manage(p.preferenceId, p.revision, "delete", clock);
    return original;
  });
  clock = "2026-11-05T02:00:00.000Z";
  app.conversation.submitMessage(roleId, windowId, {
    content: "去公园走走吧。", submissionId: randomUUID(), sourcePlatform: "nowadays",
  });
  await app.conversation.waitForIdle(roleId);
  clock = "2026-11-05T13:05:00.000Z";
  assert.equal(app.conversation.reflection.dueReflection(roleId)?.kind, "evening");
  app.conversation.refreshWakeTimer(roleId);
  const deadline = Date.now() + 10_000;
  while (!acknowledged && Date.now() < deadline) await wait(20);
  await app.conversation.waitForIdle(roleId);
  assert.ok(submitted && acknowledged);
  assert.ok(app.services.autonomy.listWakes(roleId).some(w =>
    w.wakeId.startsWith("reflection:evening:") && w.status === "completed"));
  assert.deepEqual(app.services.memory.listLearnedPreferences(roleId), []);
  app.roleAccess.withStore(roleId, ({ business }) => {
    assert.equal(business.db.prepare("SELECT count(*) FROM learned_preferences WHERE status<>'deleted'").pluck().get(), 0);
  });
});

test("直聊最终模型请求只用软性尾部，投递后冷却，删除后下一轮不再带偏好", async t => {
  const wire: string[] = [];
  const f = createFixtureWithModel({
    async *stream(req) {
      assert.doesNotMatch(req.system, /可自然忽略的牵挂|【相处偏好】/);
      wire.push(req.turnContext ?? "");
      yield { type: "text_delta", text: "好的。" };
      yield { type: "completed", stopReason: "stop" };
    }
  });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const send = async (content: string) => {
    app.conversation.submitMessage(roleId, windowId, { content, sourcePlatform: "nowadays", submissionId: randomUUID() });
    await app.conversation.waitForIdle(roleId);
  };
  await send("早上好");
  assert.doesNotMatch(wire.join(""), /可自然忽略的牵挂|【相处偏好】/);
  wire.length = 0;
  const { thread, pref } = app.roleAccess.withStore(roleId, ({ business }) => {
    const proposal = teaEvidence(business, roleId, windowId);
    const pref = new LearnedPreferenceService(business.db, roleId).propose(proposal, now)!;
    const thread = new CharacterThreadService(business.db, roleId).propose({
      kind: "promise", subjectIds: ["player"],
      description: "周末带红茶去公园", salience: 1, sourceEvidenceIds: [proposal.sourceEvidenceIds[0]!]
    }, now)!;
    return { thread, pref };
  });
  await send("红茶准备好了吗");
  assert.match(wire.join(""), /可自然忽略的牵挂.*涉及.*用户.*周末带红茶去公园/);
  assert.match(wire.join(""), /【相处偏好】.*见面时偏爱红茶/);
  app.roleAccess.withStore(roleId, ({ business }) => {
    assert.ok(new CharacterThreadStore(business.db, roleId).get(thread.threadId)?.lastRaisedAt);
  });
  app.services.memory.manageLearnedPreference(roleId, pref.preferenceId, pref.revision, "delete");
  wire.length = 0;
  await send("再说说红茶吧");
  assert.doesNotMatch(wire.join(""), /可自然忽略的牵挂|【相处偏好】/);
});
