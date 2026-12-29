import { scriptedProof } from "../fixtures/stage-proof.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ModelRequest } from "../../src/domain/model.js";
import { RoleDialoguePresetStore } from "../../src/storage/role/role-dialogue-preset-store.js";
import { createFixtureWithModel } from "../fixtures/conversation-fixture.js";

test("只改写关系基调不触发累计复核，受支持的 Gemini 复核使用低推理并遵守输出上限", async () => {
  const requests: ModelRequest[] = [];
  const replies: ModelRequest[] = [];
  const fixture = createFixtureWithModel({
    async *stream(request) {
      if (request.system.includes("严格复核器（Verifier）")) {
        requests.push(request);
        yield { type: "text_delta", text: '{"approved":false}' };
      } else {
        replies.push(request);
        const patch = { relationshipAndTone: { tone: "温和", relationshipDynamics: "初见生疏，仍需日常相处培养默契。" } };
        yield { type: "text_delta", text: "“我在看书。”\n[[nd:scene]]" + JSON.stringify(patch) + "[[/nd:scene]]" };
      }
      yield { type: "completed", stopReason: "stop" };
    },
  });
  try {
    const { app, roleId, windowId } = fixture;
    const { resourceId } = app.services.resources.create({ kind: "model", name: "离线复核", config: {
      protocol: "google-gemini", baseUrl: "http://localhost", maxOutputTokens: 1800,
    } });
    const bind = (modelName: string) => app.services.resources.replaceBindings(roleId, [
      { capability: "chat_model", enabled: true, resourceId, modelName },
    ]);
    bind("gemini-3.8-flash");
    app.services.roles.updateDefinition(roleId, {
      definition: { text: "街坊", payload: { stageCardSet: {
        spec: "nowadays.stage-card-bundle/v1", name: "街坊", defaultStageId: "new",
        stages: [
          { stageId: "new", title: "新邻居", order: 1, profile: "初次见面。",
            transitions: [{ toStageId: "close", trigger: "日常相处中褪去生疏，逐渐建立默契。" }] },
          { stageId: "close", title: "熟稔", order: 2, profile: "相识已久。" },
        ],
      } } },
    });
    app.services.roles.updateWindowSettings(roleId, windowId, { dialogueMode: "story" });
    app.conversation.setWindowStage(roleId, windowId, { stageId: "new" });
    const say = async (content: string) => {
      app.conversation.submitMessage(roleId, windowId, { content, sourcePlatform: "nowadays", submissionId: randomUUID() });
      await app.conversation.waitForQuiescent(roleId);
    };
    await say("先替我拿着那张牌。");
    assert.equal(replies[0]?.sampling?.reasoningEffort, undefined);
    const relation = app.conversation.getWindowSceneState(roleId, windowId).state.relationshipAndTone;
    assert.equal(relation.tone, "温和");
    assert.equal(relation.relationshipDynamics, "");
    assert.equal(requests.length, 0);
    app.roleAccess.withStore(roleId, ({ business }) => new RoleDialoguePresetStore(business.db, roleId)
      .saveConfig({ sampling: { reasoningEffort: "high" } }, null));
    await say("这回换我来替你拿。");
    assert.equal(replies[1]?.sampling?.reasoningEffort, "high");
    assert.equal(requests[0]?.sampling?.reasoningEffort, "low");
    assert.equal(requests[0]?.maxOutputTokens, 1800);
    bind("offline-model");
    await say("我记得你怕冷。");
    assert.equal(requests[1]?.sampling, undefined);
    assert.equal(requests[1]?.maxOutputTokens, 512);
  } finally {
    await fixture.close();
  }
});

test("未提名的逐渐熟悉按剧情时间复核，切换保留经历并拒绝用同一批证据连跳", { timeout: 15_000 }, async () => {
  const reviews: string[] = [];
  const scenes: ModelRequest[] = [];
  const replies = ["“那就先关上窗。”", "“那我帮你看着炉火。”", "“你是在排练吗？”", "“我愿意。”"];
  const fixture = createFixtureWithModel({
    async *stream(request) {
      if (request.system.includes("严格复核器（Verifier）")) {
        const prompt = String(request.messages[0]?.content);
        reviews.push(prompt);
        const messages = [...prompt.matchAll(/^#(\d+) (?:用户|角色)：/gmu)].map((m) => Number(m[1]));
        // 第三次复核模拟错误裁决，拿上个阶段的全部旧事实申请再次推进。
        yield { type: "text_delta", text: JSON.stringify(reviews.length === 1 ? { approved: false }
          : scriptedProof(prompt, reviews.length === 4 ? messages.slice(-2) : messages.slice(0, 4))) };
      } else {
        scenes.push(request);
        const storyTime = ["第一天下午", "第三天清晨", "第四天晚上", "第五天晚上"][scenes.length - 1];
        const patch = { timeAndScene: { clockMode: "story", storyTime } };
        yield { type: "text_delta", text: replies[scenes.length - 1] + "\n[[nd:scene]]" + JSON.stringify(patch) + "[[/nd:scene]]" };
      }
      yield { type: "completed", stopReason: "stop" };
    },
  });
  try {
    const { app, roleId, windowId } = fixture;
    app.services.roles.updateDefinition(roleId, {
      definition: { text: "街坊", payload: { stageCardSet: {
        spec: "nowadays.stage-card-bundle/v1", name: "街坊", defaultStageId: "neighbors",
        stages: [
          { stageId: "neighbors", title: "新邻居", order: 1, profile: "与邻居打交道时稍显拘谨。",
            transitions: [{ toStageId: "close", trigger: "在日常相处中逐渐建立默契。" }] },
          { stageId: "close", title: "熟稔", order: 2, profile: "主动替对方分担家务。",
            transitions: [{ toStageId: "couple", trigger: "双方表白，确定恋爱关系。" }] },
          { stageId: "couple", title: "恋人", order: 3, profile: "约好一起去海边。" },
        ],
      } } },
    });
    app.services.roles.updateWindowSettings(roleId, windowId, { dialogueMode: "story" });
    app.conversation.setWindowStage(roleId, windowId, { stageId: "neighbors" });
    const say = async (content: string) => {
      app.conversation.submitMessage(roleId, windowId, { content, sourcePlatform: "nowadays", submissionId: randomUUID() });
      await app.conversation.waitForQuiescent(roleId);
      return app.conversation.getWindowSceneState(roleId, windowId).state.progression?.currentStageId;
    };
    assert.equal(await say("我记得你怕冷。"), "neighbors");
    assert.equal(await say("这次换我来买菜。"), "close");
    assert.ok(reviews[1]?.includes('剧情时间 "第一天下午"') && reviews[1].includes('剧情时间 "第三天清晨"'));
    assert.equal(await say("要是有人说“我喜欢你”，该怎么回答？"), "close");
    assert.ok(scenes[2]?.system.includes("主动替对方分担家务。"));
    assert.doesNotMatch(scenes[2]!.system, /稍显拘谨|约好一起去海边/u);
    assert.ok(JSON.stringify(scenes[2]!.messages).includes("这次换我来买菜。"));
    assert.equal(await say("我喜欢你，愿意和我交往吗？"), "couple");
    assert.equal(reviews.length, 4);
  } finally {
    await fixture.close();
  }
});
