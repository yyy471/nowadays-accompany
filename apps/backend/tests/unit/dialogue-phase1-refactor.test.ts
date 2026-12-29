import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { selectAgentContext } from "../../src/application/conversation/agent-context.js";
import { stripInlineVisibleTagsFromContinuation } from "../../src/application/conversation/agent-graph.js";
import { loadAgentTools } from "../../src/application/conversation/agent-tools.js";
import { createPromptBuilder } from "../fixtures/prompt-builder.js";
import { compareWirePrefixes } from "../../src/application/conversation/context-budget.js";
import {
  alignKeepStartIndex,
  selectCycleHistory,
} from "../../src/application/conversation/window-context-cycle.js";
import { savedMemoryReads } from "../../src/application/memory/memory-read-projection.js";
import {
  roleCardPayloadForDialogue,
  splitRoleCardForDialogue,
} from "../../src/application/role/role-card-dialogue.js";
import {
  buildManualDialoguePreset,
  CONSISTENCY_GUARDRAIL_RULES,
  createDefaultRoleDialoguePresetConfig,
  resolveEffectiveRolePreset,
  selectGuardrailRules,
  STORY_AUTO_CONTINUE_PROMPT_TEXT,
  STORY_MODE_PROMPT_TEXT,
} from "../../src/domain/dialogue-preset.js";
import { InlineThinkTagParser, parseInlineThinkTags } from "../../src/domain/inline-think-tags.js";
import { renderPromptMacros, stripPromptComments } from "../../src/domain/prompt-macros.js";
import { createEmptyWindowSceneState, formatSceneStateForPrompt } from "../../src/domain/scene-ledger.js";
import { serializeModelRequest } from "../../src/model/protocol-serializers.js";
import { buildGoogleHeaders } from "../../src/model/google-gemini.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { listFeedDialogueActions } from "../../src/storage/conversation/feed-actions.js";
import { localDateTimeLabelFromIso } from "../../src/storage/memory/evidence.js";
import { createFixture, withStorage } from "../fixtures/conversation-fixture.js";

test("B-01 + B-07 Anthropic 3 块 4 断点：ephemeralEvidence 移至 BP4 之后、邻接规则与 max_tokens 默认值正确", () => {
  const mkReq = (evText: string) =>
    selectAgentContext({
      protocol: "anthropic-messages",
      baseUrl: "https://api.anthropic.com/v1",
      resuming: false,
      evidenceQuery: "测试",
      prompt: {
        required: "核心角色正文",
        stablePrefix: "核心角色正文",
        sessionStable: "会话渠道与格式规范",
        cycleStable: "早期对话滚动摘要",
        turnRequired: "当前状态：晴天",
        optional: [],
        requiredFooter: "分段脚注保留",
      },
      request: {
        modelName: "claude-sonnet-4-5",
        system: "",
        tools: [{ name: "history_lookup", description: "回查", inputSchema: { type: "object" } }],
        messages: [
          { role: "user", content: "历史问题", source: { messageId: "h1", sentAt: "2026-12-07T02:00:00.000Z" } },
          { role: "assistant", content: "历史回答", source: { messageId: "h2", sentAt: "2026-12-07T02:01:00.000Z" } },
          {
            role: "user",
            content: evText,
            source: { messageId: "ev1", sentAt: "2026-12-01T02:00:00.000Z", ephemeralEvidence: true },
          },
          { role: "user", content: "当前提问", source: { messageId: "u1", currentUserRequest: true } },
        ],
      },
    });

  const wireA = serializeModelRequest("anthropic-messages", "https://api.anthropic.com/v1", mkReq("证据甲"));
  const wireB = serializeModelRequest("anthropic-messages", "https://api.anthropic.com/v1", mkReq("完全不同的证据乙"));
  const parsedA = JSON.parse(wireA) as {
    system: Array<{ text: string; cache_control?: { type: string } }>;
    tools: Array<{ cache_control?: { type: string } }>;
    messages: Array<{ role: string; content: Array<{ type: string; text?: string; cache_control?: { type: string } }> }>;
    max_tokens: number;
  };

  assert.equal(parsedA.system.length, 3);
  assert.equal(parsedA.tools[0]?.cache_control, undefined);
  assert.equal((wireA.match(/"cache_control":\{"type":"ephemeral"\}/g) ?? []).length, 4);
  // 校验 BP4 落在历史回答末尾，且不随 user+user 合并漂移到末尾；turnContext 在其后；分段脚注在 turnContext 中。
  const h2Item = parsedA.messages[1]!;
  assert.equal(h2Item.role, "assistant");
  assert.equal(h2Item.content.at(-1)?.cache_control?.type, "ephemeral");
  const tailItem = parsedA.messages[2]!;
  assert.equal(tailItem.role, "user");
  assert.ok(tailItem.content.some((b) => (b.text ?? "").includes("分段脚注保留")));
  assert.ok(tailItem.content.every((b) => b.cache_control === undefined));

  // 替换 ephemeralEvidence 时，前缀完整复用至 BP4 结束（h2Item）之后！
  const prefixDiff = compareWirePrefixes(wireA, wireB);
  const afterH2 = wireA.indexOf('"历史回答"') + '"历史回答"'.length;
  assert.ok(prefixDiff.commonPrefixLength > afterH2, "更改临时证据不得击穿 BP1–BP4 前缀");

  // B-07：以 assistant 开头 + 连续两个纯文本 assistant + 以 assistant 结尾 -> 正确规范化
  const normalizedWire = serializeModelRequest("anthropic-messages", "https://api.anthropic.com/v1", {
    modelName: "claude-sonnet-4-5",
    system: "sys",
    tools: [],
    promptCaching: true,
    messages: [
      { role: "assistant", content: "先说一句" },
      { role: "assistant", content: "再接一句" },
    ],
  });
  const normParsed = JSON.parse(normalizedWire) as {
    max_tokens: number;
    messages: Array<{ role: string; content: Array<{ text?: string }> }>;
  };
  assert.equal(normParsed.max_tokens, 4096);
  assert.equal(normParsed.messages[0]?.role, "user");
  assert.equal(normParsed.messages[1]?.role, "assistant");
  assert.equal(normParsed.messages[1]?.content.length, 2);
  assert.equal(normParsed.messages[2]?.role, "user");

  // B-07：openai-responses 空 messages + 非空 turnContext 补齐 APPLICATION_TRIGGER_INPUT
  const respWire = serializeModelRequest("openai-responses", "https://api.openai.com/v1", {
    modelName: "gpt-5",
    system: "sys",
    turnContext: "动态轮次上下文",
    tools: [],
    messages: [],
  });
  const respParsed = JSON.parse(respWire) as { input: Array<{ role: string; content: Array<{ text: string }> }> };
  assert.equal(respParsed.input.length, 2);
  assert.equal(respParsed.input[0]?.role, "developer");
  assert.equal(respParsed.input[1]?.role, "user");
});

