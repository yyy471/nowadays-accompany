import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  compareWirePrefixes,
  DEFAULT_DIALOGUE_INPUT_TOKENS,
  DEFAULT_DIALOGUE_OUTPUT_TOKENS,
  estimateTextTokens,
  resolveDialogueBudget,
  StaticTokenCountCache,
} from "../../src/application/conversation/context-budget.js";
import { selectAgentContext } from "../../src/application/conversation/agent-context.js";
import {
  alignKeepStartIndex,
  getWindowContextState,
  selectCycleHistory,
  tryCommitWindowSummary,
  type WindowSummaryCompactor,
} from "../../src/application/conversation/window-context-cycle.js";
import { splitRoleCardForDialogue } from "../../src/application/role/role-card-dialogue.js";
import { createBackendApp, type BackendAppOptions } from "../../src/bootstrap/app.js";
import { parseBackendConfig } from "../../src/bootstrap/config.js";
import type { ConversationMessageView } from "../../src/domain/conversation.js";
import type { ModelProtocol, ModelRequest } from "../../src/domain/model.js";
import { replyFormat } from "../../src/domain/reply-format.js";
import { serializeModelRequest } from "../../src/model/protocols.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { BUSINESS_SCHEMA_VERSION } from "../../src/storage/core/schema.js";
import {
  createFixtureWithModel,
  ScriptedChatModel,
  seedEvent,
  withStorage,
  type Fixture,
} from "../fixtures/conversation-fixture.js";

const ALL_PROTOCOLS: ModelProtocol[] = [
  "openai-chat",
  "openai-responses",
  "anthropic-messages",
  "google-gemini",
];

function submitMessage(fixture: Fixture, windowId: string, content: string): void {
  fixture.app.conversation.submitMessage(fixture.roleId, windowId, {
    content,
    submissionId: randomUUID(),
    sourcePlatform: "nowadays",
  });
}

function createCustomFixture(
  model: ScriptedChatModel,
  extraOptions: Partial<BackendAppOptions> = {},
  definitionText = "你是一个沉稳克制的角色。",
  definitionPayload: Record<string, unknown> = {},
): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-dl202-"));
  const config = parseBackendConfig(["--app-root", root, "--port", "0"]);
  const app = createBackendApp(config, {
    disableMemoryRuntime: true,
    disablePresetAssistant: true,
    typingMs: 20,
    modelPortFactory: () => ({
      async *stream(request) {
        if (request.system.includes("立绘标注器") || request.system.includes("segmentId")) {
          yield { type: "text_delta", text: '{"annotations":[]}' };
          yield { type: "completed", stopReason: "stop" };
          return;
        }
        yield* model.stream(request);
      },
    }),
    ...extraOptions,
  });
  const resource = app.services.resources.create({
    name: "DL-202 离线测试模型",
    kind: "model",
    config: {
      protocol: "openai-chat",
      baseUrl: "http://offline.invalid/v1",
    },
  });
  const role = app.services.roles.createRole({
    displayName: "林知夏",
    definition: { text: definitionText, payload: definitionPayload },
  });
  app.services.resources.replaceBindings(role.roleId, [
    {
      capability: "chat_model",
      resourceId: resource.resourceId,
      modelName: "gpt-4.1",
      enabled: true,
    },
  ]);
  // 本测试专注主对话上下文与 30+n 周期，关闭首次启用自主唤醒避免干扰请求序号。
  app.roleAccess.withStore(role.roleId, (storage) => {
    storage.business.db
      .prepare("UPDATE roles SET first_activation_pending = 0 WHERE role_id = ?")
      .run(role.roleId);
  });
  app.services.activity.resume(role.roleId);
  return {
    root,
    app,
    roleId: role.roleId,
    windowId: role.defaultWindowId,
    model,
    close: async () => {
      await app.close();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    },
  };
}

test("手填小窗口在缺少目录能力或目录过大时仍有输入空间，保留明确的输出设置", async () => {
  const { catalogLimits } = await import("../../src/application/resources/model-binding-resolver.js");
  const config = { protocol: "openai-chat" as const, baseUrl: "https://offline.invalid", contextWindowTokens: 8192 };
  for (const entries of [undefined, { model: { contextWindowTokens: 65_536 } }]) {
    const limits = catalogLimits(config, entries, "model");
    assert.equal(resolveDialogueBudget(limits).effectiveInputLimit, 6144);
    assert.equal(catalogLimits({ ...config, maxOutputTokens: 1234 }, entries, "model").maxOutputTokens, 1234);
  }
});

test("DL-202 预算解析：默认 128k/10k、总窗口扣输出预留、旧字符口径与小模型超限诊断", () => {
  // 默认无声明：128,000 输入 / 10,000 输出
  const def = resolveDialogueBudget({});
  assert.equal(def.mode, "tokens");
  assert.equal(def.effectiveInputLimit, DEFAULT_DIALOGUE_INPUT_TOKENS);
  assert.equal(def.effectiveOutputLimit, DEFAULT_DIALOGUE_OUTPUT_TOKENS);
  assert.equal(def.wireMaxOutputTokens, 10_000);

  // 总窗口 128,000、输出预留 10,000 -> 输入最多 118,000
  const window128k = resolveDialogueBudget({ contextWindowTokens: 128_000 });
  assert.equal(window128k.mode, "tokens");
  assert.equal(window128k.effectiveOutputLimit, 10_000);
  assert.equal(window128k.effectiveInputLimit, 118_000);

  // 小模型 8,192 总窗口、2,048 输出 -> 输入最多 6,144
  const small = resolveDialogueBudget({ contextWindowTokens: 8_192, maxOutputTokens: 2_048 });
  assert.equal(small.effectiveOutputLimit, 2_048);
  assert.equal(small.effectiveInputLimit, 6_144);

  // 旧字符配置保留字符单位，不混用 token
  const legacy = resolveDialogueBudget({ maxInputChars: 16_000, maxOutputChars: 2_000 });
  assert.equal(legacy.mode, "chars");
  assert.equal(legacy.effectiveInputLimit, 16_000);
  assert.equal(legacy.effectiveOutputLimit, 2_000);
  assert.equal(legacy.wireMaxOutputTokens, undefined);

  // 静态块计数按内容版本复用
  const cache = new StaticTokenCountCache(8);
  const first = cache.count("card", "角色设定正文".repeat(100), "openai-chat", "gpt-4.1");
  const second = cache.count("card", "角色设定正文".repeat(100), "openai-chat", "gpt-4.1");
  assert.equal(first, second);
  assert.equal(cache.size, 1);

  // 小模型超限返回有效窗口、各项占用与超额量
  assert.throws(
    () =>
      selectAgentContext({
        protocol: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        contextWindowTokens: 4_096,
        maxOutputTokens: 1_024,
        tokenCountCache: cache,
        resuming: false,
        evidenceQuery: "测试",
        prompt: {
          required: "",
          stablePrefix: "极长核心设定正文。".repeat(1_500),
          turnRequired: "当前状态：{}",
          optional: [],
        },
        request: {
          modelName: "claude-sonnet-4",
          system: "",
          tools: [{ name: "history_lookup", description: "查历史", inputSchema: { type: "object" } }],
          messages: [{ role: "user", content: "你好", source: { currentUserRequest: true } }],
        },
      }),
    (error: unknown) => {
      const err = error as { code?: string; details?: Record<string, unknown> };
      assert.equal(err.code, "MODEL_CONTEXT_EXCEEDED");
      assert.equal(err.details?.budgetMode, "tokens");
      assert.equal(err.details?.effectiveContextWindowTokens, 4_096);
      assert.equal(err.details?.effectiveInputTokens, 3_072);
      assert.equal(err.details?.effectiveOutputTokens, 1_024);
      assert.ok(Number(err.details?.overflowTokens) > 0);
      assert.ok(err.details?.breakdown && typeof err.details.breakdown === "object");
      assert.ok(err.details?.estimationAccuracy && typeof err.details.estimationAccuracy === "object");
      return true;
    },
  );
});

