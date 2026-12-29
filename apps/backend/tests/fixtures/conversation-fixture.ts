import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBackendApp, type BackendApp, type BackendAppOptions } from "../../src/bootstrap/app.js";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import type { ModelEvent, ModelPort, ModelRequest } from "../../src/domain/model.js";
import { localDateFromIso, registerMessageEvidence } from "../../src/storage/memory/evidence.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import type { BindingCapability } from "../../src/storage/role/role-store.js";
import { createLegacyRole } from "./legacy-role-fixture.js";

export class ScriptedChatModel implements ModelPort {
  readonly requests: ModelRequest[] = [];
  private readonly scripts: Array<
    ModelEvent[] | ((request: ModelRequest) => ModelEvent[])
  >;

  constructor(
    scripts: Array<ModelEvent[] | ((request: ModelRequest) => ModelEvent[])>,
  ) {
    this.scripts = [...scripts];
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    const script = this.scripts.shift();
    if (script === undefined) {
      throw new Error("SCRIPT_EXHAUSTED");
    }
    const events = typeof script === "function" ? script(request) : script;
    for (const event of events) {
      yield event;
    }
  }
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export class GatedChatModel implements ModelPort {
  constructor(private readonly prefix = "旧") {}

  readonly requests: ModelRequest[] = [];
  readonly started = deferred<void>();
  readonly release = deferred<void>();
  private calls = 0;

  async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    this.calls += 1;
    if (this.calls === 1) {
      yield { type: "text_delta", text: this.prefix };
      this.started.resolve();
      await this.release.promise;
      yield { type: "text_delta", text: "回复" };
      yield { type: "completed", stopReason: "stop" };
      return;
    }
    yield { type: "text_delta", text: "新回复" };
    yield { type: "completed", stopReason: "stop" };
  }
}

export interface Fixture {
  app: BackendApp;
  root: string;
  roleId: string;
  windowId: string;
  model: ModelPort;
  close(): Promise<void>;
}

// 真实计时器用例保持时长不变，固定在白天启动。时钟边界用例显式传入 now 和业务时区。
export function daytimeTestZone() {
  const offset=new Date().getUTCHours()-12;
  return "Etc/GMT"+(offset>=0?"+":"")+offset;
}

export function createFixtureWithModel(
  model: ModelPort,
  { presetAssetsDir, ...options }: BackendAppOptions & { presetAssetsDir?: string } = {},
): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-p2-05-"));
  const app = createBackendApp(
    parseBackendConfig(["--app-root", root, "--port", "0", ...(presetAssetsDir ? ["--preset-assets-dir", presetAssetsDir] : [])]),
    {
      typingMs: 1000,
      timeZone: "Asia/Shanghai",
      modelPortFactory: () => model,
      disableMemoryRuntime: true,
      disablePresetAssistant: true,
      ...options,
    },
  );
  const role = createLegacyRole(app, {
    displayName: "阿澄",
    definition: { text: "你是阿澄，记得与用户共同经历的事情。" },
    state: { mood: "平静" },
  });
  const resource = app.services.resources.create({
    kind: "model",
    name: "离线对话模型",
    config: {
      protocol: "openai-chat",
      baseUrl: "http://offline.invalid/v1",
    },
  });
  app.services.resources.replaceBindings(role.roleId, [
    {
      capability: "chat_model",
      resourceId: resource.resourceId,
      modelName: "offline-chat",
      enabled: true,
    },
  ]);
  // 旧角色初始化完成后处于 stopped，夹具从正常活动入口恢复。
  app.services.activity.resume(role.roleId);
  return {
    app,
    root,
    roleId: role.roleId,
    windowId: role.defaultWindowId,
    model,
    async close() {
      await app.close();
      fs.rmSync(root, {
        recursive: true,
        force: true,
        maxRetries: 20,
        retryDelay: 50,
      });
    },
  };
}

export function createFixture(
  scripts: ConstructorParameters<typeof ScriptedChatModel>[0],
  options: BackendAppOptions = {},
): Fixture {
  return createFixtureWithModel(new ScriptedChatModel(scripts), options);
}

export function createDaytimeFixture(scripts: Parameters<typeof createFixture>[0], options: BackendAppOptions = {}) {
  return createFixture(scripts, { timeZone: daytimeTestZone(), ...options });
}

export function createDaytimeFixtureWithModel(model: ModelPort, options: BackendAppOptions = {}) {
  return createFixtureWithModel(model, { timeZone: daytimeTestZone(), ...options });
}

/** 显式进入现场，供需要异步画面演出的主动分享用例。 */
export function setFaceToFace({ app, roleId, windowId }: Pick<Fixture, "app" | "roleId" | "windowId">): void {
  const { state, version } = app.conversation.getWindowSceneState(roleId, windowId);
  app.conversation.updateWindowSceneState(roleId, windowId, {
    state: { ...state, contactPresence: "face_to_face" },
    expectedVersion: version,
  });
}

export function addBinding(
  fixture: Fixture,
  capability: BindingCapability,
  resourceId: string,
): void {
  const current = fixture.app.services.resources.listBindings(fixture.roleId);
  fixture.app.services.resources.replaceBindings(fixture.roleId, [
    ...current.map((binding) => ({
      capability: binding.capability,
      resourceId: binding.resourceId,
      ...(binding.modelName === null ? {} : { modelName: binding.modelName }),
      enabled: binding.enabled,
    })),
    {
      capability,
      resourceId,
      ...(capability === "chat_model" || capability === "memory_model"
        ? { modelName: "offline-chat" }
        : {}),
      enabled: true,
    },
  ]);
}