test("B-03 forceEarlyCompaction 在超长少量消息（<=baseMessages 且 >6）时触发且不回退到 index=0", async () => {
  const fixture = createFixture([]);
  try {
    const res = withStorage(fixture, ({ business }) => {
      const exec = business.createExecution({
        roleId: fixture.roleId,
        windowId: fixture.windowId,
        triggerType: "user_message",
      });
      for (let i = 1; i <= 12; i += 1) {
        const sender = i % 2 === 1 ? "user" : "assistant";
        business.db
          .prepare(
            `INSERT INTO messages (message_id, window_id, sender, content, source_platform, status, sequence, submission_id, submission_hash, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'nowadays', 'sent', ?, NULL, NULL, ?, ?)`,
          )
          .run(
            `m-${i}`,
            fixture.windowId,
            sender,
            `消息 ${i}`,
            i,
            `2026-12-08T00:${String(i).padStart(2, "0")}:00.000Z`,
            `2026-12-08T00:${String(i).padStart(2, "0")}:00.000Z`,
          );
      }
      // 首次初始化周期状态，随后在 forceEarlyCompaction=true 时触发 <= baseMessages 的提前整理。
      selectCycleHistory(
        business.db,
        fixture.roleId,
        fixture.windowId,
        new Set(),
        "2026-12-08T00:30:00.000Z",
        { baseMessages: 60, triggerNewMessages: 20 },
      );
      const cycle = selectCycleHistory(
        business.db,
        fixture.roleId,
        fixture.windowId,
        new Set(),
        "2026-12-08T01:00:00.000Z",
        { baseMessages: 60, triggerNewMessages: 20 },
        true,
      );
      return { cycle, aligned: alignKeepStartIndex(cycle.messages, 6) };
    });
    assert.equal(res.cycle.shouldCompact, true);
    assert.ok(res.cycle.compaction !== null);
    assert.ok(res.cycle.compaction.proposedLeftSequence >= 2);
    assert.ok(res.aligned >= 1);
  } finally {
    await fixture.close();
  }
});

test("B-04 预算倒序锁定近期 4 组已提交历史，且召回超限时标题与尾注一并回滚", () => {
  const result = selectAgentContext({
    protocol: "openai-chat",
    baseUrl: "https://offline.invalid/v1",
    resuming: false,
    evidenceQuery: "问题",
    maxInputChars: 400,
    maxOutputChars: 100,
    prompt: {
      required: "核心身份设定。",
      stablePrefix: "核心身份设定。",
      turnRequired: "当前状态：{}",
      optional: [
        "自动召回的相关长期记忆概况（不是完整原文）：",
        {
          recall: { type: "event", id: "e1" },
          text: "很长的一段回忆".repeat(80),
        },
        "如果时间、已讲范围或事情经过会影响回答，先核对细节，不要仅凭概况编造原文。",
      ],
    },
    request: {
      modelName: "gpt-4o",
      system: "",
      tools: [],
      messages: [
        { role: "user", content: "近期历史一", source: { messageId: "m1" } },
        { role: "assistant", content: "近期历史二", source: { messageId: "m2" } },
        { role: "user", content: "当前消息", source: { currentUserRequest: true } },
      ],
    },
  });
  assert.ok(result.messages.some((m) => m.content === "近期历史一"));
  assert.ok(result.messages.some((m) => m.content === "近期历史二"));
  assert.doesNotMatch(result.turnContext ?? "", /自动召回的相关长期记忆概况|不要仅凭概况编造原文/);
});