test("DL-202 长卡（>10,000 汉字与 ~12k token）完整常驻稳定前缀、去重且按需查看不击穿前缀缓存", async () => {
  const tailMarker = "CARD_TAIL_SENTINEL_9941_不可截断的性格尾段";
  // 构造 >10,500 汉字、约 ~12k+ token 的纯文本长卡，并附带可按需展开的开场白与示例对话
  const longCore = [
    "# 林知夏（完整长卡）",
    "背景与核心设定：".concat("她在海港图书馆担任古籍修复师，熟悉纸张纹理与装帧工艺，说话温和克制。".repeat(360)),
    `核心尾段标记：${tailMarker}`,
  ].join("\n");
  assert.ok(Array.from(longCore).length > 10_000, "应超过一万中文字符");
  assert.ok(
    estimateTextTokens(longCore, "openai-chat", "gpt-4.1") >= 11_000,
    "应达到约 12k token 规模",
  );
  const fullCard = [
    longCore,
    "### 开场白",
    "OPENING_SENTINEL_在雨天窗边翻书。",
    "### 对话示例",
    "{{user}}：你喜欢喝什么？",
    "{{char}}：EXAMPLE_SENTINEL_手冲耶加雪菲。",
  ].join("\n");

  // 结构化字段与正文重复时去重，原卡对象不受修改
  const rawPayload = {
    description: longCore,
    data: { description: longCore, personality: "沉静细致", first_mes: "STRUCT_OPENING_1", mes_example: "STRUCT_EXAMPLE_1" },
  };
  const originalPayload = structuredClone(rawPayload);
  const normalSplit = splitRoleCardForDialogue(fullCard, rawPayload, ["今天天气真好"], false);
  assert.ok(normalSplit.coreText.includes(tailMarker));
  assert.doesNotMatch(normalSplit.coreText, /OPENING_SENTINEL|EXAMPLE_SENTINEL/);
  assert.equal(normalSplit.onDemandReference, null);
  assert.ok(normalSplit.corePayloadJson && !normalSplit.corePayloadJson.includes(tailMarker));
  assert.ok(normalSplit.corePayloadJson.includes("沉静细致"));
  assert.deepEqual(rawPayload, originalPayload, "原卡结构化字段不得被修改");

  // 当轮请求查看开场白时：coreText 字节级不变，按需内容进入 onDemandReference
  const openingSplit = splitRoleCardForDialogue(fullCard, rawPayload, ["请给我看看开场白"], false);
  assert.equal(openingSplit.coreText, normalSplit.coreText);
  assert.equal(openingSplit.corePayloadJson, normalSplit.corePayloadJson);
  assert.ok(openingSplit.onDemandReference?.includes("OPENING_SENTINEL"));
  assert.ok(openingSplit.onDemandReference?.includes("STRUCT_OPENING_1"));

  // 验证四种协议请求均完整保留卡尾、显式透传 maxOutputTokens，且 Anthropic 正确落位 cache_control 断点
  for (const protocol of ALL_PROTOCOLS) {
    const selected = selectAgentContext({
      protocol,
      baseUrl: "https://offline.invalid/v1",
      resuming: false,
      evidenceQuery: "你好",
      prompt: {
        required: normalSplit.coreText,
        stablePrefix: normalSplit.coreText,
        sessionStable: "现场回复采用外部可见的客观白描。人物实际说出口的话用中文双引号“...”括住。",
        cycleStable: "当前窗口早期历史滚动摘要（版本 v1，覆盖至消息序号 #20）：\n讨论了旧书修复。",
        turnRequired: "当前状态（版本 1）：{}\n当前时间：2026-11-28 18:00 (Sat)",
        optional: [],
      },
      request: {
        modelName: protocol === "anthropic-messages" ? "claude-sonnet-4" : "gpt-4.1",
        system: "",
        tools: [{ name: "history_lookup", description: "回查原文", inputSchema: { type: "object" } }],
        messages: [
          { role: "user", content: "历史问题一", source: { messageId: "m1" } },
          { role: "assistant", content: "历史回答一", source: { messageId: "m2" } },
          { role: "user", content: "本轮问题", source: { currentUserRequest: true, messageId: "m3" } },
        ],
      },
    });
    assert.equal(selected.maxOutputTokens, 10_000, protocol);
    const wire = serializeModelRequest(protocol, "https://offline.invalid/v1", selected);
    assert.ok(wire.includes(tailMarker), `${protocol} 必须完整保留长卡尾部`);
    assert.ok(wire.includes("10000"), `${protocol} 必须显式透传有效输出上限`);
    if (protocol === "anthropic-messages") {
      const parsed = JSON.parse(wire) as {
        system: Array<{ type: string; text: string; cache_control?: { type: string } }>;
        tools: Array<{ cache_control?: { type: string } }>;
        messages: Array<{ role: string; content: Array<{ type: string; text?: string; cache_control?: { type: string } }> }>;
      };
      assert.equal(parsed.system.length, 3);
      assert.equal(parsed.system[0]?.cache_control?.type, "ephemeral");
      assert.equal(parsed.system[1]?.cache_control?.type, "ephemeral");
      assert.equal(parsed.system[2]?.cache_control?.type, "ephemeral");
      assert.equal(parsed.tools.at(-1)?.cache_control, undefined, "tools 与 systemBlocks[0] 共享 BP1，不单独挂断点");
      // 已提交历史末尾落位第 4 个缓存断点，总数 <= 4
      assert.equal(parsed.messages[1]?.content.at(-1)?.cache_control?.type, "ephemeral");
      const totalBreakpoints = (wire.match(/"cache_control":\{"type":"ephemeral"\}/g) ?? []).length;
      assert.equal(totalBreakpoints, 4, `Anthropic 3 块 + 历史尾部共计 4 断点，实际 ${totalBreakpoints}`);
    }
  }
});

