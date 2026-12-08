import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { listen } from "../../src/bootstrap/app.js";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import { openBusinessDatabase } from "../../src/storage/core/schema.js";
import {
  captureRoleTransfer,
  readRoleTransferPackage,
  resolveRoleTransferBindings,
  stageRoleTransfer,
} from "../../src/application/transfer/role-transfer-package.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import type { ModelEvent } from "../../src/domain/model.js";
import {
  createFixture,
  createFixtureWithModel,
  ScriptedChatModel,
  withStorage,
  type Fixture,
} from "../fixtures/conversation-fixture.js";

async function start(fixture: Fixture): Promise<string> {
  const port = await listen(fixture.app.server, 0, "127.0.0.1");
  return `http://127.0.0.1:${port}`;
}

async function api(base: string, method: string, route: string, body?: unknown) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const raw = await response.text();
  return {
    status: response.status,
    body: raw.length === 0 ? {} : (JSON.parse(raw) as Record<string, unknown>),
  };
}

function reply(text: string): ModelEvent[] {
  return [
    { type: "text_delta", text },
    { type: "completed", stopReason: "end_turn" },
  ];
}

test("3A 全局预设 CRUD 与角色本地独立副本、热更新同步及模板删除保护", { timeout: 30_000 }, async () => {
  const fixture = createFixture([reply("收到。")]);
  try {
    const base = await start(fixture);
    const created = await api(base, "POST", "/v1/dialogue-presets", {
      name: "冒险状态模板",
      description: "测试手动创建",
      items: [
        { id: "style", title: "文风", kind: "prompt", text: "冷峻写实。", enabled: true },
        {
          id: "lv",
          title: "等级",
          kind: "custom_scene",
          text: "记录等级",
          enabled: true,
          showInDialogue: true,
          customSchema: { key: "level", valueKind: "text" },
        },
      ],
    });
    assert.equal(created.status, 201);
    const templateId = String(created.body.id);

    // 复制系统原生预设 -> 可生成带 UUID 的模板副本。
    const dupSystem = await api(base, "POST", "/v1/dialogue-presets/system/duplicate");
    assert.equal(dupSystem.status, 201);
    assert.notEqual(dupSystem.body.id, "system");

    // 绑定到角色（热生效，即使处于活跃活动态也能保存）。
    const rolePresetRoute = `/v1/roles/${fixture.roleId}/dialogue-preset`;
    const bound = await api(base, "PUT", rolePresetRoute, {
      presetId: templateId,
      dialogueMode: "story",
      storyAutoContinue: true,
    });
    assert.equal(bound.status, 200);
    assert.equal(bound.body.presetId, templateId);
    assert.equal(bound.body.templateUpdateAvailable, false);

    // 全局模板修改后，角色界面检测到有模板更新，但未点击同步前仍保留原快照副本。
    const edited = await api(base, "PATCH", `/v1/dialogue-presets/${templateId}`, {
      name: "冒险状态模板 v2",
      description: "新增说明",
      items: [
        { id: "style", title: "文风", kind: "prompt", text: "更紧凑。", enabled: true },
        {
          id: "lv",
          title: "等级",
          kind: "custom_scene",
          text: "记录等级",
          enabled: true,
          showInDialogue: true,
          customSchema: { key: "level", valueKind: "text" },
        },
      ],
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.templateVersion, 2);

    const beforeSync = await api(base, "GET", rolePresetRoute);
    assert.equal(beforeSync.body.templateUpdateAvailable, true);
    assert.equal(beforeSync.body.presetName, "冒险状态模板");

    // 显式同步模板更新：保留角色故事模式等本地开关。
    const synced = await api(base, "POST", `${rolePresetRoute}/sync`, {
      expectedVersion: beforeSync.body.version,
    });
    assert.equal(synced.status, 200);
    assert.equal(synced.body.presetName, "冒险状态模板 v2");
    assert.equal(synced.body.templateVersion, 2);
    assert.equal(synced.body.dialogueMode, "story");
    assert.equal(synced.body.storyAutoContinue, true);
    assert.equal(synced.body.templateUpdateAvailable, false);

    // 删除全局模板后，系统原生预设不可删（400），且角色已保存副本仍可正常读取。
    assert.equal((await api(base, "DELETE", "/v1/dialogue-presets/system")).status, 400);
    assert.equal((await api(base, "DELETE", `/v1/dialogue-presets/${templateId}`)).status, 200);
    const afterDelete = await api(base, "GET", rolePresetRoute);
    assert.equal(afterDelete.status, 200);
    assert.equal(afterDelete.body.latestTemplateDeleted, true);
    assert.equal((afterDelete.body.presetSnapshot as { name: string }).name, "冒险状态模板 v2");
  } finally {
    await fixture.close();
  }
});

test("B3 混合模式、5A Layer 2、4B 快速同步与零竞态同事务落库及陈旧标示", { timeout: 30_000 }, async () => {
  const rpgPatch1 = JSON.stringify({
    timeAndScene: { location: "冒险者公会" },
    upsertPresent: [{ name: "阿澄", kind: "role", position: "柜台旁", holding: "魔杖" }],
    goals: [{ title: "接取悬赏", status: "active" }],
    custom: {
      level: "Lv.3",
      stats: { HP: "90/100", MP: "45/60" },
      bag: ["治疗药水", "公会徽章"],
      forbiddenField: "应当被白名单拦截",
    },
  });
  const rpgPatch2 = JSON.stringify({
    timeAndScene: { lightingAndEnv: "应当被停用的时间分组丢弃" },
    custom: {
      stats: { HP: "75/100" },
      bag: ["治疗药水", "公会徽章", "哥布林耳环"],
    },
  });

  const model = new ScriptedChatModel([
    reply(`接下委托。<status>疲惫: 低\n名望: +5</status>[[nd:scene]]${rpgPatch1}[[/nd:scene]]`),
    reply(`喝了一口药水。[[nd:scene]]${rpgPatch2}[[/nd:scene]]`),
    reply(`重新生成保持旧预设版本。[[nd:scene]]${JSON.stringify({ custom: { level: "Lv.4" } })}[[/nd:scene]]`),
  ]);
  const fixture = createFixtureWithModel(model);
  try {
    const base = await start(fixture);
    const rpgPreset = await api(base, "POST", "/v1/dialogue-presets", {
      name: "RPG 冒险",
      description: "",
      items: [
        { id: "lore", title: "冒险基调", kind: "prompt", text: "在剑与魔法世界冒险。", enabled: true },
        { id: "lv", title: "角色等级", kind: "custom_scene", text: "输出等级", enabled: true, showInDialogue: true, customSchema: { key: "level", valueKind: "text" } },
        { id: "st", title: "状态数值", kind: "custom_scene", text: "输出属性", enabled: true, showInDialogue: true, customSchema: { key: "stats", valueKind: "kv" } },
        { id: "bag", title: "随身背包", kind: "custom_scene", text: "输出物品", enabled: true, showInDialogue: true, customSchema: { key: "bag", valueKind: "list" } },
        { id: "hidden_tag", title: "状态栏标签", kind: "tag_capture", text: "总结状态", enabled: true, showInDialogue: true, captureTags: { open: "<status>", close: "</status>" } },
      ],
    });
    assert.equal(rpgPreset.status, 201);
    const presetId = String(rpgPreset.body.id);

    const rolePresetRoute = `/v1/roles/${fixture.roleId}/dialogue-preset`;
    const put1 = await api(base, "PUT", rolePresetRoute, {
      presetId,
      dialogueMode: "story",
      guardrailsEnabled: false,
    });
    assert.equal(put1.status, 200);

    // 轮次 1：检查流事件顺序（scene_state_updated 早于 message_completed）、正文零残留、白名单拦截
    await api(base, "POST", `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages`, {
      content: "看看面板",
      submissionId: randomUUID(),
    });
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const msgs1 = await api(base, "GET", `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages`);
    const reply1 = (msgs1.body.items as Array<{ messageId: string; sender: string; content: string }>).find((m) => m.sender === "assistant");
    assert.equal(reply1?.content, "接下委托。");

    // 确认关闭内置 4 条守则时 Layer 4 不注入守则文案，而 Layer 2 含静态提示词。
    assert.match(model.requests[0]?.system ?? "", /冒险基调/);
    assert.doesNotMatch(model.requests[0]?.turnContext ?? "", /4 条内置一致性守则/);

    withStorage(fixture, ({ business }) => {
      const types = (
        business.db
          .prepare("SELECT event_type FROM execution_stream_events WHERE window_id = ? ORDER BY stream_event_id ASC")
          .all(fixture.windowId) as Array<{ event_type: string }>
      ).map((r) => r.event_type);
      const updatedIdx = types.indexOf("scene_state_updated");
      const completedIdx = types.indexOf("message_completed");
      assert.ok(updatedIdx >= 0 && completedIdx > updatedIdx, "scene_state_updated 必须早于 message_completed");
    });

    const scene1 = await api(base, "GET", `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/scene-state`);
    assert.equal(scene1.body.version, 1);
    assert.deepEqual((scene1.body.state as { custom: Record<string, unknown> }).custom.level, { kind: "text", value: "Lv.3" });
    assert.equal((scene1.body.state as { custom: Record<string, unknown> }).custom.forbiddenField, undefined);
    assert.equal((scene1.body.state as { capturedBlocks: Record<string, string> }).capturedBlocks.hidden_tag, "疲惫: 低\n名望: +5");
    assert.ok((scene1.body.updatedKeys as string[]).includes("custom:level"));
    assert.ok((scene1.body.updatedKeys as string[]).includes("capture:hidden_tag"));

    // 停用 time_and_scene 并禁用目标后执行轮次 2，随后重新启用 goals -> 应标记「上次记录」staleKeys！
    const currentGroups = (await api(base, "GET", rolePresetRoute)).body.builtinGroups as Record<string, { enabled: boolean; showInDialogue: boolean }>;
    await api(base, "PUT", rolePresetRoute, {
      builtinGroups: {
        ...currentGroups,
        time_and_scene: { enabled: false, showInDialogue: true },
        goals: { enabled: false, showInDialogue: true },
      },
    });
    await api(base, "POST", `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages`, {
      content: "喝药水",
      submissionId: randomUUID(),
    });
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    // 重新启用 goals 后查询场景：goals 保留历史且处于 staleKeys（「上次记录」），timeAndScene 未被轮次 2 改写。
    await api(base, "PUT", rolePresetRoute, {
      builtinGroups: {
        ...currentGroups,
        time_and_scene: { enabled: false, showInDialogue: true },
        goals: { enabled: true, showInDialogue: true },
      },
    });
    const scene2 = await api(base, "GET", `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/scene-state`);
    assert.equal((scene2.body.state as { timeAndScene: { lightingAndEnv: string; location: string } }).timeAndScene.lightingAndEnv, "");
    assert.deepEqual(
      (scene2.body.state as { custom: { stats: { kind: string; entries: Record<string, string> } } }).custom.stats.entries,
      { HP: "75/100", MP: "45/60" },
    );
    assert.ok((scene2.body.staleKeys as string[]).includes("builtin:goals"));
    assert.equal((scene2.body.visibleBuiltinGroups as string[]).includes("time_and_scene"), false);

    // 将预设切换回系统原生后触发末轮重新生成：重新生成沿用轮次 2 冻结的版本（仍包含 lv 自定义字段与抓标签）。
    await api(base, "PUT", rolePresetRoute, { presetId: "system" });
    const msgs2 = await api(base, "GET", `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages`);
    const lastReply = (msgs2.body.items as Array<{ messageId: string; sender: string }>).filter((m) => m.sender === "assistant").at(-1)!;
    const regen = await api(base, "POST", `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages/${lastReply.messageId}/regenerate`, {});
    assert.equal(regen.status, 200);
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const scene3 = await api(base, "GET", `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/scene-state`);
    assert.deepEqual((scene3.body.state as { custom: { level?: { value: string } } }).custom.level?.value, "Lv.4");
  } finally {
    await fixture.close();
  }
});

test("V38/V39 升级迁移回填（含多窗分叉标志）与角色预设迁移包导出导入", { timeout: 30_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-v40-mig-"));
  try {
    const dbPath = path.join(dir, "business.sqlite");
    const db = new Database(dbPath);
    db.pragma("journal_mode = WAL");
    // 构造一个已初始化后处于 V39 且含 main/custom 不同预设的旧库并升级到 V40。
    db.close();
    const { db: freshDb } = openBusinessDatabase(dbPath);
    const roleId = randomUUID();
    const mainWin = randomUUID();
    const customWin = randomUUID();
    const now = "2026-12-01T00:00:00.000Z";
    freshDb.prepare("INSERT INTO roles (role_id, display_name, definition_text, definition_payload_json, definition_revision, state_json, state_version, created_at, updated_at) VALUES (?, ?, ?, '{}', 1, '{}', 1, ?, ?)")
      .run(roleId, "旧角色", "设定", now, now);
    freshDb.prepare("INSERT INTO windows (window_id, role_id, kind, source, dialogue_mode, story_auto_continue, scene_ledger_enabled, dialogue_preset_json, created_at, updated_at) VALUES (?, ?, 'main', 'nowadays', 'story', 1, 1, NULL, ?, ?)")
      .run(mainWin, roleId, now, now);
    freshDb.prepare("INSERT INTO windows (window_id, role_id, kind, source, dialogue_mode, story_auto_continue, scene_ledger_enabled, dialogue_preset_json, created_at, updated_at) VALUES (?, ?, 'custom', 'nowadays', 'chat', 0, 0, NULL, ?, ?)")
      .run(customWin, roleId, now, now);
    freshDb.prepare("DELETE FROM role_dialogue_presets").run();
    freshDb.prepare("DELETE FROM role_dialogue_preset_versions").run();
    freshDb.pragma("user_version = 39");
    freshDb.close();

    const upgraded = openBusinessDatabase(dbPath);
    const presetRow = upgraded.db
      .prepare("SELECT version, config_json FROM role_dialogue_presets WHERE role_id = ?")
      .get(roleId) as { version: number; config_json: string } | undefined;
    assert.ok(presetRow);
    const parsed = JSON.parse(presetRow.config_json) as { dialogueMode: string; storyAutoContinue: boolean; migratedFromMixedWindows: boolean };
    assert.equal(parsed.dialogueMode, "story");
    assert.equal(parsed.storyAutoContinue, true);
    assert.equal(parsed.migratedFromMixedWindows, true);
    upgraded.db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 角色迁移包：携带预设快照且不依赖目标端存在全局模板。
  const sourceCfg = parseBackendConfig(["--app-root", fs.mkdtempSync(path.join(os.tmpdir(), "nd-src-")), "--port", "0"]);
  const targetCfg = parseBackendConfig(["--app-root", fs.mkdtempSync(path.join(os.tmpdir(), "nd-dst-")), "--port", "0"]);
  const fixture = createFixture([reply("测试。")]);
  try {
    const base = await start(fixture);
    const tpl = await api(base, "POST", "/v1/dialogue-presets", {
      name: "迁移测试预设",
      description: "",
      items: [{ id: "m1", title: "条目", kind: "prompt", text: "跟随角色迁移。", enabled: true }],
    });
    await api(base, "PUT", `/v1/roles/${fixture.roleId}/dialogue-preset`, {
      presetId: String(tpl.body.id),
      dialogueMode: "story",
    });
    const pkg = captureRoleTransfer(fixture.app.config, fixture.roleId);
    assert.ok((pkg.tables.role_dialogue_presets?.length ?? 0) === 1);
    const pkgPath = path.join(sourceCfg.appRoot, "role.json");
    fs.writeFileSync(pkgPath, JSON.stringify(pkg));
    const readPkg = readRoleTransferPackage(pkgPath);
    const targetPaths = rolePaths(targetCfg.dataRoot, fixture.roleId);
    stageRoleTransfer(targetPaths, readPkg, resolveRoleTransferBindings(targetCfg, readPkg, {}));
    const restored = RoleStorage.openExisting(targetPaths);
    try {
      const rows = restored.business.db.prepare("SELECT config_json FROM role_dialogue_presets WHERE role_id = ?").all(fixture.roleId) as Array<{ config_json: string }>;
      assert.equal(rows.length, 1);
      assert.equal((JSON.parse(rows[0]!.config_json) as { presetName: string }).presetName, "迁移测试预设");
    } finally {
      restored.close();
    }
  } finally {
    await fixture.close();
    fs.rmSync(sourceCfg.appRoot, { recursive: true, force: true });
    fs.rmSync(targetCfg.appRoot, { recursive: true, force: true });
  }
});


test("DL-240 推荐模板、采样持久化、角色覆盖与临场尾锚按渠道叠加", async () => {
  const model = new ScriptedChatModel([reply("现场。"), reply("手机。"), reply("再见。"), reply("我还不知道。")]);
  const fixture = createFixtureWithModel(model, { now: () => new Date("2026-12-08T12:05:00Z") });
  try {
    const base = await start(fixture);
    const listed = await api(base, "GET", "/v1/dialogue-presets");
    const templates = listed.body.items as Array<{ id: string; name: string; sourceKind: string; isBuiltin: boolean }>;
    assert.deepEqual(templates.filter((item) => item.isBuiltin).map((item) => item.name), ["日常陪伴", "沉浸故事", "冒险与跑团"]);
    const recommended = templates.find((item) => item.name === "冒险与跑团")!;
    assert.equal(recommended.sourceKind, "recommended");
    assert.equal((await api(base, "DELETE", `/v1/dialogue-presets/${recommended.id}`)).status, 400);
    const copied = await api(base, "POST", `/v1/dialogue-presets/${recommended.id}/duplicate`);
    assert.equal(copied.status, 201);
    assert.equal(copied.body.sourceKind, "manual");
    const templateRoute = `/v1/dialogue-presets/${copied.body.id}`;
    const presetRoute = `/v1/roles/${fixture.roleId}/dialogue-preset`;
    const messagesRoute = `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages`;
    const data = {
      name: "渠道尾锚",
      defaultDialogueMode: "story",
      defaultStoryAutoContinue: true,
      defaultGuardrailsEnabled: false,
      defaultSampling: { temperature: 0.62, reasoningEffort: "low" },
      items: [
        { id: "static", title: "静态", kind: "prompt", channelScope: "all", text: "旧地图是诱饵线索。", enabled: true },
        { id: "all", title: "公用", kind: "recency", channelScope: "all", text: "甲尾锚 {{time}}", enabled: true },
        { id: "scene", title: "现场", kind: "recency", text: "乙现场尾锚", enabled: true },
        { id: "phone", title: "手机", kind: "recency", channelScope: "phone", text: "丙手机尾锚", enabled: true },
        { id: "extra", title: "超限", kind: "recency", text: "长".repeat(400), enabled: false },
      ],
    };
    assert.equal((await api(base, "PATCH", templateRoute, data)).status, 200);
    const applied = await api(base, "PUT", presetRoute, {
      presetId: copied.body.id, applyTemplateDefaults: true, storyAutoContinue: false,
      replyPacing: "concise", guardrailRules: { spatialContinuity: false },
    });
    assert.equal(applied.body.dialogueMode, "story");
    assert.equal(applied.body.storyAutoContinue, false);
    assert.equal(applied.body.guardrailsEnabled, false);
    assert.deepEqual(applied.body.sampling, data.defaultSampling);
    const patched = await api(base, "PUT", presetRoute, { guardrailRules: { antiRepetition: false } });
    assert.equal((patched.body.guardrailRules as { spatialContinuity: boolean }).spatialContinuity, false);
    const exceeded = await api(base, "PUT", presetRoute, {
      toggleItem: { presetId: copied.body.id, itemId: "extra", enabled: true },
    });
    assert.equal(exceeded.status, 400);
    assert.equal((await api(base, "GET", presetRoute)).body.version, patched.body.version);
    const worldbook = await api(base, "PUT", `/v1/roles/${fixture.roleId}/worldbooks`, {
      expectedRevision: 0,
      books: [{ id: "book", name: "雾港", enabled: true, entries: [
        { id: "known", title: "渡船", keywords: ["雾港"], content: "只认青陶牌。", enabled: true, visibility: "known" },
        { id: "secret", title: "作者信息", keywords: ["雾港"], content: "作者密钥。", enabled: true, visibility: "author_only" },
        { id: "decoy", title: "预设线索", keywords: ["旧地图"], content: "预设不得触发这条。", enabled: true, visibility: "known" },
      ] }],
    });
    assert.equal(worldbook.status, 200);
    const send = async (channel: "scene" | "phone", content: string) => {
      assert.equal((await api(base, "POST", messagesRoute, { content, channel, submissionId: randomUUID() })).status, 201);
      await fixture.app.conversation.waitForIdle(fixture.roleId);
    };
    await send("scene", "去雾港。");
    const scene = model.requests[0]!;
    assert.deepEqual(scene.sampling, data.defaultSampling);
    assert.match(scene.system, /旧地图.*诱饵线索/);
    assert.match(scene.system, /一个紧凑短段/);
    assert.doesNotMatch(scene.system, /尾锚|防穿帮|招牌动作|鲜活表达|青陶牌|作者密钥/);
    assert.match(scene.turnContext ?? "", /青陶牌[\s\S]*甲尾锚 20:05\n乙现场尾锚\n【本轮提醒】/u);
    assert.doesNotMatch(scene.turnContext ?? "", /预设不得触发|作者密钥|手机尾锚/);
    await send("phone", "雾港的船呢？");
    const phone = model.requests[1]!;
    assert.deepEqual(phone.sampling, data.defaultSampling);
    assert.match(phone.turnContext ?? "", /青陶牌[\s\S]*甲尾锚 20:05\n丙手机尾锚\n【本轮提醒】/u);
    assert.doesNotMatch(phone.turnContext ?? "", /现场尾锚|作者密钥/);
    assert.equal((await api(base, "PATCH", templateRoute, { ...data, defaultSampling: { temperature: 0.99 } })).status, 200);
    assert.deepEqual((await api(base, "POST", `${presetRoute}/sync`, {})).body.sampling, data.defaultSampling);
    assert.equal((await api(base, "PUT", presetRoute, { sampling: null })).status, 200);
    await send("scene", "明白了。");
    assert.equal(model.requests[2]?.sampling, undefined);
    assert.doesNotMatch(model.requests[2]?.turnContext ?? "", /青陶牌|旧地图|作者密钥/);
    assert.doesNotMatch(model.requests[2]?.turnContext ?? "", /额外世界设定/u);
    assert.equal((await api(base, "PUT", presetRoute, { guardrailsEnabled: true })).status, 200);
    await send("phone", "它原来有什么规则？");
    const unknownPhone = model.requests[3]!;
    assert.match(unknownPhone.turnContext ?? "", /本轮没有可引用的额外世界设定.*亲历/u);
    assert.match(unknownPhone.turnContext ?? "", /丙手机尾锚\n【本轮提醒】仅用纯口语短消息/u);
    assert.doesNotMatch(unknownPhone.turnContext ?? "", /已知世界设定|乙现场尾锚/u);
  } finally {
    await fixture.close();
  }
});