test("B-08 跨午夜首条历史标注固定不变，剧情时钟隐藏现实时间", () => {
  const local = localDateTimeLabelFromIso("2026-12-08T15:59:59.000Z", "Asia/Shanghai");
  assert.equal(local.localDate, "2026-12-08");
  assert.equal(local.label, "2026-12-08 周二 23:59");

  const msgs = [
    { role: "user" as const, content: "昨晚说的", source: { messageId: "m1", sentAt: "2026-12-08T14:00:00.000Z" } },
    { role: "assistant" as const, content: "记下了", source: { messageId: "m2", sentAt: "2026-12-08T14:01:00.000Z" } },
    { role: "user" as const, content: "早安", source: { messageId: "m3", currentUserRequest: true } },
  ];
  const day1 = selectAgentContext({
    protocol: "anthropic-messages",
    baseUrl: "https://api.anthropic.com/v1",
    resuming: false,
    evidenceQuery: "",
    prompt: {
      required: "角色设定",
      stablePrefix: "角色设定",
      optional: [],
      dialogueClock: { today: "2026-12-08", timeZone: "Asia/Shanghai" },
    },
    request: { modelName: "claude-sonnet-4-5", system: "", tools: [], messages: msgs },
  });
  const day2 = selectAgentContext({
    protocol: "anthropic-messages",
    baseUrl: "https://api.anthropic.com/v1",
    resuming: false,
    evidenceQuery: "",
    prompt: {
      required: "角色设定",
      stablePrefix: "角色设定",
      optional: [],
      dialogueClock: { today: "2026-12-09", timeZone: "Asia/Shanghai" },
    },
    request: { modelName: "claude-sonnet-4-5", system: "", tools: [], messages: msgs },
  });
  assert.equal(day1.messages[0]?.content, "[消息发送日 2026-12-08]\n昨晚说的");
  assert.equal(day2.messages[0]?.content, day1.messages[0]?.content);
  assert.equal(day2.messages[1]?.content, day1.messages[1]?.content);
  assert.doesNotMatch(day1.turnContext ?? "", /本轮当地日期/);
  assert.match(day2.turnContext ?? "", /本轮当地日期 2026-12-09/);

  const builder = createPromptBuilder({
    maxToolRounds: 5,
    now: () => new Date("2026-12-08T15:59:59.000Z"),
    timeZone: "Asia/Shanghai",
  });
  const storyLedger = createEmptyWindowSceneState("story");
  const storyPrompt = builder.buildSystemPrompt({
    roleContext: {
      builtinKey: null,
      isBuiltin: false,
      displayName: "诗织",
      bioText: "",
      definitionText: "角色设定",
      definitionPayload: {},
      state: {},
      stateVersion: 1,
    },
    recallBriefs: [],
    recallWarning: null,
    skillBriefs: [],
    warnings: [],
    tools: [],
    pendingMessages: [],
    taskBrief: null,
    continuation: null,
    autonomy: null,
    outfitBrief: null,
    segmentHalt: null,
    dialogueMode: "story",
    sceneLedger: { enabled: true, state: storyLedger },
  });
  assert.doesNotMatch(storyPrompt.turnRequired ?? "", /当前时间：\d{4}/);
  assert.match(storyPrompt.turnRequired ?? "", /剧情推进时钟/);
});

test("B-05 + B-06 + B-09 + B-10 + DL-240 预设控制、宏注释、渠道隔离与卡载荷清洗", () => {
  const scene = createEmptyWindowSceneState("chat");
  scene.present = [
    {
      name: "千叶",
      kind: "role",
      position: "窗边",
      action: "",
      holding: "",
      appearanceDelta: "",
      mood: "",
      subtext: "",
    },
  ];
  const formatted = formatSceneStateForPrompt(scene);
  assert.match(formatted, /千叶（角色）/);
  assert.doesNotMatch(formatted, /AI 角色/);

  assert.equal(CONSISTENCY_GUARDRAIL_RULES.length, 5);
  assert.doesNotMatch(CONSISTENCY_GUARDRAIL_RULES.join("\n"), /AI|客服腔/);
  assert.equal(selectGuardrailRules().length, 5);

  const cfg = createDefaultRoleDialoguePresetConfig();
  cfg.guardrailsEnabled = false;
  cfg.narrationPov = "third_person";
  cfg.interiority = "allow_inline";
  cfg.replyPacing = "concise";
  cfg.stripThinkingTags = false;
  cfg.presetSnapshot = buildManualDialoguePreset({
    name: "双渠道",
    description: "",
    items: [
      { id: "p-scene", title: "现场描写", kind: "prompt", text: "保持舞台动作。{{// hidden comment}}", channelScope: "scene", enabled: true, showInDialogue: false },
      { id: "p-phone", title: "手机短句", kind: "prompt", text: "短信口语简短。", channelScope: "phone", enabled: true, showInDialogue: false },
      { id: "p-all", title: "全渠道口吻", kind: "prompt", text: "{{char}} 称 {{user}} 为前辈。", channelScope: "all", enabled: true, showInDialogue: false },
    ],
  });
  cfg.presetId = cfg.presetSnapshot.id;
  const resolved = resolveEffectiveRolePreset(cfg);
  const builder = createPromptBuilder({
    maxToolRounds: 5,
    now: () => new Date("2026-12-08T12:00:00.000Z"),
    timeZone: "Asia/Shanghai",
  });

  const scenePrompt = builder.buildSystemPrompt({
    roleContext: {
      builtinKey: null, isBuiltin: false, displayName: "千叶", bioText: "",
      definitionText: "角色设定", definitionPayload: {}, state: {}, stateVersion: 1,
    },
    recallBriefs: [], recallWarning: null, skillBriefs: [], warnings: [], tools: [],
    pendingMessages: [], taskBrief: null, continuation: null, autonomy: null, outfitBrief: null, segmentHalt: null,
    dialoguePreset: resolved,
    replyChannel: "scene",
    sceneLedger: { enabled: false, state: scene },
  });
  assert.equal(scenePrompt.stripThinkingTags, false);
  assert.match(scenePrompt.sessionStable ?? "", /第三人称旁白视角/);
  assert.match(scenePrompt.sessionStable ?? "", /允许适量自然的内心感受/);
  assert.match(scenePrompt.sessionStable ?? "", /保持舞台动作/);
  assert.doesNotMatch(scenePrompt.sessionStable ?? "", /hidden comment|短信口语简短|一致性约束/);

  const phonePrompt = builder.buildSystemPrompt({
    roleContext: {
      builtinKey: null, isBuiltin: false, displayName: "千叶", bioText: "",
      definitionText: "角色设定", definitionPayload: {}, state: {}, stateVersion: 1,
    },
    recallBriefs: [], recallWarning: null, skillBriefs: [], warnings: [], tools: [],
    pendingMessages: [], taskBrief: null, continuation: null, autonomy: null, outfitBrief: null, segmentHalt: null,
    dialoguePreset: resolved,
    replyChannel: "phone",
  });
  assert.match(phonePrompt.sessionStable ?? "", /短信口语简短/);
  assert.match(phonePrompt.sessionStable ?? "", /千叶 称 你 为前辈/);
  assert.doesNotMatch(phonePrompt.sessionStable ?? "", /保持舞台动作/);

  assert.equal(stripPromptComments("前{{// comment}}后"), "前后");
  assert.equal(
    renderPromptMacros("{{char}}对{{user}}说 {{date}} {{time}} {{weekday}}", {
      roleName: "千叶",
      localDate: "2026-12-08",
      localTime: "20:00",
      weekday: "周二",
    }),
    "千叶对你说 2026-12-08 20:00 周二",
  );

  const rawCard = {
    description: "核心",
    greetings: ["早"],
    alternate_greetings: ["午"],
    system_prompt: "覆盖",
    creator_notes: "作者备注",
    character_book: { entries: [] },
    stageCardSet: { stages: [] },
    extensions: { chub: { id: 1 } },
    data: { description: "核心", personality: "冷静", extensions: { x: 2 } },
  };
  const dialoguePayload = roleCardPayloadForDialogue(rawCard, []) as Record<string, unknown>;
  assert.equal("stageCardSet" in dialoguePayload, false);
  assert.equal("character_book" in dialoguePayload, false);
  assert.equal("greetings" in dialoguePayload, false);
  assert.equal("system_prompt" in dialoguePayload, false);
  const split = splitRoleCardForDialogue("核心正文", rawCard, [], false);
  assert.ok(split.corePayloadJson);
  assert.equal(split.corePayloadJson.includes("extensions"), false);
  assert.equal(split.corePayloadJson.includes("冷静"), true);
});