test("DL-202 主对话全链路：相邻轮次前缀稳定、按需查开场白与跨日状态不击穿前缀、修卡与换窗生效、工具续轮配对完整", async () => {
  let currentNow = new Date("2026-11-28T09:00:00.000Z");
  const tailMarker = "LONG_CARD_TAIL_8820";
  const card = [
    "# 漫长核心设定",
    "喜欢收集老电影票根和修补旧书。".repeat(350),
    `尾段核心：${tailMarker}`,
    "### 开场白",
    "OPENING_ONLY_WHEN_ASKED_771",
  ].join("\n");

  const model = new ScriptedChatModel([
    // Turn 1: 普通对话 + 状态变更
    () => [
      { type: "tool_call", callId: "c1", name: "state_update", arguments: { patch: { mood: "calm" } } },
      { type: "completed", stopReason: "tool_calls" },
    ],
    () => [
      { type: "text_delta", text: "第一轮回复。" },
      { type: "completed", stopReason: "stop" },
    ],
    // Turn 2: 跨日 + 用户问开场白（不应破坏稳定前缀！）
    () => [
      { type: "text_delta", text: "这是开场白。" },
      { type: "completed", stopReason: "stop" },
    ],
    // Turn 3: 新窗口独立对话
    () => [
      { type: "text_delta", text: "新窗口回复。" },
      { type: "completed", stopReason: "stop" },
    ],
    // Turn 4: 修订角色卡后生效
    () => [
      { type: "text_delta", text: "已按新设定回复。" },
      { type: "completed", stopReason: "stop" },
    ],
  ]);

  const fixture = createCustomFixture(model, { now: () => currentNow }, card);
  try {
    // 校验业务库已升级至 V33 且含 window_context_states
    withStorage(fixture, ({ business }) => {
      assert.equal(business.schemaVersion, BUSINESS_SCHEMA_VERSION);
      const row = business.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='window_context_states'")
        .get() as { name: string } | undefined;
      assert.equal(row?.name, "window_context_states");
    });

    // Turn 1（含工具续轮 Round 0 -> Round 1）
    submitMessage(fixture, fixture.windowId, "早上好，先更新一下心情吧。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.equal(model.requests.length, 2);
    const turn1Round0 = model.requests[0]!;
    const turn1Round1 = model.requests[1]!;
    assert.ok(turn1Round0.system.includes(tailMarker), "长卡尾部必须常驻稳定前缀");
    assert.equal(turn1Round0.system, turn1Round1.system, "工具续轮内稳定系统前缀逐字节一致");
    assert.equal(turn1Round0.maxOutputTokens, 10_000);
    // 校验工具续轮 wire 中 turnContext 没有插在 tool_calls 与 tool 结果之间
    const round1Wire = JSON.parse(
      serializeModelRequest("openai-chat", "https://offline.invalid/v1", turn1Round1),
    ) as { messages: Array<{ role: string; tool_calls?: unknown[]; tool_call_id?: string }> };
    const assistantToolIdx = round1Wire.messages.findIndex((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
    assert.ok(assistantToolIdx >= 0);
    assert.equal(round1Wire.messages[assistantToolIdx + 1]?.role, "tool", "tool 结果必须紧邻 assistant tool_calls");

    // Turn 2：跨到第二天，状态已变为 mood=calm，且用户请求查看开场白
    currentNow = new Date("2026-11-29T11:30:00.000Z");
    submitMessage(fixture, fixture.windowId, "请给我看看开场白");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.equal(model.requests.length, 3);
    const turn2 = model.requests[2]!;
    // 长期稳定系统前缀不受跨日、状态变更、按需查开场白影响！
    assert.equal(turn2.system, turn1Round0.system, "跨日、状态变更与按需查开场白不得破坏 Layer 1 稳定前缀");
    assert.ok(turn2.turnContext?.includes("OPENING_ONLY_WHEN_ASKED_771"), "按需开场白应放入本轮可变材料");
    assert.ok(turn2.turnContext?.includes('"mood":"calm"'), "最新状态应在本轮可变材料生效");
    assert.ok(turn2.turnContext?.includes("本轮当地日期 2026-11-29"), "跨日说明应在本轮可变材料生效");
    // 离线对比相邻轮次最长共同前缀（OpenAI Chat）
    const wire1 = serializeModelRequest("openai-chat", "https://offline.invalid/v1", turn1Round0);
    const wire2 = serializeModelRequest("openai-chat", "https://offline.invalid/v1", turn2);
    const diff = compareWirePrefixes(wire1, wire2);
    assert.ok(
      diff.commonPrefixLength > wire1.indexOf(tailMarker) + tailMarker.length,
      `共同前缀(${diff.commonPrefixLength})必须完整覆盖到长卡尾部之后`,
    );

    // Turn 3：切换新窗口，不携带原窗口历史
    const secondWindow = fixture.app.services.roles.createWindow(fixture.roleId, {
      kind: "custom",
      source: "nowadays",
    });
    submitMessage(fixture, secondWindow.windowId, "新窗口你好");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.equal(model.requests.length, 4);
    const turn3 = model.requests[3]!;
    assert.equal(turn3.system, turn1Round0.system, "换窗复用相同长期稳定前缀");
    assert.equal(turn3.messages.length, 1, "新窗口不混入旧窗口已提交历史");

    // Turn 4：停机修订角色卡后，新设定立即进入下一轮稳定前缀
    assert.equal(fixture.app.services.activity.requestStop(fixture.roleId).confirmed, true);
    const detail = fixture.app.services.roles.getRole(fixture.roleId);
    fixture.app.services.roles.updateDefinition(fixture.roleId, {
      expectedRevision: detail.definitionRevision,
      definition: { text: `${card}\n## 后续修订\n新增修订标记：REVISED_CARD_V2` },
    });
    fixture.app.services.activity.resume(fixture.roleId);
    submitMessage(fixture, secondWindow.windowId, "修卡后测试");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.equal(model.requests.length, 5);
    assert.ok(model.requests[4]!.system.includes("REVISED_CARD_V2"));
  } finally {
    await fixture.close();
  }
});

test("DL-202 30+n 历史周期：延迟/失败/覆盖不足保持旧窗口，达标后原子切换且零缺口零重复", async () => {
  // 用小参数（baseMessages=4, triggerNewMessages=2）完整覆盖 30+n 全生命周期
  let compactorMode: "fail" | "insufficient" | "delay_then_ok" = "fail";
  let releaseDelayed: (() => void) | null = null;
  let compactionCalls = 0;

  const compactor: WindowSummaryCompactor = async (input) => {
    compactionCalls += 1;
    if (compactorMode === "fail") {
      throw new Error("SIMULATED_COMPACTOR_FAILURE");
    }
    if (compactorMode === "insufficient") {
      return {
        summaryText: "未覆盖完整区间的摘要",
        coveredUntilSequence: input.targetCoveredUntilSequence - 1,
      };
    }
    await new Promise<void>((resolve, reject) => {
      releaseDelayed = resolve;
      input.signal.addEventListener("abort", () => reject(new Error("ABORTED")), { once: true });
    });
    return {
      summaryText: `已整理序号至 #${input.targetCoveredUntilSequence}：用户与角色按序完成了前几轮对话。`,
      coveredUntilSequence: input.targetCoveredUntilSequence,
    };
  };

  let replyIndex = 0;
  const model = new ScriptedChatModel(
    Array.from({ length: 12 }, () => () => {
      replyIndex += 1;
      return [
        { type: "text_delta", text: `第 ${replyIndex} 轮答复。` },
        { type: "completed", stopReason: "stop" },
      ];
    }),
  );

  const fixture = createCustomFixture(model, {
    windowCycle: { baseMessages: 4, triggerNewMessages: 2 },
    windowSummaryCompactor: compactor,
  });

  try {
    // 第 1、2 轮：共产生 4 条已提交消息（达 baseMessages=4，尚未超阈值）
    submitMessage(fixture, fixture.windowId, "春季樱花赏花路线");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    submitMessage(fixture, fixture.windowId, "夏日海风露营清单");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    await fixture.app.conversation.waitForWindowCompactions(fixture.roleId);
    assert.equal(compactionCalls, 0);

    // 第 3 轮：提交后共 6 条消息（n=2 达阈值 T=2），触发整理但失败 -> 保留旧左边界=1、v0
    submitMessage(fixture, fixture.windowId, "秋日红叶登山装备");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    await fixture.app.conversation.waitForWindowCompactions(fixture.roleId);
    assert.equal(compactionCalls, 1);
    withStorage(fixture, ({ business }) => {
      const state = getWindowContextState(business.db, fixture.windowId);
      assert.equal(state?.summaryVersion, 0);
      assert.equal(state?.historyLeftSequence, 1);
    });

    // 第 4 轮：整理器返回覆盖不足 -> 拒绝切换，仍保留旧左边界=1、v0
    compactorMode = "insufficient";
    submitMessage(fixture, fixture.windowId, "冬日壁炉热红酒配方");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    await fixture.app.conversation.waitForWindowCompactions(fixture.roleId);
    assert.equal(compactionCalls, 2);
    withStorage(fixture, ({ business }) => {
      const state = getWindowContextState(business.db, fixture.windowId);
      assert.equal(state?.summaryVersion, 0);
      assert.equal(state?.historyLeftSequence, 1);
    });

    // 对比第 3、4 轮：旧周期内历史严格向右追加，前缀保持一致！
    const wire3 = serializeModelRequest("openai-chat", "https://offline.invalid/v1", model.requests[2]!);
    const wire4 = serializeModelRequest("openai-chat", "https://offline.invalid/v1", model.requests[3]!);
    const inCycleDiff = compareWirePrefixes(wire3, wire4);
    const u2Pos = wire3.indexOf("夏日海风露营清单");
    assert.ok(u2Pos > 0 && inCycleDiff.commonPrefixLength > u2Pos, "周期内相邻请求应完整复用已提交历史前缀");

    // 第 5 轮：启动延迟整理；等待期间第 6 轮进来仍沿用旧窗口，允许 n 暂时超过 T
    compactorMode = "delay_then_ok";
    submitMessage(fixture, fixture.windowId, "旧书店装帧工具清单");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.equal(compactionCalls, 3);
    assert.ok(releaseDelayed !== null, "延迟整理应已挂起");

    // 等待期间发起合批（连续两条未处理消息）进入第 6 轮：仍沿用旧左边界=1，且合批两条消息均保留真实身份
    fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
      content: "港口灯塔写生选址",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
      content: "顺便带上水彩速写本",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const turn6 = model.requests[5]!;
    assert.ok(turn6.messages.some((m) => m.content.endsWith("春季樱花赏花路线")), "等待整理期间沿用旧窗口");
    assert.ok(turn6.messages.some((m) => m.content === "港口灯塔写生选址" && m.source?.currentUserRequest));
    assert.ok(turn6.messages.some((m) => m.content === "顺便带上水彩速写本" && m.source?.currentUserRequest));

    // 放行延迟整理 -> 原子切换到 v1 与对齐到 user 消息的新左边界
    const release = releaseDelayed as (() => void) | null;
    assert.ok(release !== null);
    release();
    await fixture.app.conversation.waitForWindowCompactions(fixture.roleId);
    const switchedState = withStorage(fixture, ({ business }) =>
      getWindowContextState(business.db, fixture.windowId),
    );
    assert.ok(switchedState !== null);
    assert.equal(switchedState.summaryVersion, 1);
    assert.ok(switchedState.historyLeftSequence > 1);
    assert.equal(switchedState.coveredUntilSequence, switchedState.historyLeftSequence - 1);

    // 第 7 轮：携带 v1 滚动摘要，历史从新左边界开始（零缺口、零重复、且左边界对齐 user 消息）
    submitMessage(fixture, fixture.windowId, "天文馆观测流星雨");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const turn7 = model.requests[6]!;
    assert.ok(turn7.system.includes("当前窗口早期历史滚动摘要（版本 v1"));
    assert.equal(turn7.messages[0]?.role, "user", "切换后的历史左边界必须对齐完整交互起点（user）");
    assert.ok(!turn7.messages.some((m) => m.content === "春季樱花赏花路线"), "已被摘要覆盖的早期消息已移出");
    assert.ok(turn7.messages.some((m) => m.content === "顺便带上水彩速写本"), "未被移出的近期消息必须完整保留");
    assert.equal(
      turn7.messages.filter((m) => m.content === "天文馆观测流星雨").length,
      1,
      "当前输入不得重复出现",
    );

    // 验证 tryCommitWindowSummary 幂等与单调保护（旧版本或覆盖不足均拒）
    withStorage(fixture, ({ business }) => {
      const stale = tryCommitWindowSummary(business.db, {
        windowId: fixture.windowId,
        roleId: fixture.roleId,
        expectedSummaryVersion: 0,
        summaryText: "过期摘要",
        coveredUntilSequence: 99,
        proposedLeftSequence: 100,
        latestCommittedSequence: 100,
        now: "2026-11-28T12:00:00.000Z",
      });
      assert.equal(stale.committed, false);
      const selected = selectCycleHistory(
        business.db,
        fixture.roleId,
        fixture.windowId,
        new Set(),
        "2026-11-28T12:00:00.000Z",
        { baseMessages: 4, triggerNewMessages: 2 },
      );
      assert.equal(selected.state.summaryVersion, 1);
    });
  } finally {
    await fixture.close();
  }
});

test("窗口历史与整理查询排除已删除 tombstone（DL-204）", async () => {
  const fixture = createCustomFixture(new ScriptedChatModel([]));
  try {
    const now = "2026-11-30T00:00:00.000Z";
    let tombstoneSequence = 0;
    withStorage(fixture, ({ business }) => {
      const store = new ConversationStore(
        business.db,
        fixture.roleId,
        "Asia/Shanghai",
      );
      const execution = business.createExecution({
        roleId: fixture.roleId,
        windowId: fixture.windowId,
        triggerType: "user_message",
      });
      business.db
        .prepare("UPDATE executions SET status = 'completed' WHERE execution_id = ?")
        .run(execution.executionId);
      business.submitMessage(fixture.roleId, fixture.windowId, {
        content: "第一句",
        submissionId: randomUUID(),
        sourcePlatform: "nowadays",
      });
      store.insertAssistantMessage({
        windowId: fixture.windowId,
        content: "回复一",
        status: "completed",
        executionId: execution.executionId,
        now,
      });
      business.submitMessage(fixture.roleId, fixture.windowId, {
        content: "第二句",
        submissionId: randomUUID(),
        sourcePlatform: "nowadays",
      });
      store.insertAssistantMessage({
        windowId: fixture.windowId,
        content: "回复二",
        status: "completed",
        executionId: execution.executionId,
        now,
      });
      // 重新生成失败留下的墓碑：序号最大，但不应进入历史、也不应成为新左边界。
      const tombstone = store.insertAssistantMessage({
        windowId: fixture.windowId,
        content: "失败替换的半句",
        status: "completed",
        executionId: execution.executionId,
        now,
      });
      business.db
        .prepare(
          "UPDATE messages SET status = 'regenerate_discarded', deleted_at = ? WHERE message_id = ?",
        )
        .run(now, tombstone.messageId);
      tombstoneSequence = tombstone.sequence;
    });

    withStorage(fixture, ({ business }) => {
      const selected = selectCycleHistory(
        business.db,
        fixture.roleId,
        fixture.windowId,
        new Set(),
        now,
        { baseMessages: 30, triggerNewMessages: 20 },
      );
      assert.deepEqual(
        selected.messages.map((message) => message.content),
        ["第一句", "回复一", "第二句", "回复二"],
      );
      assert.equal(
        selected.messages.some(
          (message) => message.content === "失败替换的半句",
        ),
        false,
      );
      // 新左边界落在已删除 tombstone 上时拒绝提交，避免把墓碑当成完整交互起点。
      const commit = tryCommitWindowSummary(business.db, {
        windowId: fixture.windowId,
        roleId: fixture.roleId,
        expectedSummaryVersion: selected.state.summaryVersion,
        summaryText: "覆盖前四条的摘要",
        coveredUntilSequence: tombstoneSequence - 1,
        proposedLeftSequence: tombstoneSequence,
        latestCommittedSequence: tombstoneSequence - 1,
        now,
      });
      assert.deepEqual(commit, {
        committed: false,
        reason: "INVALID_BOUNDARY",
      });
    });
  } finally {
    await fixture.close();
  }
});

test("alignKeepStartIndex 普通相邻问答保留完整交互起点", () => {
  const messages: ConversationMessageView[] = Array.from({ length: 12 }, (_, i) => ({
    messageId: `m${i + 1}`,
    windowId: "w",
    sender: i % 2 === 0 ? "user" : "assistant",
    content: `#${i + 1}`,
    status: "completed",
    sequence: i + 1,
    createdAt: "2026-11-30T00:00:00.000Z",
  }));
  // 长度 12、保留 5 条 -> 目标索引 7 为 assistant，向前对齐到完整问答起点 6。
  assert.equal(alignKeepStartIndex(messages, 5), 6);
  // 历史不超过保留量时从头开始。
  assert.equal(alignKeepStartIndex(messages.slice(0, 4), 5), 0);
});

test("DL-203 连续故事续写以真实续写起点压缩，不退到很早的用户消息", async () => {
  const fixture = createCustomFixture(new ScriptedChatModel([]));
  try {
    const now = "2026-11-30T00:00:00.000Z";
    // 1 条用户种子 + 29 条故事续写助手消息 = 30 条，先建立窗口周期状态。
    let executionId = "";
    withStorage(fixture, ({ business }) => {
      business.updateWindowSettings({
        roleId: fixture.roleId,
        windowId: fixture.windowId,
        dialogueMode: "story",
        storyAutoContinue: true,
      });
      business.submitMessage(fixture.roleId, fixture.windowId, {
        content: "水杉林里的约定",
        submissionId: randomUUID(),
        sourcePlatform: "nowadays",
      });
      const store = new ConversationStore(business.db, fixture.roleId, "Asia/Shanghai");
      const { intent } = store.createStoryContinueIntent({
        windowId: fixture.windowId,
        submissionId: randomUUID(),
        now,
      });
      const begun = store.beginStoryContinuation({ intentId: intent.intentId, now });
      assert.ok(begun);
      executionId = begun!.execution.executionId;
      for (let i = 0; i < 29; i += 1) {
        store.insertAssistantMessage({
          windowId: fixture.windowId,
          content: `续写第 ${i + 1} 段`,
          status: "completed",
          executionId,
          now,
        });
      }
      business.db
        .prepare("UPDATE executions SET status = 'completed' WHERE execution_id = ?")
        .run(executionId);
    });

    const first = withStorage(fixture, ({ business }) =>
      selectCycleHistory(
        business.db,
        fixture.roleId,
        fixture.windowId,
        new Set(),
        now,
        { baseMessages: 30, triggerNewMessages: 20 },
      ),
    );
    assert.equal(first.compaction, null);

    // 再追加 20 条续写，达到 n=20 的整理阈值。
    withStorage(fixture, ({ business }) => {
      const store = new ConversationStore(business.db, fixture.roleId, "Asia/Shanghai");
      for (let i = 0; i < 20; i += 1) {
        store.insertAssistantMessage({
          windowId: fixture.windowId,
          content: `续写第 ${i + 30} 段`,
          status: "completed",
          executionId,
          now,
        });
      }
    });

    const second = withStorage(fixture, ({ business }) =>
      selectCycleHistory(
        business.db,
        fixture.roleId,
        fixture.windowId,
        new Set(),
        now,
        { baseMessages: 30, triggerNewMessages: 20 },
      ),
    );
    assert.equal(second.shouldCompact, true);
    assert.ok(second.compaction, "连续续写达到阈值后必须能生成整理计划");
    // 左边界停在目标索引（消息序号 21）的真实续写起点，而不是退回种子用户消息（序号 1）。
    assert.equal(second.compaction!.proposedLeftSequence, 21);
    assert.equal(second.compaction!.evictedMessages[0]?.sequence, 1);

    // 对照：无真实续写标记时纯 user 对齐会退到很早的种子用户消息，导致无法压缩。
    const continuationIds = new Set(
      second.messages
        .filter((message) => message.sender === "assistant")
        .map((message) => message.messageId),
    );
    assert.equal(alignKeepStartIndex(second.messages, 30, continuationIds), 20);
    // B-03：lowerBound >= 1，即使无续写标记也不退回到索引 0，防止 30+n 压缩死锁。
    assert.equal(alignKeepStartIndex(second.messages, 30), 20);
  } finally {
    await fixture.close();
  }
});

test("§8.2 #2 B-02 工具续轮保留首轮 activeRecall 且同执行跨轮次 worldbook_usage 不重复记账", async () => {
  const model = new ScriptedChatModel([
    () => [
      { type: "tool_call", callId: "tc-wardrobe", name: "wardrobe_list", arguments: {} },
      { type: "completed", stopReason: "tool_calls" },
    ],
    (request) => {
      assert.match(request.turnContext ?? "", /东京铁塔回忆/);
      return [
        { type: "text_delta", text: "记得我们约在东京铁塔看樱花。" },
        { type: "completed", stopReason: "stop" },
      ];
    },
  ]);
  const fixture = createCustomFixture(model);
  try {
    fixture.app.services.roles.putWorldbooks(fixture.roleId, 0, [
      {
        id: "wb-1",
        name: "约定",
        enabled: true,
        entries: [
          {
            id: "e-sakura",
            title: "樱花约定",
            keywords: ["樱花"],
            content: "春天一起去看夜樱。",
            enabled: true,
            visibility: "known",
          },
        ],
      },
    ]);
    seedEvent(fixture, {
      content: "上个月去过东京铁塔",
      title: "东京铁塔回忆",
      summary: "一起登上观景台看夜景。",
      occurredAt: "2026-12-01T12:00:00.000Z",
      tags: { topic: ["东京铁塔", "樱花"] },
    });

    submitMessage(fixture, fixture.windowId, "东京铁塔 樱花");
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    assert.equal(model.requests.length, 2);
    assert.match(model.requests[0]!.turnContext ?? "", /东京铁塔回忆/);
    assert.match(model.requests[1]!.turnContext ?? "", /东京铁塔回忆/);

    const executionId = withStorage(fixture, ({ business }) => {
      const row = business.db
        .prepare("SELECT execution_id AS id FROM executions WHERE role_id = ? ORDER BY rowid DESC LIMIT 1")
        .get(fixture.roleId) as { id: string };
      return row.id;
    });
    const usage = fixture.app.services.roles.getWorldbookUsage(fixture.roleId, executionId);
    assert.equal(usage.length, 1);
    assert.equal(usage[0]?.entryId, "e-sakura");
  } finally {
    await fixture.close();
  }
});

test("§8.2 #4 B-11 流式分片思考标签剥离先于场景与演出标签，且不影响 replyFormat/TTS/账本", async () => {
  const png1x1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const model = new ScriptedChatModel([
    [
      { type: "text_delta", text: "<thinking>先构思场景 [[nd:sce" },
      { type: "text_delta", text: "ne]]{\"timeAndScene\":{\"location\":\"假地点\"}}[[/nd:scene]]</thin" },
      { type: "text_delta", text: "king>\n[[nd:sprite=微笑;voice=温柔]]*抬头看你*" },
      { type: "text_delta", text: "“晚安。”[[nd:scene]]{\"timeAndScene\":{\"location\":\"客厅\"}}[[/nd:scene]]" },
      { type: "completed", stopReason: "stop" },
    ],
  ]);
  const fixture = createCustomFixture(model);
  try {
    const outfit = await fixture.app.services.appearance.importOutfit(fixture.roleId, {
      name: "日常便服",
      description: "米色针织衫",
      home: { fileName: "home.png", data: png1x1 },
      sprites: [{ fileName: "微笑.png", data: png1x1 }],
    });
    fixture.app.services.roles.setState(fixture.roleId, { state: { outfitId: outfit.outfitId } });
    fixture.app.services.roles.saveRoleDialoguePreset(fixture.roleId, {
      presetId: "system",
      dialogueMode: "chat",
      legacySceneLedgerEnabled: true,
      stripThinkingTags: true,
    });
    fixture.app.services.voice.saveVoice(fixture.roleId, {
      protocol: "nowadays-tts-v1",
      baseUrl: "http://127.0.0.1:1",
      ttsEngine: "indextts",
      voiceSource: { kind: "preset", voiceId: "zh_female_gentle" },
    });

    submitMessage(fixture, fixture.windowId, "晚安呀。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const page = fixture.app.services.messages.list(fixture.roleId, fixture.windowId, 0, 50);
    const assistant = page.items.filter((m) => m.sender === "assistant").at(-1);
    assert.ok(assistant);
    assert.equal(assistant.content, "*抬头看你*“晚安。”");
    assert.equal(replyFormat(assistant.content), null);
    const segments = page.segments.filter((s) => s.messageId === assistant.messageId);
    assert.ok(segments.length >= 2);
    const smileId = outfit.sprites[0]?.assetId;
    assert.ok(segments.some((s) => s.spriteAssetId === smileId && s.voiceEmotion === "温柔"));

    withStorage(fixture, ({ business }) => {
      const ledger = new SceneLedgerStore(business.db, fixture.roleId);
      const state = ledger.getWindowState(fixture.windowId, "chat").state;
      assert.equal(state.timeAndScene.location, "客厅");
    });
  } finally {
    await fixture.close();
  }
});


test("排雷回归：冷启动窗口超过基础阈值时不跳过前段历史，首次压缩覆盖完整前缀", async () => {
  const fixture = createCustomFixture(new ScriptedChatModel([]));
  try {
    const now = "2026-12-25T10:00:00.000Z";
    withStorage(fixture, ({ business }) => {
      const store = new ConversationStore(business.db, fixture.roleId, "Asia/Shanghai");
      const exec = business.createExecution({ roleId: fixture.roleId, windowId: fixture.windowId, triggerType: "user_message" });
      business.db.prepare("UPDATE executions SET status = 'completed' WHERE execution_id = ?").run(exec.executionId);
      for (let i = 1; i <= 10; i++) {
        business.submitMessage(fixture.roleId, fixture.windowId, {
          content: `用户消息 ${i}`, submissionId: randomUUID(), sourcePlatform: "nowadays",
        });
        store.insertAssistantMessage({
          windowId: fixture.windowId, content: `助手回复 ${i}`, status: "completed", executionId: exec.executionId, now,
        });
      }
      const cycle = selectCycleHistory(business.db, fixture.roleId, fixture.windowId, new Set(), now, {
        baseMessages: 6, triggerNewMessages: 4,
      });
      assert.equal(cycle.state.historyLeftSequence, 1);
      assert.equal(cycle.shouldCompact, true);
      assert.ok(cycle.compaction !== null);
      assert.equal(cycle.compaction.evictedMessages[0]?.sequence, 1);
      assert.equal(cycle.compaction.targetCoveredUntilSequence, cycle.compaction.proposedLeftSequence - 1);
    });
  } finally {
    await fixture.close();
  }
});

test("排雷对抗回归：超长冷启动历史按模型真实输入预算分批整理，不触发永久超限失败循环", async () => {
  const compactionRequests: ModelRequest[] = [];
  const chatModel = new ScriptedChatModel([
    [{ type: "text_delta", text: "第一轮回复。" }, { type: "completed", stopReason: "stop" }],
    [{ type: "text_delta", text: "第二轮回复。" }, { type: "completed", stopReason: "stop" }],
  ]);
  const fixture = createCustomFixture(chatModel, {
    windowCycle: { baseMessages: 6, triggerNewMessages: 4 },
    modelPortFactory: () => ({
      async *stream(request) {
        if (request.system.includes("输出纯文本中文滚动摘要")) {
          compactionRequests.push(request);
          const userMsg = request.messages[0]?.role === "user" && typeof request.messages[0].content === "string"
            ? request.messages[0].content : "";
          const tokens = estimateTextTokens(request.system + "\n" + userMsg, "openai-chat", "gpt-4o");
          // 模拟 8192 上下文模型：单次输入超 6144 tokens 直接拒收
          if (tokens > 6144) throw new Error("CONTEXT_LENGTH_EXCEEDED");
          yield { type: "text_delta", text: "早期已整理摘要：双方持续交流长段近况。" };
          yield { type: "completed", stopReason: "stop" };
          return;
        }
        if (request.system.includes("立绘标注器") || request.system.includes("segmentId")) {
          yield { type: "text_delta", text: '{"annotations":[]}' };
          yield { type: "completed", stopReason: "stop" };
          return;
        }
        yield* chatModel.stream(request);
      },
    }),
  });
  try {
    // 将默认模型容量设为 8192 总窗口，复现超长冷启动积压
    const resource = fixture.app.services.resources.list().find((item) => item.kind === "model");
    assert.ok(resource);
    fixture.app.services.resources.update(resource.resourceId, {
      config: {
        ...resource.config,
        contextWindowTokens: 8192,
        maxInputTokens: 8192,
        maxOutputTokens: 2048,
      },
    });
    const now = "2026-12-25T10:00:00.000Z";
    const longBody = "今天我们在老街茶馆聊了很多琐碎的日常和书店的安排。".repeat(8);
    withStorage(fixture, ({ business }) => {
      const store = new ConversationStore(business.db, fixture.roleId, "Asia/Shanghai");
      const exec = business.createExecution({ roleId: fixture.roleId, windowId: fixture.windowId, triggerType: "user_message" });
      business.db.prepare("UPDATE executions SET status = 'completed' WHERE execution_id = ?").run(exec.executionId);
      // 写入 80 条长历史（约 24,000+ tokens，远超 8192 总窗口）
      for (let i = 1; i <= 40; i++) {
        business.submitMessage(fixture.roleId, fixture.windowId, {
          content: `第${i}轮用户长段：${longBody}`, submissionId: randomUUID(), sourcePlatform: "nowadays",
        });
        store.insertAssistantMessage({
          windowId: fixture.windowId, content: `第${i}轮角色长段：${longBody}`, status: "completed", executionId: exec.executionId, now,
        });
      }
      // 将历史预置用户消息标为已处理，模拟真实的超长冷启动已提交窗口历史。
      business.db.prepare("UPDATE messages SET processed_by_execution_id = ? WHERE window_id = ? AND sender = 'user'")
        .run(exec.executionId, fixture.windowId);
    });

    submitMessage(fixture, fixture.windowId, "新的第41轮对话。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    await fixture.app.conversation.waitForWindowCompactions(fixture.roleId);
    assert.equal(compactionRequests.length, 1);
    const state1 = withStorage(fixture, ({ business }) => getWindowContextState(business.db, fixture.windowId));
    assert.ok(state1);
    assert.equal(state1.summaryVersion, 1);
    assert.ok(state1.coveredUntilSequence > 0 && state1.coveredUntilSequence < 74);
    assert.equal(state1.historyLeftSequence, state1.coveredUntilSequence + 1);

    // 下一轮继续平滑推进下一批，不卡死在超限循环中
    submitMessage(fixture, fixture.windowId, "新的第42轮对话。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    await fixture.app.conversation.waitForWindowCompactions(fixture.roleId);
    assert.equal(compactionRequests.length, 2);
    const state2 = withStorage(fixture, ({ business }) => getWindowContextState(business.db, fixture.windowId));
    assert.ok(state2);
    assert.equal(state2.summaryVersion, 2);
    assert.ok(state2.coveredUntilSequence > state1.coveredUntilSequence);
    assert.equal(state2.historyLeftSequence, state2.coveredUntilSequence + 1);
  } finally {
    await fixture.close();
  }
});

test("Gate 9 (P1-07)：超长单条消息压缩基于完整原文核验否定与金额，且失败时可确定性留档推进", async () => {
  const compactionOutputs = [
    // 第一轮模型错误总结“用户同意去钟楼”（无“已”字），但原文中段写着“我未同意去钟楼，也没有同意转账，金额是837元。” -> 必须拦截并降级为确定性留档推进
    "用户同意去钟楼。",
    // 第二轮模型提取中段数字“金额是837元。” -> 基于完整原文放行
    "金额是837元。",
  ];
  let compactCallIndex = 0;
  const chatModel = new ScriptedChatModel([
    [{ type: "text_delta", text: "第一轮收到。" }, { type: "completed", stopReason: "stop" }],
    [{ type: "text_delta", text: "第二轮收到。" }, { type: "completed", stopReason: "stop" }],
  ]);
  const fixture = createCustomFixture(chatModel, {
    windowCycle: { baseMessages: 2, triggerNewMessages: 2 },
    modelPortFactory: () => ({
      async *stream(request) {
        if (request.system.includes("输出纯文本中文滚动摘要")) {
          const out = compactionOutputs[compactCallIndex++] ?? "常规记录。";
          yield { type: "text_delta", text: out };
          yield { type: "completed", stopReason: "stop" };
          return;
        }
        if (request.system.includes("立绘标注器") || request.system.includes("segmentId")) {
          yield { type: "text_delta", text: '{"annotations":[]}' };
          yield { type: "completed", stopReason: "stop" };
          return;
        }
        yield* chatModel.stream(request);
      },
    }),
  });
  try {
    const resource = fixture.app.services.resources.list().find((item) => item.kind === "model");
    assert.ok(resource);
    fixture.app.services.resources.update(resource.resourceId, {
      config: {
        ...resource.config,
        contextWindowTokens: 8192,
        maxInputTokens: 8192,
        maxOutputTokens: 2048,
      },
    });
    const now = "2026-12-25T10:00:00.000Z";
    const filler = "今天在旧街口散步买了面包顺便整理了书架。".repeat(220);
    const hugeMessage = `${filler}我未同意去钟楼，也没有同意转账，金额是837元。${filler}`;
    withStorage(fixture, ({ business }) => {
      const store = new ConversationStore(business.db, fixture.roleId, "Asia/Shanghai");
      const exec = business.createExecution({ roleId: fixture.roleId, windowId: fixture.windowId, triggerType: "user_message" });
      business.db.prepare("UPDATE executions SET status = 'completed' WHERE execution_id = ?").run(exec.executionId);
      business.submitMessage(fixture.roleId, fixture.windowId, {
        content: hugeMessage, submissionId: randomUUID(), sourcePlatform: "nowadays",
      });
      store.insertAssistantMessage({
        windowId: fixture.windowId, content: "我记下了你的意思。", status: "completed", executionId: exec.executionId, now,
      });
      business.submitMessage(fixture.roleId, fixture.windowId, {
        content: "先聊到这里。", submissionId: randomUUID(), sourcePlatform: "nowadays",
      });
      store.insertAssistantMessage({
        windowId: fixture.windowId, content: "好的。", status: "completed", executionId: exec.executionId, now,
      });
      business.db.prepare("UPDATE messages SET processed_by_execution_id = ? WHERE window_id = ? AND sender = 'user'")
        .run(exec.executionId, fixture.windowId);
    });

    // 第一轮触发压缩：模型错误回答“用户已同意转账。”必须被完整原文拦截，绝不落盘错误事实，同时以留档占位安全推进覆盖线
    submitMessage(fixture, fixture.windowId, "新的消息一。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    await fixture.app.conversation.waitForWindowCompactions(fixture.roleId);
    const state1 = withStorage(fixture, ({ business }) => getWindowContextState(business.db, fixture.windowId));
    assert.ok(state1);
    assert.equal(state1.summaryVersion, 1);
    assert.ok(state1.coveredUntilSequence >= 1);
    assert.doesNotMatch(state1.summaryText, /用户同意去钟楼|已同意转账/);
    assert.match(state1.summaryText, /#1 .*用户.*未同意去钟楼.*没有同意转账/u);

    // 再压入一条同样超长且含 837 元的消息，第二轮模型回答“金额是837元。”必须基于完整原文核验通过
    withStorage(fixture, ({ business }) => {
      const store = new ConversationStore(business.db, fixture.roleId, "Asia/Shanghai");
      const exec = business.createExecution({ roleId: fixture.roleId, windowId: fixture.windowId, triggerType: "user_message" });
      business.db.prepare("UPDATE executions SET status = 'completed' WHERE execution_id = ?").run(exec.executionId);
      business.submitMessage(fixture.roleId, fixture.windowId, {
        content: hugeMessage, submissionId: randomUUID(), sourcePlatform: "nowadays",
      });
      store.insertAssistantMessage({
        windowId: fixture.windowId, content: "明白。", status: "completed", executionId: exec.executionId, now,
      });
      business.db.prepare("UPDATE messages SET processed_by_execution_id = ? WHERE window_id = ? AND sender = 'user'")
        .run(exec.executionId, fixture.windowId);
    });
    submitMessage(fixture, fixture.windowId, "新的消息二。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    await fixture.app.conversation.waitForWindowCompactions(fixture.roleId);
    const state2 = withStorage(fixture, ({ business }) => getWindowContextState(business.db, fixture.windowId));
    assert.ok(state2);
    assert.equal(state2.summaryVersion, 2);
    assert.match(state2.summaryText, /837元/);
  } finally {
    await fixture.close();
  }
});

test("窗口按实际处理执行归组，压缩起点不截掉同批连续来句，也不跨短信", async t => {
  const fixture = createCustomFixture(new ScriptedChatModel([]));
  t.after(() => fixture.close());
  withStorage(fixture, ({ business }) => {
    const { windowId, roleId } = fixture;
    const store = new ConversationStore(business.db, roleId);
    for (const count of [1, 3]) {
      for (let i = 0; i < count; ++i) {
        business.submitMessage(roleId, windowId, { content: "消息" + i, submissionId: randomUUID(), sourcePlatform: "nowadays" });
      }
      const { execution, messages } = store.beginExecution({ windowId })!;
      assert.equal(messages.length, count);
      store.commitConversation({ executionId: execution.executionId, content: "回复", statePatch: {}, countsAsConversationRound: false });
    }
    const cycle = selectCycleHistory(business.db, roleId, windowId, new Set(), new Date().toISOString(),
      { baseMessages: 2, triggerNewMessages: 1 });
    const last = cycle.messages.at(-1)!.interactionKey;
    assert.ok(last);
    assert.deepEqual(cycle.messages.slice(-4).map(m => m.interactionKey), [last, last, last, last]);
    assert.notEqual(cycle.messages[1]!.interactionKey, last);
    assert.equal(cycle.compaction?.evictedMessages.length, 2);
    assert.equal(alignKeepStartIndex(cycle.messages.map((m, i) => i === 2 ? { ...m, channel: "phone" } : m), 2), 3);
  });
});