/**
 * 直接写存储层关闭资源，模拟「运行期间资源被外部改动」。
 *
 * 正式路径受 236 §8 的占用检查约束：角色开启或任务链未结束时，全局关闭会被
 * 拒（API 层行为见 p15 用例）。这里要观察的是运行中的任务链如何取舍，
 * 所以绕过服务层，直接从存储层改。
 */
export function disableResourceDirect(
  fixture: Fixture,
  resourceId: string,
): void {
  fixture.app.appStore.updateResource({ resourceId, enabled: false });
}

/** 同上，用于「运行期间配置被外部改动」的场景。 */
export function updateResourceConfigDirect(
  fixture: Fixture,
  resourceId: string,
  config: Record<string, unknown>,
): void {
  fixture.app.appStore.updateResource({ resourceId, config });
}

export function withStorage<T>(
  fixture: Fixture,
  action: (storage: RoleStorage) => T,
  roleId = fixture.roleId,
): T {
  const storage = RoleStorage.openExisting(
    rolePaths(fixture.app.config.dataRoot, roleId),
  );
  try {
    return action(storage);
  } finally {
    storage.close();
  }
}

/**
 * 测试辅助：追加一个无用户、无证据的助手轮，模拟“同一窗口已接受新一轮”。
 * 用于在断言旧轮记忆整理资格时放行旧轮，而不产生新的可整理证据。
 */
export function appendRoundBoundary(
  fixture: Fixture,
  roleId = fixture.roleId,
  windowId = fixture.windowId,
): void {
  withStorage(fixture, ({ business }) => {
    const execution = business.createExecution({
      roleId,
      windowId,
      triggerType: "tool_result",
    });
    const db = business.db;
    db.prepare(
      "UPDATE executions SET status = 'completed' WHERE execution_id = ?",
    ).run(execution.executionId);
    const next = (
      db
        .prepare(
          "SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM messages WHERE window_id = ?",
        )
        .get(windowId) as { next: number }
    ).next;
    db.prepare(
      `INSERT INTO messages
         (message_id, window_id, sender, content, source_platform, status, sequence,
          submission_id, submission_hash, created_at, updated_at, execution_id)
       VALUES (?, ?, 'assistant', '', 'nowadays', 'completed', ?, NULL, NULL, ?, ?, ?)`,
    ).run(
      randomUUID(),
      windowId,
      next,
      new Date().toISOString(),
      new Date().toISOString(),
      execution.executionId,
    );
  }, roleId);
}

export interface SeededEvent {
  eventId: string;
  evidenceId: string;
  messageId: string;
  occurredAt: string;
  experienceDate: string;
}

export function seedEvent(
  fixture: Fixture,
  input: {
    sourcePlatform?: "nowadays" | "qq";
    channel?: "scene" | "phone";
    content: string;
    title: string;
    summary: string;
    occurredAt: string;
    tags?: Record<string, string[]>;
  },
): SeededEvent {
  return withStorage(fixture, (storage) => {
    const db = storage.business.db;
    const submitted = storage.business.submitMessage(
      fixture.roleId,
      fixture.windowId,
      {
        content: input.content,
        submissionId: randomUUID(),
        sourcePlatform: input.sourcePlatform ?? "nowadays",
        ...(input.channel && { channel: input.channel }),
      },
    );
    const seedExecution = storage.business.createExecution({
      roleId: fixture.roleId,
      windowId: fixture.windowId,
      triggerType: "user_message",
      triggerMessageId: submitted.message.messageId,
    });
    db.prepare(
      "UPDATE executions SET status = 'completed', state_version_committed = 1 WHERE execution_id = ?",
    ).run(seedExecution.executionId);
    db.prepare(
      "UPDATE messages SET processed_by_execution_id = ?, created_at = ?, updated_at = ? WHERE message_id = ?",
    ).run(
      seedExecution.executionId,
      input.occurredAt,
      input.occurredAt,
      submitted.message.messageId,
    );
    registerMessageEvidence(db, {
      roleId: fixture.roleId,
      messageIds: [submitted.message.messageId],
      executionId: seedExecution.executionId,
      timeZone: "Asia/Shanghai",
    });
    const store = new MemoryStore(db);
    const evidence = store
      .listEvidence(fixture.roleId)
      .find((item) => item.sourceId === submitted.message.messageId);
    assert.ok(evidence);
    const experienceDate = localDateFromIso(input.occurredAt, "Asia/Shanghai");
    const event = store.createEvent({
      roleId: fixture.roleId,
      title: input.title,
      summary: input.summary,
      subjectiveExperience: "",
      occurredAtStart: input.occurredAt,
      occurredAtEnd: null,
      experienceDate,
      tags: input.tags ?? {},
      evidenceIds: [evidence.evidenceId],
      currentRound: 0,
      now: "2026-11-03T12:00:00.000Z",
    });
    return {
      eventId: event.eventId,
      evidenceId: evidence.evidenceId,
      messageId: submitted.message.messageId,
      occurredAt: input.occurredAt,
      experienceDate,
    };
  });
}