test("B-11 流式思考标签剥离与 continuation 清洗优先于场景与演出标签", () => {
  const parser = new InlineThinkTagParser();
  const out =
    parser.push("<think>先想一下 [[nd:scene]]{\"location\":\"假地点\"}").text +
    parser.push("[[/nd:scene]]</think>\n真正回答。").text +
    parser.flush().text;
  assert.equal(out, "真正回答。");

  const truncated = parseInlineThinkTags("前半段。<thinking>未闭合草稿");
  assert.equal(truncated.text, "前半段。");
  assert.equal(truncated.truncatedCount, 1);

  const cleaned = stripInlineVisibleTagsFromContinuation(
    {
      protocol: "anthropic-messages",
      modelName: "claude",
      baseUrl: "https://api.anthropic.com/v1",
      items: [
        { type: "thinking", thinking: "native thought" },
        { type: "text", text: "<thought>内部草稿 [[nd:scene]]{\"x\":1}[[/nd:scene]]</thought>\n可见回答[[nd:sprite=s1]]。" },
      ],
    },
    { stripThinkingTags: true, performance: { spriteWhitelist: new Set(["s1"]) }, scene: {} },
  );
  assert.equal(cleaned?.items.length, 2);
  assert.equal((cleaned?.items[1] as { text?: string }).text, "可见回答。");
});

test("工具合并与冷门控：无 MCP 普通角色不挂载 web_reading，兼容新旧历史回执", async () => {
  const fixture = createFixture([]);
  try {
    const catalog = await loadAgentTools({
      roleId: fixture.roleId,
      appStore: fixture.app.appStore,
      roleAccess: fixture.app.roleAccess,
      memory: fixture.app.services.memory,
      appRoot: fixture.root,
      workspaceDir: fixture.root,
    });
    try {
      const names = catalog.tools.map((t) => t.name);
      assert.equal(names.includes("web_reading"), false);
      assert.equal(names.includes("memory_query"), true);
      assert.equal(names.includes("memory_write"), true);
      assert.equal(names.includes("task_control"), true);
      assert.equal(names.includes("memory_search"), false);
      assert.equal(names.includes("diary_write"), false);
    } finally {
      await catalog.close();
    }

    assert.deepEqual(
      savedMemoryReads("memory_query", { action: "search", retrievalId: "r1", items: [{ type: "event", id: "e1" }] }),
      [{ type: "event", id: "e1", retrievalId: "r1" }],
    );
    assert.deepEqual(
      savedMemoryReads("memory_search", { retrievalId: "r2", items: [{ type: "diary", id: "d1" }] }),
      [{ type: "diary", id: "d1", retrievalId: "r2" }],
    );

    withStorage(fixture, ({ business }) => {
      const conversation = new ConversationStore(business.db, fixture.roleId);
      business.db
        .prepare(
          `INSERT INTO diaries (diary_id, role_id, relative_path, content, content_hash, occurred_at, experience_date, created_at, updated_at)
           VALUES ('d-new', ?, 'diary/2026-12-08.md', '正文', 'hash-d-new', '2026-12-08T10:00:00.000Z', '2026-12-08', '2026-12-08T10:00:00.000Z', '2026-12-08T10:00:00.000Z')`,
        )
        .run(fixture.roleId);
      const exec = business.createExecution({
        roleId: fixture.roleId,
        windowId: fixture.windowId,
        triggerType: "user_message",
      });
      conversation.saveInternalToolReceipt({
        executionId: exec.executionId,
        windowId: fixture.windowId,
        taskId: null,
        stepKey: "step-new",
        toolName: "memory_write",
        purpose: "user_chat",
        counted: false,
        outcome: {
          status: "success",
          adaptedResult: { action: "diary", diaryId: "d-new", mode: "create" },
        },
        now: "2026-12-08T10:00:01.000Z",
      });
      business.db
        .prepare("UPDATE executions SET status = 'completed' WHERE execution_id = ?")
        .run(exec.executionId);
      const actions = listFeedDialogueActions(business.db, fixture.roleId);
      assert.equal(actions[0]?.actions[0]?.kind, "diary");
    });
  } finally {
    await fixture.close();
  }
});

