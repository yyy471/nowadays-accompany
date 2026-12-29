import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import type { ModelPort, ModelRequest } from "../../src/domain/model.js";
import { StageVerificationStore } from "../../src/storage/conversation/stage-verification-store.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { createFixtureWithModel, deferred } from "../fixtures/conversation-fixture.js";
import { scriptedProof } from "../fixtures/stage-proof.js";

function workflow(t: TestContext, minimum: number, options: {
  counter?: () => Promise<string>; enabled?: boolean; cap?: number; truncate?: boolean; truncateCounter?: boolean; requiresReceipt?: boolean;
} = {}) {
  const proofs: ModelRequest[] = [], counters: ModelRequest[] = [], performances: ModelRequest[] = [];
  const model: ModelPort = {
    async *stream(req) {
      let text = "";
      if (req.system.includes("StageCounterCheck")) {
        counters.push(req);
        if (options.truncateCounter) { yield { type: "completed", stopReason: "length" }; return; }
        text = await (options.counter?.() ?? '{"confirmed":true}');
      } else if (req.system.includes("严格复核器")) {
        proofs.push(req);
        if (options.truncate) {
          yield { type: "text_delta", text: '{"approved":true,' };
          yield { type: "completed", stopReason: "max_tokens" };
          return;
        }
        const body = req.messages[0]!.content;
        const ids = [...body.matchAll(/^#(\d+) (用户|角色)：/gmu)].map(m => Number(m[1]));
        text = ids.length < 2 * minimum ? '{"approved":false}' : JSON.stringify({
          ...scriptedProof(body, ids), requiresReceipt: options.requiresReceipt,
        });
      } else {
        performances.push(req);
        text = "“我也核验了第" + performances.length + "号样本。”";
      }
      yield { type: "text_delta", text };
      yield { type: "completed", stopReason: "stop" };
    },
  };
  const f = createFixtureWithModel(model, { stageCounterCheck: options.enabled ?? true });
  const { roleId, windowId } = f;
  let app = f.app;
  t.after(async () => { if (app !== f.app) await app.close(); await f.close(); });
  if (options.cap) {
    const { resourceId } = app.services.resources.create({ kind: "model", name: "限额复核", config: {
      protocol: "openai-chat", baseUrl: "http://offline.invalid", maxOutputTokens: options.cap,
    } });
    app.services.resources.replaceBindings(roleId, [
      { capability: "chat_model", resourceId, modelName: "limited", enabled: true },
    ]);
  }
  app.services.roles.updateDefinition(roleId, { definition: { text: "测量员", payload: {
    stageCardSet: { spec: "nowadays.stage-card-bundle/v1", name: "测量员", defaultStageId: "entry",
      stages: [
        { stageId: "entry", order: 1, title: "核验", profile: "你只接收橙色箱。", transitions: [{
          toStageId: "next", trigger: "两人共同核验样本", actorScope: "mutual", minimumDistinctEvents: minimum,
        }] },
        { stageId: "next", order: 2, title: "交付", profile: "启用墨蓝色封条。" },
      ],
    },
  } } });
  app.conversation.setWindowStage(roleId, windowId, { stageId: "entry" });
  const stage = () => app.conversation.getWindowSceneState(roleId, windowId).state.progression?.currentStageId;
  const details = () => app.roleAccess.withStore(roleId, ({ business }) => {
    const { db } = business;
    const store = new StageVerificationStore(db, roleId);
    const anchor = new SceneLedgerStore(db, roleId).getWindowState(windowId, "chat").lastMessageId!;
    return {
      candidate: store.get(anchor), budget: store.getBudgetRejection(anchor),
      used: new SceneLedgerStore(db, roleId).getMessageSnapshot(anchor)?.replyStageId,
      count: db.prepare("SELECT json_array_length(evidence_message_ids_json) FROM stage_verification_candidates WHERE anchor_message_id=?").pluck().get(anchor),
      traces: (db.prepare("SELECT json_extract(raw_response_json,'$.rawResponse') FROM model_calls WHERE " +
        "json_extract(raw_response_json,'$.rawResponse.purpose')='stage_verification' ORDER BY rowid").pluck().all() as string[]).map(row => JSON.parse(row)),
    };
  });
  const send = async (n: number) => {
    app.conversation.submitMessage(roleId, windowId, { content: "我核验了第" + n + "号样本。", channel: "scene",
      sourcePlatform: "nowadays", submissionId: randomUUID() });
    await app.conversation.waitForQuiescent(roleId);
  };
  const reopen = async () => {
    await app.close();
    app = createBackendApp(app.config, { modelPortFactory: () => model, disableMemoryRuntime: true,
      disablePresetAssistant: true, stageCounterCheck: options.enabled ?? true });
    await app.conversation.waitForQuiescent(roleId);
  };
  return { stage, details, send, reopen, proofs, counters, performances,
    lock: () => app.conversation.setWindowStage(roleId, windowId, { stageId: "entry", stageLocked: true }) };
}

test("16 件双主体事件写入 32 条引用，重开不重复复核，首个下一轮才用新卡", async t => {
  const f = workflow(t, 16);
  for (let n = 1; n <= 15; n++) await f.send(n);
  assert.equal(f.counters.length, 0);
  assert.equal(f.stage(), "entry");
  await f.reopen();
  await f.send(16);
  assert.equal(f.stage(), "next");
  const result = f.details();
  assert.equal(result.used, "entry");
  assert.equal(result.count, 32);
  assert.equal(result.candidate?.status, "applied");
  assert.deepEqual(result.traces.slice(-2).map(row => [row.step, row.finalDecision]),
    [["proof", "approved"], ["counter", "applied"]]);
  assert.doesNotMatch(JSON.stringify(result.traces), /核验|样本/);
  assert.doesNotMatch(f.performances.at(-1)!.system, /墨蓝色封条/);
  await f.reopen();
  await f.send(17);
  assert.equal(f.details().used, "next");
  assert.match(f.performances.at(-1)!.system, /墨蓝色封条/);
  assert.equal(f.proofs.length, 16);
  assert.equal(f.counters.length, 1);
});

test("预算预检终止没有虚构调用，重启可读原因且不空转重试", async t => {
  const f = workflow(t, 16, { cap: 512 });
  await f.send(1);
  const result = f.details();
  assert.equal(result.budget?.code, "EVIDENCE_BUDGET_EXCEEDED");
  assert.deepEqual(result.budget.ruleIds, ["rule-1"]);
  assert.equal(result.candidate?.status, "failed");
  assert.equal(f.proofs.length, 0);
  assert.equal(result.traces.length, 0);
  await f.reopen();
  assert.deepEqual(f.details().budget, result.budget);
  assert.equal(f.stage(), "entry");
  assert.equal(f.proofs.length, 0);
});

test("提供方报告输出截断时记预算原因，半份证词不能提交或自动重试", async t => {
  const f = workflow(t, 1, { truncate: true });
  await f.send(1);
  assert.equal(f.stage(), "entry");
  assert.equal(f.proofs.length, 1);
  assert.equal(f.details().traces[0].rejectionCode, "EVIDENCE_BUDGET_EXCEEDED");
  assert.deepEqual(f.details().budget?.ruleIds, ["rule-1"]);
});

for (const [mode, code] of [
  ["reject", "COUNTER_CHECK_REJECTED"], ["conflict", "COUNTER_CHECK_REJECTED"], ["failure", "COUNTER_CHECK_FAILED"],
  ["malformed", "COUNTER_CHECK_FAILED"], ["off", null],
] as const) {
  test("高门槛批准后独立反证结算 " + mode, async t => {
    const f = workflow(t, 3, { enabled: mode !== "off", counter: async () => {
      if (mode === "failure") throw new Error("SIMULATED_OUTAGE");
      if (mode === "conflict") return '{"confirmed":true,"unresolvedContradiction":true}';
      return mode === "malformed" ? '{"approved":true}' : '{"confirmed":false}';
    } });
    await f.send(1);
    await f.send(2);
    await f.send(3);
    const attempts = mode === "failure" || mode === "malformed" ? 3 : 1;
    assert.equal(f.proofs.length, 2 + attempts);
    assert.equal(f.counters.length, code ? attempts : 0);
    assert.equal(f.stage(), code ? "entry" : "next");
    assert.equal(f.details().traces.at(-1).rejectionCode, code);
    if (mode !== "off") assert.equal(f.details().traces.at(-1).outcome,
      code === "COUNTER_CHECK_REJECTED" ? "semantic_rejected" : mode === "malformed" ? "repairable_format" : "technical_retryable");
  });
}

test("反证途中上锁后原批准失效，迟到回包无权推进", { timeout: 12_000 }, async t => {
  const gate = deferred<string>(), entered = deferred<void>();
  const f = workflow(t, 3, { counter: () => { entered.resolve(); return gate.promise; } });
  await f.send(1);
  await f.send(2);
  const pending = f.send(3);
  try {
    await entered.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    f.lock();
  } finally {
    gate.resolve('{"confirmed":true}');
    await pending;
  }
  assert.equal(f.stage(), "entry");
  assert.equal(f.counters.length, 1);
  assert.ok(!f.details().traces.some(row => row.finalDecision === "applied"));
});

test("阶段提名依赖回执但未举证，按独立复核和宿主判定分别记账，重启不换卡", async t => {
  const f = workflow(t, 1, { requiresReceipt: true });
  await f.send(1);
  const trace = f.details().traces.at(-1);
  assert.equal(trace.modelApproved, true);
  assert.equal(trace.hostSupported, false);
  assert.equal(trace.rejectionCode, "RECEIPT_REQUIRED");
  assert.equal(trace.requiresReceipt, true);
  assert.equal(trace.finalDecision, "insufficient");
  assert.doesNotMatch(JSON.stringify(trace), /核验|样本/);
  assert.equal(f.stage(), "entry");
  await f.reopen();
  assert.equal(f.proofs.length, 1);
  assert.equal(f.stage(), "entry");
});

test("反证传输中断后重新核验，成功前不推进，重试成功只生效一次", async t => {
  let attempts = 0;
  const f = workflow(t, 3, { counter: async () => {
    assert.equal(f.stage(), "entry");
    if (++attempts === 1) throw new Error("OFFLINE_TRANSPORT_FAILED");
    return '{"confirmed":true}';
  } });
  for (let n = 1; n <= 3; n++) await f.send(n);
  assert.equal(f.counters.length, 2);
  assert.equal(f.stage(), "next");
  assert.equal(f.details().used, "entry");
  assert.equal(f.details().traces.filter(trace => trace.finalDecision === "applied").length, 1);
});

test("反证输出截断保留预算错误，重开不重试初审或反证", async t => {
  const f = workflow(t,3,{ truncateCounter:true });
  for (let i=1;i<=3;i++) await f.send(i);
  assert.equal(f.stage(),"entry");
  assert.equal(f.details().traces.at(-1).rejectionCode,"EVIDENCE_BUDGET_EXCEEDED");
  assert.deepEqual(f.details().budget?.ruleIds,["rule-1"]);
  await f.reopen();
  assert.equal(f.proofs.length,3);
  assert.equal(f.counters.length,1);
});
