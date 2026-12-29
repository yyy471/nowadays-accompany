import { scriptedProof } from "../fixtures/stage-proof.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { createBackendApp, type BackendApp } from "../../src/bootstrap/app.js";
import { isRelevantStageEvidence, readConfirmedReceipts } from "../../src/application/conversation/stage-verification-evidence.js";
import { stageVerifierSystem } from "../../src/application/conversation/stage-progression-verifier.js";
import type { ModelPort } from "../../src/domain/model.js";
import type { StageTransitionRule } from "../../src/domain/stage-card.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { StageVerificationStore } from "../../src/storage/conversation/stage-verification-store.js";
import { addBinding, createFixtureWithModel, createDaytimeFixtureWithModel, deferred, type Fixture, withStorage } from "../fixtures/conversation-fixture.js";

function verdict(prompt: string, approved: boolean, ruleId = "rule-1"): string {
  const sequence = Number(prompt.match(/#(\d+) 用户："/u)?.[1]);
  return JSON.stringify(approved ? scriptedProof(prompt, [sequence], ruleId) : { approved });
}

function configureStageCard({ app, roleId, windowId }: Fixture, transitions: StageTransitionRule[]): void {
  app.services.roles.updateDefinition(roleId, {
    definition: { text: "书店角色", payload: {
      stageCardSet: {
        spec: "nowadays.stage-card-bundle/v1", name: "书店角色", defaultStageId: "closed",
        stages: [
          { stageId: "closed", title: "等待", order: 1, profile: "站在柜台前。", transitions },
          { stageId: "open", title: "完成", order: 2, profile: "继续当前活动。" },
        ],
      },
    } },
  });
  app.conversation.setWindowStage(roleId, windowId, { stageId: "closed" });
}

for (const phoneConfirms of [false, true]) {
  test(`1.B 在同窗短信后重判现场流转${phoneConfirms ? "并保留现场锚" : "且识别短信撤回"}`, { timeout: 15_000 }, async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const evidenceRequests: string[] = [];
    const fixture = createDaytimeFixtureWithModel({
      async *stream(request) {
        if (request.system.includes("严格复核器（Verifier）")) {
          assert.match(request.system, /玩家直接叙述眼前正在发生的场面/u);
          assert.doesNotMatch(stageVerifierSystem, /玩家直接叙述眼前正在发生的场面/u);
          evidenceRequests.push(String(request.messages[0]?.content));
          if (evidenceRequests.length === 1) {
            entered.resolve();
            await release.promise;
          }
          const hasWithdrawal = evidenceRequests.at(-1)?.includes("并没有当面交出");
          yield { type: "text_delta", text: verdict(evidenceRequests.at(-1)!, !hasWithdrawal) };
        } else {
          yield { type: "text_delta", text: '“收到了，我在这里把信封打开。”\n[[nd:scene]]{"relationshipAndTone":42,"agreement":{"quote":"残缺候选"},"stageProposal":{"to":"open","evidence":"用户在柜台当面递出了纸质信封"}}[[/nd:scene]]' };
        }
        yield { type: "completed", stopReason: "stop" };
      },
    });
    try {
      const { app, roleId, windowId } = fixture;
      configureStageCard(fixture, [
        { toStageId: "open", trigger: "用户已当面在柜台递出纸质信封。", exclude: "仅在短信转述或撤回。" },
      ]);
      app.conversation.submitMessage(roleId, windowId, {
        content: "我在柜台当面递出纸质信封。", channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID(),
      });
      await entered.promise;
      const sceneAnchor = app.conversation.getWindowSceneState(roleId, windowId).lastMessageId;
      assert.ok(sceneAnchor);
      const phoneExecution = withStorage(fixture, (storage) => {
        const execution = storage.business.createExecution({ roleId, windowId, triggerType: "autonomous" });
        const db = storage.business.db;
        const now = new Date().toISOString();
        db.prepare(`INSERT INTO messages
          (message_id, window_id, sender, content, source_platform, status, sequence, created_at, updated_at, processed_by_execution_id, channel)
          VALUES (?, ?, 'user', ?, 'nowadays', 'received',
                  (SELECT MAX(sequence) + 1 FROM messages WHERE window_id = ?), ?, ?, ?, 'phone')`)
          .run(randomUUID(), windowId, phoneConfirms ? "我稍晚回来取回执。" : "刚才只是演示，并没有当面交出信封。", windowId, now, now, execution.executionId);
        return execution;
      });
      const phone = app.services.autonomy.shareMessage(roleId, {
        executionId: phoneExecution.executionId, content: "收到短信。",
      });
      assert.equal(phone.status,"delivered");
      release.resolve();
      await app.conversation.waitForQuiescent(roleId);
      assert.equal(evidenceRequests.length, 2);
      assert.match(evidenceRequests[1]!, /#\d+ 用户："我在柜台当面递出纸质信封。"/u);
      assert.match(evidenceRequests[1]!, /#\d+ 用户\[短信\]："[^"]+"\n#\d+ 角色\[短信\]："收到短信。"/u);
      assert.equal(app.conversation.getWindowSceneState(roleId, windowId).state.progression?.currentStageId, phoneConfirms ? "open" : "closed");
      withStorage(fixture, (storage) => {
        const ledger = new SceneLedgerStore(storage.business.db, roleId);
        assert.equal(ledger.getMessageSnapshot(phone.messageId), null);
        if (phoneConfirms) assert.equal(ledger.awaitingStageReply(windowId, sceneAnchor, "open"), true,
          "复核前的主动分享没有用过新卡，不能消耗首次承接");
        assert.equal(ledger.getMessageSnapshot(sceneAnchor)?.snapshot.progression?.currentStageId, phoneConfirms ? "open" : "closed");
        if (phoneConfirms) {
          const now = new Date().toISOString();
          storage.business.db.prepare("UPDATE messages SET deleted_at = ? WHERE message_id = ?").run(now, sceneAnchor);
          assert.equal(ledger.rollbackToLatestActiveMessage(windowId, "chat", now, "closed").state.progression?.currentStageId, "closed");
        }
      });
    } finally {
      release.resolve();
      await fixture.close();
    }
  });
}

test("1.B 原裁决通过前重新读取尚未得到回复的用户更正", { timeout: 15_000 }, async () => {
  const entered = deferred<void>();
  const releaseVerifier = deferred<void>();
  const phoneEntered = deferred<void>();
  const releasePhone = deferred<void>();
  const rechecked = deferred<void>();
  const reviews: string[] = [];
  let dialogueCalls = 0;
  const fixture = createFixtureWithModel({
    async *stream(request) {
      if (request.system.includes("严格复核器（Verifier）")) {
        const prompt = String(request.messages[0]?.content);
        reviews.push(prompt);
        if (reviews.length === 1) {
          entered.resolve();
          await releaseVerifier.promise;
        } else {
          assert.match(prompt, /用户\[短信\]："刚才我没把信封给你。"/u);
          assert.doesNotMatch(prompt, /角色\[短信\]/u);
          rechecked.resolve();
        }
        yield { type: "text_delta", text: verdict(prompt, reviews.length === 1) };
      } else {
        if (++dialogueCalls === 2) {
          phoneEntered.resolve();
          await releasePhone.promise;
        }
        yield { type: "text_delta", text: "“听到了。”" };
      }
      yield { type: "completed", stopReason: "stop" };
    },
  });
  try {
    configureStageCard(fixture, [{ toStageId: "open", trigger: "当面交出信封" }]);
    const { app, roleId, windowId } = fixture;
    app.conversation.submitMessage(roleId, windowId, {
      content: "我把牛皮纸袋放进了你手里。", channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    await entered.promise;
    app.conversation.submitMessage(roleId, windowId, {
      content: "刚才我没把信封给你。", channel: "phone", sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    await phoneEntered.promise;
    releaseVerifier.resolve();
    await rechecked.promise;
    assert.equal(app.conversation.getWindowSceneState(roleId, windowId).state.progression?.currentStageId, "closed");
    releasePhone.resolve();
    await app.conversation.waitForQuiescent(roleId);
    assert.equal(app.conversation.getWindowSceneState(roleId, windowId).state.progression?.currentStageId, "closed");
  } finally {
    releaseVerifier.resolve();
    releasePhone.resolve();
    await fixture.close();
  }
});

test("1.B 保留同目标独立排除条件，技术重试拒绝越界证据并保存具体规则", { timeout: 15_000 }, async () => {
  const requests: string[] = [];
  const fixture = createFixtureWithModel({
    async *stream(request) {
      if (request.system.includes("严格复核器（Verifier）")) {
        const prompt = String(request.messages[0]?.content);
        requests.push(prompt);
        const text = requests.length === 1 ? "私密无效回包" : requests.length === 2
          ? JSON.stringify(scriptedProof(prompt, [999_999], "rule-2"))
          : verdict(prompt, true, "rule-2");
        yield { type: "text_delta", text };
      } else {
        yield { type: "text_delta", text: "“我在这里等你。”" };
      }
      yield { type: "completed", stopReason: "stop" };
    },
  });
  try {
    configureStageCard(fixture, [
      { toStageId: "open", trigger: "交出红色信封", exclude: "蓝色信封" },
      { toStageId: "open", trigger: "交出蓝色信封", exclude: "仅口头答应" },
    ]);
    const { app, roleId, windowId } = fixture;
    const { message } = app.conversation.submitMessage(roleId, windowId, {
      content: "我把蓝色信封塞进你手里。", channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    await app.conversation.waitForQuiescent(roleId);
    assert.equal(requests.length, 3);
    const rules = requests[0]!.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
    assert.equal(rules.find((rule) => rule.ruleId === "rule-1")?.exclude, "蓝色信封");
    assert.equal(rules.find((rule) => rule.ruleId === "rule-2")?.exclude, "仅口头答应");
    const scene = app.conversation.getWindowSceneState(roleId, windowId);
    assert.equal(scene.state.progression?.currentStageId, "open");
    assert.ok(scene.lastMessageId);
    withStorage(fixture, ({ business }) => {
      const raw = business.db.prepare(`SELECT raw_response_json FROM model_calls
        WHERE json_extract(raw_response_json,'$.rawResponse.purpose')='stage_verification' ORDER BY rowid`)
        .pluck().all() as string[];
      assert.doesNotMatch(raw.join(""), /私密无效回包|信封|柜台/u);
      const traces = raw.map(text => JSON.parse(text).rawResponse);
      assert.deepEqual(traces.map(trace => trace.rejectionCode), ["INVALID_JSON", "INVALID_EVIDENCE_SEQUENCE", null]);
      assert.deepEqual(traces.map(trace => trace.attempt), [1, 2, 3]);
      assert.deepEqual(traces[1].proposedEvidenceSequences, [999_999]);
      const row = business.db.prepare(`SELECT applied_rule_id, evidence_message_ids_json
        FROM stage_verification_candidates WHERE anchor_message_id = ?`).get(scene.lastMessageId) as
        { applied_rule_id: string; evidence_message_ids_json: string };
      assert.equal(row.applied_rule_id, "rule-2");
      assert.deepEqual(JSON.parse(row.evidence_message_ids_json), [message.messageId]);
    });
  } finally {
    await fixture.close();
  }
});

test("1.B 无提名时按不同的照拂经历补判，闲聊期间不发请求", { timeout: 15_000 }, async () => {
  const reviews: string[] = [];
  const fixture = createFixtureWithModel({
    async *stream(request) {
      if (request.system.includes("严格复核器（Verifier）")) {
        const prompt = String(request.messages[0]?.content);
        reviews.push(prompt);
        const separateMoments = [
          /#(\d+) 用户："我给你留了一盏灯。"/u,
          /#(\d+) 用户："我把大衣轻轻盖到你膝上。"/u,
        ].map((pattern) => Number(prompt.match(pattern)?.[1]));
        const approved = separateMoments.every(Number.isSafeInteger);
        yield { type: "text_delta", text: JSON.stringify(approved
          ? scriptedProof(prompt, separateMoments.flatMap(n => [n, n + 1])) : { approved }) };
      } else {
        yield { type: "text_delta", text: "“我记住了。”" };
      }
      yield { type: "completed", stopReason: "stop" };
    },
  });
  try {
    configureStageCard(fixture, [{
      toStageId: "open", trigger: "用户多次照拂角色，角色已知情并接受。", exclude: "转述同一次互动。",
    }]);
    const { app, roleId, windowId } = fixture;
    const say = async (content: string) => {
      app.conversation.submitMessage(roleId, windowId, {
        content, sourcePlatform: "nowadays", submissionId: randomUUID(),
      });
      await app.conversation.waitForQuiescent(roleId);
    };
    await say("我给你留了一盏灯。");
    assert.equal(reviews.length, 1);
    assert.equal(app.conversation.getWindowSceneState(roleId, windowId).state.progression?.currentStageId, "closed");
    await say("我说过的是同一件事，就是那次留灯。");
    assert.equal(app.conversation.getWindowSceneState(roleId, windowId).state.progression?.currentStageId, "closed");
    const countAfterRetelling = reviews.length;
    for (let i = 0; i < 6; i += 1) await say("今天的天色很好。");
    assert.equal(reviews.length, countAfterRetelling);
    await say("我把大衣轻轻盖到你膝上。");
    assert.equal(reviews.length, countAfterRetelling + 1);
    assert.match(reviews.at(-1)!, /\[较早回溯\]\n#\d+ 用户："我给你留了一盏灯。"/u);
    assert.equal(app.conversation.getWindowSceneState(roleId, windowId).state.progression?.currentStageId, "open");
  } finally {
    await fixture.close();
  }
});

test("无提名的累计任务跨轮取证，保留已撤销的记录并等待实际第三次完成", { timeout: 15_000 }, async () => {
  const reviews: string[] = [];
  const first = "第一次验收我自己做完了。";
  const second = "第二次验收也由我独自完成。";
  const corrected = "更正，第三次验收实际由同事代办，原记录作废。";
  const third = "第三次验收完成了。这一回全是我亲自做的。";
  const fixture = createFixtureWithModel({
    async *stream(request) {
      if (request.system.includes("严格复核器（Verifier）")) {
        const prompt = String(request.messages[0]?.content);
        reviews.push(prompt);
        const quotes = [...prompt.matchAll(/^#(\d+) 用户：(.+)$/gmu)];
        const ids = [first, second, third].map((fact) =>
          Number(quotes.find((match) => match[2] === JSON.stringify(fact))?.[1]));
        const approved = ids.every(Number.isSafeInteger) && prompt.includes(corrected);
        yield { type: "text_delta", text: JSON.stringify(approved
          ? scriptedProof(prompt, ids) : { approved }) };
      } else {
        yield { type: "text_delta", text: "“我把原话记下了。”" };
      }
      yield { type: "completed", stopReason: "stop" };
    },
  });
  try {
    configureStageCard(fixture, [{
      toStageId: "open", trigger: "独立完成三次验收。", exclude: "他人代办或原记录作废。",
    }]);
    const { app, roleId, windowId } = fixture;
    const say = async (content: string) => {
      app.conversation.submitMessage(roleId, windowId, { content, sourcePlatform: "nowadays", submissionId: randomUUID() });
      await app.conversation.waitForQuiescent(roleId);
      return app.conversation.getWindowSceneState(roleId, windowId).state.progression?.currentStageId;
    };
    for (const text of [first, second, "这次也做完了。", corrected]) {
      assert.equal(await say(text), "closed");
    }
    assert.equal(reviews.length, 4, "省略了任务名的后续进展和更正都应单独送审");
    for (let i = 0; i < 6; i++) await say("楼下的树长高了。");
    assert.equal(reviews.length, 4, "旧进展不能在无关来句时重新送审");
    assert.equal(await say(third), "open");
    assert.equal(reviews.length, 5);
    assert.match(reviews.at(-1)!, /\[较早回溯\]\n#\d+ 用户："第一次验收我自己做完了。"/u);
    assert.ok(reviews.at(-1)?.includes(corrected));
    assert.doesNotMatch(reviews.at(-1)!, /主模型提名依据/u);
  } finally {
    await fixture.close();
  }
});

test("1.B 含蓄邀请只触发送审，明确拒绝不换卡，后来接受才切换", { timeout: 15_000 }, async () => {
  const reviews: string[] = [];
  let accept = false;
  const fixture = createFixtureWithModel({
    async *stream(request) {
      if (request.system.includes("严格复核器（Verifier）")) {
        const prompt = String(request.messages[0]?.content);
        reviews.push(prompt);
        const sequence = Number(prompt.match(/#(\d+) 用户："这次我张开双臂等你。"/u)?.[1]);
        const decision = Number.isSafeInteger(sequence) && prompt.includes("好，来抱一下。")
          ? scriptedProof(prompt, [sequence, sequence + 1]) : {approved:false};
        yield {type:"text_delta",text:JSON.stringify(decision)};
      } else {
        yield {type:"text_delta",text:accept ? "“好，来抱一下。”" : "“先别靠近。”"};
      }
      yield {type:"completed",stopReason:"stop"};
    },
  });
  try {
    configureStageCard(fixture, [{toStageId:"open",trigger:"角色同意接受亲昵接触。"}]);
    const {app,roleId,windowId} = fixture;
    const say = async (content: string) => {
      app.conversation.submitMessage(roleId,windowId,{content,sourcePlatform:"nowadays",submissionId:randomUUID()});
      await app.conversation.waitForQuiescent(roleId);
      return app.conversation.getWindowSceneState(roleId,windowId).state.progression?.currentStageId;
    };
    assert.equal(await say("可以抱你一下吗？"),"closed");
    assert.equal(reviews.length,1);
    assert.equal(await say("我张开手掌，硬币不见了。"),"closed");
    assert.equal(reviews.length,1);
    accept=true;
    assert.equal(await say("这次我张开双臂等你。"),"open");
    assert.equal(reviews.length,2);
  } finally {
    await fixture.close();
  }
});

test("1.B 启动恢复已提交的现场候选且下次启动不会重复复核", { timeout: 15_000 }, async () => {
  const entered = deferred<void>();
  const reviews: string[] = [];
  const model: ModelPort = {
    async *stream(request) {
      if (request.system.includes("严格复核器（Verifier）")) {
        const prompt = String(request.messages[0]?.content);
        reviews.push(prompt);
        if (reviews.length === 1) {
          entered.resolve();
          await new Promise<void>((resolve) => {
            if (request.signal?.aborted) resolve();
            else request.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return;
        }
        yield { type: "text_delta", text: verdict(prompt, true) };
      } else {
        yield { type: "text_delta", text: "“这里已经看不到山脚了。”" };
      }
      yield { type: "completed", stopReason: "stop" };
    },
  };
  const fixture = createFixtureWithModel(model);
  let restarted: BackendApp | undefined;
  try {
    configureStageCard(fixture, [{ toStageId: "open", trigger: "等到用户登顶" }]);
    const { app, roleId, windowId } = fixture;
    app.conversation.submitMessage(roleId, windowId, {
      content: "我已经登顶了。", sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    await entered.promise;
    const { lastMessageId } = app.conversation.getWindowSceneState(roleId, windowId);
    assert.ok(lastMessageId);
    await app.close();

    const reopen = () => createBackendApp(app.config, {
      modelPortFactory: () => model, disableMemoryRuntime: true, disablePresetAssistant: true,
    });
    restarted = reopen();
    await restarted.conversation.waitForQuiescent(roleId);
    assert.equal(restarted.conversation.getWindowSceneState(roleId, windowId).state.progression?.currentStageId, "open");
    assert.equal(reviews.length, 2);
    await restarted.close();

    restarted = reopen();
    await restarted.conversation.waitForQuiescent(roleId);
    assert.equal(reviews.length, 2);
    withStorage({ ...fixture, app: restarted }, ({ business }) => {
      assert.equal(new StageVerificationStore(business.db, roleId).get(lastMessageId)?.status, "applied");
    });
  } finally {
    await restarted?.close();
    await fixture.close();
  }
});

test("恢复同一轮工具续写时沿用实际用卡，快照保留当前账本阶段", { timeout: 15_000 }, async () => {
  const seen: string[] = [];
  const model: ModelPort = {
    async *stream(request) {
      seen.push(request.system);
      yield { type: "text_delta", text: "“工具结果已收到，我还在柜台。”" };
      yield { type: "completed", stopReason: "stop" };
    },
  };
  const fixture = createFixtureWithModel(model);
  let restarted: BackendApp | undefined;
  try {
    configureStageCard(fixture, [{ toStageId: "open", trigger: "正式完成交接。" }]);
    const { app, roleId, windowId } = fixture;
    const executionId = withStorage(fixture, (storage) => {
      const ledger = new SceneLedgerStore(storage.business.db, roleId);
      const before = ledger.getWindowState(windowId, "chat");
      const cardRevision = storage.business.getRole(roleId).definitionRevision;
      const now = new Date().toISOString();
      storage.business.submitMessage(roleId, windowId, {
        content: "帮我核对一下。", sourcePlatform: "nowadays", submissionId: randomUUID(),
      }, now);
      const begun = new ConversationStore(storage.business.db, roleId).beginExecution({ windowId, now });
      assert.ok(begun);
      const executionId = begun.execution.executionId;
      storage.checkpoint.saveCheckpoint(2, "model", {
        executionId, roleId, windowId, round: 1,
        messages: [
          { role: "user", content: "帮我核对一下。", source: { currentUserRequest: true } },
          { role: "assistant", content: "", toolCalls: [{ callId: "old-read", name: "wardrobe_list", arguments: {} }] },
          { role: "tool", toolCallId: "old-read", toolName: "wardrobe_list", content: '{"status":"success","result":{"items":[]}}' },
        ],
        text: "", lastRoundEchoOnly: false, pendingCalls: [], statePatch: {}, rounds: [],
        taskAction: null, taskId: null, modelCallId: null, wireMapping: {}, stopKind: null,
        successfulToolCalls: 0, progressNotes: 0,
        replyStage: { stageId: "closed", stageEntryId: before.stageEntryId, cardRevision, sceneState: before.state },
      }, now);
      ledger.setWindowStage({ windowId, dialogueMode: "chat", currentStageId: "open", lastTransitionMessageId: null, now });
      return executionId;
    });
    await app.close();
    restarted = createBackendApp(app.config, {
      modelPortFactory: () => model, disableMemoryRuntime: true, disablePresetAssistant: true,
    });
    await restarted.conversation.waitForQuiescent(roleId);
    assert.equal(seen.length, 1);
    assert.match(seen[0]!, /站在柜台前/u);
    assert.doesNotMatch(seen[0]!, /继续当前活动/u);
    const scene = restarted.conversation.getWindowSceneState(roleId, windowId);
    assert.equal(scene.state.progression?.currentStageId, "open");
    assert.ok(scene.lastMessageId);
    withStorage({ ...fixture, app: restarted }, ({ business }) => {
      const snapshot = new SceneLedgerStore(business.db, roleId).getMessageSnapshot(scene.lastMessageId!);
      assert.equal(snapshot?.replyStageId, "closed");
      assert.equal(snapshot?.snapshot.progression?.currentStageId, "open");
      assert.equal(new StageVerificationStore(business.db, roleId).get(scene.lastMessageId!), null);
      assert.equal(new ConversationStore(business.db, roleId).getExecution(executionId).status, "completed");
    });
  } finally {
    await restarted?.close();
    await fixture.close();
  }
});

test("1.B 从慢操作的同任务续行取得已确认回执，主模型无提名也推进", { timeout: 20_000 }, async () => {
  const reviews: string[] = [];
  let primaryCalls = 0;
  const fixture = createFixtureWithModel({
    async *stream(request) {
      if (request.system.includes("严格复核器（Verifier）")) {
        const prompt = String(request.messages[0]?.content);
        reviews.push(prompt);
        assert.match(prompt, /持久工具回执.*\n[^\n]+计时器已开始/u);
        const anchor = Number(prompt.match(/现场锚 #(\d+)/u)?.[1]);
        const row = JSON.parse(prompt.split("【已交付现场的持久工具回执】\n")[1]!.split("\n")[0]!);
        const proof = scriptedProof(prompt, [anchor]);
        proof.criteriaChecks[0]!.requiredActors = ["environment"];
        proof.events[0]!.evidence = [{ actor: "environment", sequence: anchor, quote: row.value, receiptId: row.id,
          purpose: "direct_action", criterionIndexes: [0] }];
        yield { type: "text_delta", text: JSON.stringify(proof) };
      } else if (++primaryCalls === 1) {
        const tool = request.tools.find(({ name }) => name.endsWith("start_timer"));
        assert.ok(tool);
        yield { type: "tool_call", callId: "slow-timer", name: tool.name, arguments: {} };
      } else {
        yield { type: "text_delta", text: "“我在这儿。”" };
      }
      yield { type: "completed", stopReason: "stop" };
    },
  }, { toolForegroundWaitMs: 30 });
  try {
    const { app, roleId, windowId } = fixture;
    configureStageCard(fixture, [{ toStageId: "open", trigger: "计时器已开始五分钟倒计时。" }]);
    const sdk = path.resolve("node_modules/@modelcontextprotocol/sdk/dist/esm/server");
    const serverPath = path.join(fixture.root, "offline-stage-timer.mjs");
    fs.writeFileSync(serverPath, `
      import { setTimeout as delay } from "node:timers/promises";
      import { McpServer } from ${JSON.stringify(pathToFileURL(path.join(sdk, "mcp.js")).href)};
      import { StdioServerTransport } from ${JSON.stringify(pathToFileURL(path.join(sdk, "stdio.js")).href)};
      const server = new McpServer({name:"offline-stage-timer",version:"1"});
      server.registerTool("start_timer", { inputSchema: {}, annotations: { readOnlyHint: false } }, async () => {
        await delay(250);
        return { content: [{ type:"text", text:"计时器已开始，时长五分钟。" }] };
      });
      await server.connect(new StdioServerTransport());
    `, "utf8");
    const resource = app.services.resources.create({
      kind: "mcp", name: "离线钟", config: { command: process.execPath, args: [serverPath], env: {} },
    });
    addBinding(fixture, "mcp", resource.resourceId);
    app.conversation.submitMessage(roleId, windowId, {
      content: "就按说好的做吧。", sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    await app.conversation.waitForQuiescent(roleId);
    assert.equal(reviews.length, 1);
    const scene = app.conversation.getWindowSceneState(roleId, windowId);
    assert.equal(scene.state.progression?.currentStageId, "open");
    withStorage(fixture, ({ business }) => {
      const ids = business.db.prepare(`SELECT c.execution_id AS original, v.execution_id AS anchor
        FROM tool_calls c JOIN tool_call_mode_events m USING(tool_call_id)
        CROSS JOIN stage_verification_candidates v WHERE m.mode='background' AND v.status='applied'`).get() as
        { original: string; anchor: string } | undefined;
      assert.ok(ids);
      assert.notEqual(ids.original, ids.anchor);
    });
  } finally {
    await fixture.close();
  }
});

test("阶段新证据命中专有双字动作，通用词和无关闲聊不命中", () => {
  const rule = { toStageId: "open", trigger: "等到用户登顶" };
  assert.equal(isRelevantStageEvidence("我终于登顶了，风有点大。", rule), true);
  assert.equal(isRelevantStageEvidence("用户说条件已经完成。", rule), false);
  assert.equal(isRelevantStageEvidence("外面天气不错，午饭想吃什么？", rule), false);
});

test("阶段证据只纳入确立实际行动的持久回执", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE tool_calls (tool_call_id TEXT, execution_id TEXT, tool_name TEXT, status TEXT, effect TEXT, task_id TEXT);
      CREATE TABLE tool_results (tool_call_id TEXT, status TEXT, saved_at TEXT, adapted_result_json TEXT,
        previous_status TEXT, reconciled_by_call_id TEXT, reconciled_at TEXT);`);
    const call = db.prepare("INSERT INTO tool_calls VALUES (?, 'execution', ?, ?, ?, 'task')");
    const result = db.prepare(`INSERT INTO tool_results (tool_call_id, status, saved_at, adapted_result_json)
      VALUES (?, ?, '2026-12-09', ?)`);
    for (const [id, name, status, effect, value] of [
      ["a", "mcp_book_0_getRule", "success", "unknown", { status: "completed", text: "必须交出票据。" }],
      ["b", "mcp_timer_0_start", "success", "unknown", { status: "started", durationSeconds: 300 }],
      ["c", "mcp_timer_0_start", "failed", "action", { status: "started", durationSeconds: 300 }],
      ["d", "mcp_timer_0_start", "success", "action", { status: "pending", durationSeconds: 300 }],
      ["e", "memory_query", "success", "unknown", { status: "completed", evidence: "曾经计时五分钟。" }],
      ["f", "mcp_booking_0_directory", "success", "read", { status: "completed", text: "取得登记流程。" }],
      ["g", "mcp_timer_0_start", "success", "action", "计时器已开始，时长五分钟。"],
      ["h", "mcp_timer_0_start", "success", "action", "尚未开始，等待确认。"],
      ["i", "mcp_timer_0_start", "success", "action", { observation: "核对后确认" }],
      ["j", "mcp_timer_1_check", "success", "read", { status: "started", durationSeconds: 300 }],
      ["k", "mcp_timer_0_start", "success", "action", { status: "started", observation: "模型写的结论" }],
    ] as const) {
      call.run(id, name, status, effect);
      result.run(id, status, JSON.stringify(value));
    }
    db.prepare(`UPDATE tool_results SET previous_status = 'unknown', reconciled_at = '2026-12-10',
      reconciled_by_call_id = 'j' WHERE tool_call_id IN ('i', 'k')`).run();
    const receipts = readConfirmedReceipts(db, ["execution"]);
    assert.deepEqual(receipts.map(({ id, reportOnly }) => [id, reportOnly]), [["i", undefined], ["g", true], ["b", undefined]]);
    assert.deepEqual(receipts[0], { id: "i", tool: "mcp_timer_0_start", effect: "action", at: "2026-12-10",
      value: '{"status":"started","durationSeconds":300}' });
  } finally {
    db.close();
  }
});

test("新阶段在短信和现场各自只接一次，短信不复述现场来句", async () => {
  const actor: string[] = [];
  const history: string[][] = [];
  const fixture = createFixtureWithModel({
    async *stream(request) {
      if (request.system.includes("严格复核器（Verifier）")) {
        yield { type: "text_delta", text: verdict(String(request.messages[0]?.content), true) };
      } else {
        actor.push(request.turnContext ?? "");
        history.push(request.messages.filter(m => m.role === "user" && m.source?.messageChannel === "scene").map(m => m.content));
        yield { type: "text_delta", text: actor.length === 1 ? "“信封收到了。”" : "好的。" };
      }
      yield { type: "completed", stopReason: "stop" };
    },
  });
  try {
    configureStageCard(fixture, [{ toStageId: "open", trigger: "用户当面递出纸质信封。" }]);
    const { app, roleId, windowId } = fixture;
    for (const [channel, content] of [
      ["scene", "我当面递出纸质信封。"], ["phone", "我到家了。"], ["phone", "还有一站。"],
      ["scene", "我回来了。"], ["scene", "我带了杯水。"], ["phone", "再见。"],
    ] as const) {
      app.conversation.submitMessage(roleId, windowId, {
        content, channel, sourcePlatform: "nowadays", submissionId: randomUUID(),
      });
      await app.conversation.waitForQuiescent(roleId);
    }
    assert.deepEqual(actor.map(text => text.includes("当前设定已生效")), [false, true, false, true, false, false]);
    assert.match(actor[3]!, /交接依据见上文的现场来句/u);
    assert.equal(history[3]!.filter(line => line.includes("我当面递出纸质信封。")).length, 1);
    assert.doesNotMatch(actor[3]!, /我当面递出纸质信封/u);
    assert.doesNotMatch(actor[1]!, /用户当面递出纸质信封|我当面递出纸质信封|信封收到了|严格复核器/u);
    assert.doesNotMatch(actor[4]!, /我当面递出纸质信封|交接依据见上文/u);
  } finally {
    await fixture.close();
  }
});

for (const action of ["停止再恢复", "锁定成功", "锁定版本冲突", "现场手改"] as const) {
  test(`默认内联现场在复核期间${action}，只保留仍有权生效的结果`, { timeout: 12_000 }, async t => {
    const reviewing = deferred<void>(), release = deferred<void>();
    let calls = 0;
    const fixture = createFixtureWithModel({
      async *stream(request) {
        if (request.system.includes("严格复核器（Verifier）")) {
          if (++calls === 1) {
            reviewing.resolve();
            await release.promise;
          }
          yield { type: "text_delta", text: verdict(String(request.messages[0]!.content), true) };
        } else {
          yield { type: "text_delta", text: "“我看到了。”" };
        }
        yield { type: "completed", stopReason: "stop" };
      },
    });
    t.after(async () => { release.resolve(); await fixture.close(); });
    const { app, roleId, windowId } = fixture;
    configureStageCard(fixture, [{ toStageId: "open", trigger: "用户登顶" }]);
    app.conversation.submitMessage(roleId, windowId, {
      content: "我已经登顶了。", sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    await reviewing.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    const scene = () => app.conversation.getWindowSceneState(roleId, windowId);
    const { state, version } = scene();
    const lock = (expectedVersion: number) => app.conversation.setWindowStage(roleId, windowId,
      { stageId: "closed", stageLocked: true, expectedVersion });
    if (action === "停止再恢复") app.services.activity.requestStop(roleId);
    if (action === "锁定成功") lock(version);
    if (action === "锁定版本冲突") assert.throws(() => lock(version - 1), { code: "SCENE_STATE_VERSION_CONFLICT" });
    if (action === "现场手改") app.conversation.updateWindowSceneState(roleId, windowId,
      { state: { ...state, notes: ["保留我的现场记录"] }, expectedVersion: version });
    release.resolve();
    await app.conversation.waitForQuiescent(roleId);
    if (action === "停止再恢复") {
      assert.equal(app.services.activity.view(roleId).state, "stopped");
      assert.equal(scene().state.progression?.currentStageId, "closed");
      app.services.activity.resume(roleId);
      await app.conversation.waitForQuiescent(roleId);
    }
    const applied = action === "停止再恢复" || action === "锁定版本冲突";
    assert.equal(scene().state.progression?.currentStageId, applied ? "open" : "closed");
    assert.equal(scene().state.progression?.stageLocked === true, action === "锁定成功");
    if (action === "现场手改") assert.deepEqual(scene().state.notes, ["保留我的现场记录"]);
    assert.equal(calls, action === "停止再恢复" ? 2 : 1);
    const reason = withStorage(fixture, ({ business }) => business.db.prepare(`
      SELECT json_extract(raw_response_json,'$.rawResponse.abortReason') FROM model_calls
      WHERE json_extract(raw_response_json,'$.rawResponse.purpose')='stage_verification' ORDER BY rowid LIMIT 1`).pluck().get());
    assert.equal(reason, action === "停止再恢复" ? "ABORTED" : action === "锁定版本冲突" ? null : "SUPERSEDED");
  });
}

test("等待耗尽后迟到的批准须等当轮完整交付，沿用实际出场卡并在下条生效", { timeout: 15_000 }, async t => {
  const reviewing = deferred<void>();
  const releaseReview = deferred<void>();
  const reviewed = deferred<void>();
  const writing = deferred<void>();
  const releaseReply = deferred<void>();
  const actors: string[] = [];
  const reviews: string[] = [];
  const fixture = createFixtureWithModel({
    async *stream(request) {
      if (request.system.includes("严格复核器（Verifier）")) {
        const prompt = String(request.messages[0]?.content);
        reviews.push(prompt);
        if (reviews.length === 1) {
          reviewing.resolve();
          await releaseReview.promise;
        }
        yield { type: "text_delta", text: verdict(prompt, true) };
        yield { type: "completed", stopReason: "stop" };
        reviewed.resolve();
        return;
      }
      actors.push(request.system + "\n" + request.turnContext);
      if (actors.length === 2) {
        writing.resolve();
        await releaseReply.promise;
      }
      yield { type: "text_delta", text: actors.length === 1 ? "“信封收到了。”" : "“我听着。”" };
      yield { type: "completed", stopReason: "stop" };
    },
  });
  try {
    configureStageCard(fixture, [{ toStageId: "open", trigger: "用户当面递出纸质信封。" }]);
    const { app, roleId, windowId } = fixture;
    const send = (content: string) => app.conversation.submitMessage(roleId, windowId, {
      content, channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    const scene = () => app.conversation.getWindowSceneState(roleId, windowId);
    const verifier = app.conversation.stageVerifier;
    const wait = verifier.awaitWindowVerification.bind(verifier);
    t.mock.method(verifier, "awaitWindowVerification",
      (role: string, window: string, signal: AbortSignal) => wait(role, window, signal, 1));
    send("我当面递出纸质信封。");
    await reviewing.promise;
    const first = scene().lastMessageId;
    send("我留在柜台旁等你。");
    await writing.promise;
    releaseReview.resolve();
    await reviewed.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(scene().state.progression?.currentStageId, "closed");
    assert.equal(reviews.length, 1, "正在生成的轮次不触发新的独立复核");
    releaseReply.resolve();
    await app.conversation.waitForQuiescent(roleId);
    const after = scene();
    assert.ok(after.lastMessageId && after.lastMessageId !== first);
    assert.equal(after.state.progression?.currentStageId, "open");
    assert.equal(after.state.progression?.lastTransitionMessageId, after.lastMessageId);
    withStorage(fixture, storage => {
      const ledger = new SceneLedgerStore(storage.business.db, roleId);
      assert.equal(ledger.getMessageSnapshot(first!)?.snapshot.progression?.currentStageId, "closed");
      assert.equal(ledger.getMessageSnapshot(after.lastMessageId!)?.replyStageId, "closed");
    });
    send("接下来呢？");
    await app.conversation.waitForQuiescent(roleId);
    assert.match(actors[1]!, /站在柜台前/u);
    assert.doesNotMatch(actors[1]!, /继续当前活动|当前设定已生效/u);
    assert.match(actors[2]!, /继续当前活动/u);
    assert.match(actors[2]!, /当前设定已生效/u);
  } finally {
    releaseReview.resolve();
    releaseReply.resolve();
    await fixture.close();
  }
});