test("§8.2 #1 B-01 历史工具证据在 Anthropic 与 Gemini 下均落在 turnInsertAt/BP4 之后且前缀字节级稳定", () => {
  const mkToolEvidenceReq = (
    protocol: "anthropic-messages" | "google-gemini",
    baseUrl: string,
    modelName: string,
    evJson: string,
  ) => {
    const selected = selectAgentContext({
      protocol,
      baseUrl,
      resuming: false,
      evidenceQuery: "档案",
      prompt: {
        required: "核心身份设定。",
        stablePrefix: "核心身份设定。",
        sessionStable: "会话渠道规则。",
        turnRequired: "当前状态：{}",
        optional: [],
      },
      request: {
        modelName,
        system: "",
        tools: [{ name: "history_lookup", description: "回查", inputSchema: { type: "object" } }],
        messages: [
          { role: "user", content: "早安", source: { messageId: "m1", sentAt: "2026-12-08T01:00:00.000Z" } },
          { role: "assistant", content: "早安。", source: { messageId: "m2", sentAt: "2026-12-08T01:01:00.000Z" } },
          {
            role: "tool",
            toolCallId: "tc-hist-1",
            toolName: "memory_query",
            content: evJson,
            source: {
              historical: true,
              toolCallId: "tc-hist-1",
              ephemeralEvidence: true,
            },
          },
          { role: "user", content: "继续聊吧", source: { messageId: "m3", currentUserRequest: true } },
        ],
      },
    });
    return serializeModelRequest(protocol, baseUrl, selected);
  };

  const antA = mkToolEvidenceReq("anthropic-messages", "https://api.anthropic.com/v1", "claude-sonnet-4-5", '{"id":"A"}');
  const antB = mkToolEvidenceReq("anthropic-messages", "https://api.anthropic.com/v1", "claude-sonnet-4-5", '{"id":"B-diff"}');
  const antParsed = JSON.parse(antA) as {
    messages: Array<{ role: string; content: Array<{ type: string; text?: string; cache_control?: unknown }> }>;
  };
  // 消息 0=user(早安), 消息 1=assistant(早安。带 BP4 cache_control), 消息 2=user([系统本轮上下文] + 已保存的工具事实 + 继续聊吧)
  assert.equal(antParsed.messages[1]?.role, "assistant");
  assert.ok(antParsed.messages[1]?.content.some((c) => c.cache_control !== undefined));
  const postTurnTexts = antParsed.messages.slice(2).flatMap((m) => m.content.map((c) => c.text ?? ""));
  assert.ok(postTurnTexts[0]?.includes("[系统本轮上下文（非用户发言）]"));
  assert.ok(postTurnTexts.some((t) => t.includes("已保存的工具事实 [tc-hist-1]（memory_query）")));
  assert.equal(
    antParsed.messages.slice(2).some((m) => m.content.some((c) => c.cache_control !== undefined)),
    false,
  );
  const antCutA = antA.indexOf("[系统本轮上下文（非用户发言）]");
  const antCutB = antB.indexOf("[系统本轮上下文（非用户发言）]");
  assert.ok(antCutA > 0);
  assert.equal(antA.slice(0, antCutA), antB.slice(0, antCutB));

  const gemA = mkToolEvidenceReq("google-gemini", "https://generativelanguage.googleapis.com/v1beta", "gemini-2.5-pro", '{"id":"A"}');
  const gemB = mkToolEvidenceReq("google-gemini", "https://generativelanguage.googleapis.com/v1beta", "gemini-2.5-pro", '{"id":"B-diff"}');
  const gemParsed = JSON.parse(gemA) as {
    contents: Array<{ role: string; parts: Array<{ text?: string }> }>;
  };
  const gemTurnIdx = gemParsed.contents.findIndex((c) => c.parts.some((p) => (p.text ?? "").includes("[系统本轮上下文（非用户发言）]")));
  const gemToolEvIdx = gemParsed.contents.findIndex((c) =>
    c.parts.some((p) => (p.text ?? "").includes("已保存的工具事实 [tc-hist-1]（memory_query）")),
  );
  assert.ok(gemTurnIdx >= 2 && gemToolEvIdx >= gemTurnIdx);
  if (gemToolEvIdx === gemTurnIdx) {
    const parts = gemParsed.contents[gemTurnIdx]!.parts;
    const tPart = parts.findIndex((p) => (p.text ?? "").includes("[系统本轮上下文（非用户发言）]"));
    const evPart = parts.findIndex((p) => (p.text ?? "").includes("已保存的工具事实 [tc-hist-1]（memory_query）"));
    assert.ok(tPart >= 0 && evPart > tPart);
  }
  const gemCutA = gemA.indexOf("[系统本轮上下文（非用户发言）]");
  const gemCutB = gemB.indexOf("[系统本轮上下文（非用户发言）]");
  assert.ok(gemCutA > 0);
  assert.equal(gemA.slice(0, gemCutA), gemB.slice(0, gemCutB));
  assert.equal(typeof buildGoogleHeaders, "function");
});

test("§8.2 #3 + P1R-02/06/09/11 BP3 刷新、storyContinue 隔离、尾锚位置与 interiority/macro 行为", () => {
  const builder = createPromptBuilder({
    maxToolRounds: 8,
    now: () => new Date("2026-12-08T02:00:00.000Z"),
    timeZone: "Asia/Shanghai",
  });
  const baseRole = {
    builtinKey: null,
    isBuiltin: false,
    displayName: "千叶",
    bioText: "",
    definitionText: "性格设定：安静冷静。",
    definitionPayload: {},
    state: {},
    stateVersion: 1,
  };
  const manual = buildManualDialoguePreset({
    name: "测试手配预设",
    description: "测试",
    items: [
      {
        id: "p1",
        kind: "prompt",
        title: "动态时段占位",
        text: "日期={{date}} 星期={{weekday}} 时间={{time}}",
        enabled: true,
        channelScope: "scene",
      },
    ],
    defaultDialogueMode: "story",
  });
  const defaultConfig = createDefaultRoleDialoguePresetConfig("", {
    dialogueMode: "story",
    narrationPov: "third_person",
    interiority: "allow_inline",
  });
  const allowInlinePreset = resolveEffectiveRolePreset({
    ...defaultConfig,
    presetId: manual.id,
    presetName: manual.name,
    sourceKind: "manual",
    presetSnapshot: manual,
  });
  const baseInput = {
    roleContext: baseRole,
    recallBriefs: [
      { type: "event" as const, id: "ev-1", title: "雨夜约会", snippet: "伞下聊天", experienceDate: "2026-12-07" },
    ],
    recallWarning: null,
    skillBriefs: [],
    warnings: [],
    tools: [
      {
        name: "state_update",
        source: "state" as const,
        description: "upd",
        inputSchema: { type: "object" },
        execute: async () => ({ status: "success" as const }),
      },
    ],
    pendingMessages: [
      {
        messageId: "u1",
        windowId: "w-1",
        sequence: 1,
        content: "继续说",
        createdAt: "2026-12-08T02:00:00.000Z",
      },
    ],
    taskBrief: null,
    continuation: null,
    autonomy: null,
    outfitBrief: null,
    segmentHalt: null,
    windowContextState: {
      roleId: "r-p1r",
      windowId: "w-1",
      summaryVersion: 1,
      summaryText: "最初摘要。",
      coveredUntilSequence: 20,
      historyLeftSequence: 21,
      cycleStartSequence: 21,
      updatedAt: "2026-12-08T01:00:00.000Z",
    },
    dialogueMode: "story" as const,
    storyContinue: false,
    dialoguePreset: allowInlinePreset,
    inlinePerformance: {
      sprites: [{ assetId: "a1", displayName: "微笑" }],
      voiceEmotion: true,
      ttsEngine: "cosyvoice3" as const,
    },
    nowIso: "2026-12-08T02:00:00.000Z",
    sceneLedger: { enabled: true, state: createEmptyWindowSceneState("story") },
  };

  const pNormal = builder.buildSystemPrompt(baseInput);
  const pSummaryUpdated = builder.buildSystemPrompt({
    ...baseInput,
    windowContextState: { ...baseInput.windowContextState, summaryText: "已更新的滚动摘要。" },
  });
  const pStoryContinue = builder.buildSystemPrompt({
    ...baseInput,
    storyContinue: true,
  });

  // BP3 刷新与 storyContinue 切换：BP1(stablePrefix) 与 BP2(sessionStable) 均 100% 字节级不变。
  assert.equal(pSummaryUpdated.stablePrefix, pNormal.stablePrefix);
  assert.equal(pSummaryUpdated.sessionStable, pNormal.sessionStable);
  assert.match(pSummaryUpdated.cycleStable ?? "", /已更新的滚动摘要。/);

  assert.equal(pStoryContinue.stablePrefix, pNormal.stablePrefix);
  assert.equal(pStoryContinue.sessionStable, pNormal.sessionStable);
  assert.match(pStoryContinue.sessionStable ?? "", new RegExp(STORY_MODE_PROMPT_TEXT.slice(0, 12)));
  assert.doesNotMatch(pStoryContinue.sessionStable ?? "", /自动推进：本轮没有新的用户发言/);
  assert.match(pStoryContinue.turnRequired ?? "", new RegExp(STORY_AUTO_CONTINUE_PROMPT_TEXT.slice(0, 12)));

  // P1R-06 allow_inline 不与 subtext 强约束冲突，P1R-11 静态 BP2 不展开 {{time}}。
  assert.match(pNormal.sessionStable ?? "", /潜台词可记入场景账本/);
  assert.doesNotMatch(pNormal.sessionStable ?? "", /真实想法只记入场景账本/);
  assert.doesNotMatch(pNormal.sessionStable ?? "", /时间=|动态时段占位/);
  assert.match(pNormal.turnRequired ?? "", /日期=2026-12-08 星期=周二 时间=10:00/);
  const later = builder.buildSystemPrompt({ ...baseInput, nowIso: "2026-12-08T02:01:00.000Z" });
  assert.equal(later.sessionStable, pNormal.sessionStable);
  assert.match(later.turnRequired ?? "", /日期=2026-12-08 星期=周二 时间=10:01/);

  // P1R-09 尾锚置于 turnContext 真正末尾（晚于世界书与自动召回），并包含 sprite/voice 提醒。
  const selected = selectAgentContext({
    protocol: "openai-chat",
    baseUrl: "https://offline.invalid/v1",
    resuming: false,
    evidenceQuery: "雨夜",
    prompt: {
      ...pNormal,
      worldbook: [
        {
          bookId: "wb1",
          revision: 1,
          entryId: "e1",
          title: "世界书条目",
          content: "一条世界书内容",
          messageIds: ["u1"],
        },
      ],
    },
    request: {
      modelName: "gpt-4o",
      system: "",
      tools: [],
      messages: [{ role: "user", content: "继续说", source: { messageId: "u1", currentUserRequest: true } }],
    },
  });
  const tc = selected.turnContext ?? "";
  const wbIdx = tc.indexOf("一条世界书内容");
  const recallIdx = tc.indexOf("雨夜约会");
  const footerIdx = tc.indexOf("【本轮提醒】");
  assert.ok(wbIdx > 0 && recallIdx > wbIdx && footerIdx > recallIdx);
  assert.match(tc.slice(footerIdx), /\[\[nd:sprite=\.\.\.;voice=\.\.\.\]\]/);
  assert.match(tc.slice(footerIdx), /\[\[nd:scene\]\]/);
});

test("§8.2 #4 unit + P1R-04 流式超限思考块按累计总长截断，P1R-03 严格校验 continuation/图片/非分层预算", () => {
  // P1R-04：每次切分 40 字符（单次 buffer 始终 < 100），累计超过 maxBlockLength=100 后必须截断。
  const parser = new InlineThinkTagParser({ maxBlockLength: 100 });
  const r1 = parser.push("<think>" + "x".repeat(40));
  const r2 = parser.push("y".repeat(40));
  const r3 = parser.push("z".repeat(40));
  const r4 = parser.flush();
  assert.equal(r1.text + r2.text + r3.text + r4.text, "");
  assert.equal(parser.truncatedCount, 1);
  assert.equal(parser.push("安全恢复输出").text + parser.flush().text, "安全恢复输出");

  // 思考块超限未闭合前绝不泄漏草稿，闭合后恢复正文；场记也只有真正闭合才可恢复，两种协议各自独立。
  const mixed = new InlineThinkTagParser({ continuity: true, maxBlockLength: 4, maxContinuityLength: 6 });
  assert.equal(mixed.push("<think>12345").truncatedCount, 1);
  assert.equal(mixed.push("草稿余段").text, "");
  assert.equal(mixed.push("</think>正文<nd-continuity>123456").text, "正文");
  assert.equal(mixed.push("7仍保密</nd-continuity>").fault, undefined);
  assert.equal(mixed.sawOverflow, true);
  assert.equal(mixed.push("闭合后正文").text, "闭合后正文");

  // P1R-03：token 预算包含 assistant continuation 与用户图片 1024 口径、非分层 dateNote/footer，且不超 budgetLimit。
  const bigThinking = "推理内容".repeat(400);
  const selectedTokens = selectAgentContext({
    protocol: "anthropic-messages",
    baseUrl: "https://api.anthropic.com/v1",
    resuming: false,
    evidenceQuery: "问题",
    maxInputTokens: 2600,
    maxOutputTokens: 200,
    prompt: {
      required: "核心设定",
      stablePrefix: "核心设定",
      turnRequired: "状态",
      optional: [
        { recall: { type: "event", id: "e-big" }, text: "超大召回".repeat(400) },
      ],
    },
    request: {
      modelName: "claude-sonnet-4-5",
      system: "",
      tools: [],
      messages: [
        {
          role: "user",
          content: "看图",
          images: [{ mediaType: "image/png", dataBase64: "ZmFrZQ==" }],
          source: { messageId: "m1", sentAt: "2026-12-08T01:00:00.000Z" },
        },
        {
          role: "assistant",
          content: "收到",
          continuation: {
            protocol: "anthropic-messages",
            modelName: "claude-sonnet-4-5",
            baseUrl: "https://api.anthropic.com/v1",
            items: [{ type: "thinking", thinking: bigThinking }],
          },
          source: { messageId: "m2", sentAt: "2026-12-08T01:01:00.000Z" },
        },
        { role: "user", content: "当前提问", source: { messageId: "m3", currentUserRequest: true } },
      ],
    },
  });
  assert.ok(selectedTokens.budgetUsed <= selectedTokens.budgetLimit);

  // 非分层模式即使 legacySystemExtra 为空也计入 dateNote/requiredFooter 且不超预算。
  const nonLayered = selectAgentContext({
    protocol: "openai-chat",
    baseUrl: "https://offline.invalid/v1",
    resuming: false,
    evidenceQuery: "",
    maxInputTokens: 600,
    maxOutputTokens: 100,
    prompt: {
      required: "基础系统提示",
      optional: [],
      worldbook: [],
      requiredFooter: "尾部必选脚注",
      dialogueClock: { today: "2026-12-08", timeZone: "Asia/Shanghai" },
    },
    request: {
      modelName: "gpt-4o",
      system: "",
      tools: [],
      messages: [
        { role: "user", content: "昨天的话", source: { messageId: "m-old", sentAt: "2026-12-07T02:00:00.000Z" } },
        { role: "user", content: "今天", source: { messageId: "m-now", currentUserRequest: true } },
      ],
    },
  });
  assert.match(nonLayered.system, /本轮当地日期 2026-12-08/);
  assert.match(nonLayered.system, /尾部必选脚注/);
  assert.ok(nonLayered.budgetUsed <= nonLayered.budgetLimit);
});

test("已选历史同日跨时段时按当地钟点分组，剧情模式、当前输入、渠道和原文不受影响", () => {
  const rows = [
    { role: "user" as const, content: "先到河边", source: { messageId: "a", messageChannel: "scene" as const, sentAt: "2026-12-11T17:30:00Z" } },
    { role: "assistant" as const, content: "好", source: { messageId: "b", messageChannel: "scene" as const, sentAt: "2026-12-11T17:35:00Z" } },
    { role: "user" as const, content: "再去河边", source: { messageId: "c", messageChannel: "phone" as const, sentAt: "2026-12-12T11:08:00Z" } },
    { role: "assistant" as const, content: "收到", source: { messageId: "d", messageChannel: "phone" as const, sentAt: "2026-12-12T11:09:00Z" } },
    { role: "user" as const, content: "第二次是什么时候？", source: { messageId: "e", sentAt: "2026-12-12T14:00:00Z", currentUserRequest: true } },
  ];
  const original = structuredClone(rows);
  const build = (story = false, first = 0) => selectAgentContext({
    protocol: "anthropic-messages", baseUrl: "https://api.anthropic.com/v1", resuming: false, evidenceQuery: "",
    prompt: {
      required: "人物", stablePrefix: "人物", optional: [],
      ...(story ? {} : { dialogueClock: { today: "2026-12-12", timeZone: "Asia/Shanghai" } }),
    },
    request: { modelName: "claude-sonnet-4-5", system: "", tools: [], messages: rows.slice(first) },
  });
  const sent = build().messages;
  assert.deepEqual(sent.map(m => m.content), [
    "[消息发送日 2026-12-12]\n[发送时刻 01:30]\n先到河边", "好", "[发送时刻 19:08]\n再去河边", "收到", "第二次是什么时候？",
  ]);
  assert.equal(sent[2]?.source?.messageChannel, "phone");
  assert.equal(build(false, 2).messages[0]?.content, "[消息发送日 2026-12-12]\n再去河边");
  assert.deepEqual(build(true).messages.map(m => m.content), rows.map(m => m.content));
  assert.deepEqual(rows, original);
});

test("可缩减说明腾出空间后，带有时刻投影的完整历史能替代摘要", () => {
  const body = "年轮。".repeat(242) + "末段";
  const full = "可减。".repeat(130);
  const build = (sessionStable: string, limit: number) => selectAgentContext({
    protocol: "anthropic-messages", baseUrl: "https://api.anthropic.com/v1", resuming: false, evidenceQuery: "",
    maxInputChars: limit + 64, maxOutputChars: 64,
    prompt: { required: "人物", stablePrefix: "人物", optional: [], sessionStable,
      sessionReductions: [{ full, compact: "短句", pressure: "L1" }],
      dialogueClock: { today: "2026-12-20", timeZone: "Asia/Shanghai" } },
    request: { modelName: "claude-sonnet-4-5", system: "", tools: [], messages: [
      { role: "user", content: "指定接续", source: { messageId: "a", sentAt: "2026-12-20T00:05Z", replyTarget: true } },
      { role: "assistant", content: body, source: { messageId: "b", sentAt: "2026-12-20T04:43Z" } },
      { role: "user", content: "最近一次。", source: { messageId: "c", sentAt: "2026-12-20T11:11Z" } },
      { role: "user", content: "本轮", source: { messageId: "d", currentUserRequest: true } },
    ] },
  });
  const complete = build("短句", 50000);
  const reduced = build(full, complete.budgetUsed + 8);
  assert.deepEqual(reduced.messages, complete.messages);
  assert.equal(reduced.messages[1]?.content, "[发送时刻 12:43]\n" + body);
  assert.equal(reduced.system, complete.system);
});

test("§8.2 #5 + P1R-05/07 直聊保留原 11 项工具体积上限，另含 3 项受控日程工具，消除 state_update 换装引导冲突", async () => {
  const fixture = createFixture([]);
  try {
    const noSkillCatalog = await loadAgentTools({
      roleId: fixture.roleId,
      appStore: fixture.app.appStore,
      roleAccess: fixture.app.roleAccess,
      memory: fixture.app.services.memory,
      attachments: fixture.app.services.attachments,
      autonomy: fixture.app.services.autonomy,
      appRoot: fixture.root,
      workspaceDir: fixture.root,
    });
    try {
      assert.equal(noSkillCatalog.tools.length, 14);
      const wire = noSkillCatalog.tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }));
      const management=wire.filter(t=>t.name.startsWith("autonomy_schedule_"));
      assert.deepEqual(management.map(t=>t.name).sort(),["autonomy_schedule_cancel","autonomy_schedule_list","autonomy_schedule_update"]);
      assert.ok(JSON.stringify(management).length<1100);
      const totalChars = JSON.stringify(wire.filter(t=>!management.includes(t))).length;
      assert.ok(totalChars <= 4631, `expected serialized tools <= 4631 chars, got ${totalChars}`);
      const stateTool = noSkillCatalog.tools.find((t) => t.name === "state_update");
      assert.ok(stateTool);
      assert.doesNotMatch(stateTool.description, /outfitId|穿搭/);
    } finally {
      await noSkillCatalog.close();
    }

    // 绑定 1 个本地 Skill 后工具总数升至 16（含 skill_read 与 skill_run）。
    const skillDir = path.join(fixture.root, "test-skills");
    fs.mkdirSync(path.join(skillDir, "demo-skill"), { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "demo-skill", "SKILL.md"),
      "---\nname: demo-skill\ndescription: 示例技能说明\n---\n正文内容。\n",
      "utf8",
    );
    const skillRes = fixture.app.services.resources.create({
      name: "示例技能库",
      kind: "skill",
      config: { sourcePath: skillDir },
    });
    fixture.app.services.resources.replaceBindings(fixture.roleId, [
      { capability: "skill", resourceId: skillRes.resourceId, enabled: true },
    ]);
    const withSkillCatalog = await loadAgentTools({
      roleId: fixture.roleId,
      appStore: fixture.app.appStore,
      roleAccess: fixture.app.roleAccess,
      memory: fixture.app.services.memory,
      attachments: fixture.app.services.attachments,
      autonomy: fixture.app.services.autonomy,
      appRoot: fixture.root,
      workspaceDir: fixture.root,
    });
    try {
      assert.equal(withSkillCatalog.tools.length, 16);
      assert.ok(withSkillCatalog.tools.some((t) => t.name === "skill_read"));
      assert.ok(withSkillCatalog.tools.some((t) => t.name === "skill_run"));
    } finally {
      await withSkillCatalog.close();
    }

    const prompt = createPromptBuilder({
      maxToolRounds: 8,
      now: () => new Date("2026-12-08T00:00:00.000Z"),
    }).buildSystemPrompt({
      roleContext: {
        builtinKey: null,
        isBuiltin: false,
        displayName: "千叶",
        bioText: "",
        definitionText: "角色设定",
        definitionPayload: {},
        state: {},
        stateVersion: 1,
      },
      recallBriefs: [],
      recallWarning: null,
      skillBriefs: [],
      warnings: [],
      tools: [
        {
          name: "state_update",
          source: "state",
          description: "upd",
          inputSchema: { type: "object" },
          execute: async () => ({ status: "success" }),
        },
      ],
      pendingMessages: [
        {
          messageId: randomUUID(),
          windowId: fixture.windowId,
          sequence: 1,
          content: "hi",
          createdAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      taskBrief: null,
      continuation: null,
      autonomy: null,
      outfitBrief: null,
      segmentHalt: null,
    });
    assert.doesNotMatch(prompt.stablePrefix ?? "", /state_update.*outfitId|今日换装 outfitId/);
  } finally {
    await fixture.close();
  }
});
