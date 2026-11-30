import assert from "node:assert/strict";
import test from "node:test";
import { listen } from "../../src/bootstrap/app.js";
import { createFixture, withStorage, type Fixture } from "../fixtures/conversation-fixture.js";

/**
 * DL-203：窗口演出设置的存储与 HTTP 契约。
 *
 * 只覆盖本批次范围：窗口模式/故事自动推进的读取投影、PATCH 校验、
 * 普通模式清零故事推进、角色归属检查与未知字段拒绝。
 */

interface ApiResult {
  status: number;
  body: Record<string, unknown>;
}

async function start(fixture: Fixture): Promise<string> {
  const port = await listen(fixture.app.server, 0, "127.0.0.1");
  return `http://127.0.0.1:${port}`;
}

async function api(
  base: string,
  method: string,
  route: string,
  body?: unknown,
): Promise<ApiResult> {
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

function errorCode(result: ApiResult): string {
  return (result.body.error as { code?: string } | undefined)?.code ?? "";
}

async function windowOf(base: string, roleId: string, windowId: string) {
  const listed = await api(base, "GET", `/v1/roles/${roleId}/windows`);
  assert.equal(listed.status, 200);
  const items = listed.body.items as Array<Record<string, unknown>>;
  const window = items.find((item) => item.windowId === windowId);
  assert.ok(window, `窗口 ${windowId} 未出现在列表投影中`);
  return window;
}

test("旧窗口默认普通对话且故事推进关闭", async () => {
  const fixture = createFixture([]);
  try {
    const base = await start(fixture);
    const window = await windowOf(base, fixture.roleId, fixture.windowId);
    assert.equal(window.dialogueMode, "chat");
    assert.equal(window.storyAutoContinue, false);
  } finally {
    await fixture.close();
  }
});

test("故事模式可开启自动推进并持久化投影", async () => {
  const fixture = createFixture([]);
  try {
    const base = await start(fixture);
    const route = `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/settings`;

    const updated = await api(base, "PATCH", route, {
      dialogueMode: "story",
      storyAutoContinue: true,
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.dialogueMode, "story");
    assert.equal(updated.body.storyAutoContinue, true);

    const window = await windowOf(base, fixture.roleId, fixture.windowId);
    assert.equal(window.dialogueMode, "story");
    assert.equal(window.storyAutoContinue, true);

    // 单独改字段保留另一字段。
    const keep = await api(base, "PATCH", route, { storyAutoContinue: false });
    assert.equal(keep.status, 200);
    assert.equal(keep.body.dialogueMode, "story");
    assert.equal(keep.body.storyAutoContinue, false);
  } finally {
    await fixture.close();
  }
});

test("切回普通模式会清零故事自动推进", async () => {
  const fixture = createFixture([]);
  try {
    const base = await start(fixture);
    const route = `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/settings`;
    await api(base, "PATCH", route, {
      dialogueMode: "story",
      storyAutoContinue: true,
    });

    const backToChat = await api(base, "PATCH", route, {
      dialogueMode: "chat",
    });
    assert.equal(backToChat.status, 200);
    assert.equal(backToChat.body.dialogueMode, "chat");
    assert.equal(backToChat.body.storyAutoContinue, false);

    // 普通模式中尝试打开自动推进：保持关闭。
    const rejectedEnable = await api(base, "PATCH", route, {
      storyAutoContinue: true,
    });
    assert.equal(rejectedEnable.status, 200);
    assert.equal(rejectedEnable.body.dialogueMode, "chat");
    assert.equal(rejectedEnable.body.storyAutoContinue, false);
  } finally {
    await fixture.close();
  }
});

test("PATCH 校验：空对象、未知字段与非法枚举被拒绝", async () => {
  const fixture = createFixture([]);
  try {
    const base = await start(fixture);
    const route = `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/settings`;

    const empty = await api(base, "PATCH", route, {});
    assert.equal(empty.status, 400);
    assert.equal(errorCode(empty), "INVALID_REQUEST");

    const unknown = await api(base, "PATCH", route, {
      dialogueMode: "story",
      extra: true,
    });
    assert.equal(unknown.status, 400);
    assert.equal(errorCode(unknown), "INVALID_REQUEST");

    const invalidMode = await api(base, "PATCH", route, {
      dialogueMode: "auto",
    });
    assert.equal(invalidMode.status, 400);
    assert.equal(errorCode(invalidMode), "INVALID_REQUEST");
  } finally {
    await fixture.close();
  }
});

test("拒绝跨角色的窗口设置写入", async () => {
  const fixture = createFixture([]);
  try {
    const base = await start(fixture);
    const other = fixture.app.services.roles.createRole({
      displayName: "另一个角色",
      definition: { text: "另一个角色设定" },
    });

    const result = await api(
      base,
      "PATCH",
      `/v1/roles/${fixture.roleId}/windows/${other.defaultWindowId}/settings`,
      { dialogueMode: "story" },
    );
    assert.equal(result.status, 404);
    assert.equal(errorCode(result), "WINDOW_NOT_FOUND");
  } finally {
    await fixture.close();
  }
});

test("内部自主窗口拒绝外部演出设置，历史自定义来源仍按直接窗口处理", async () => {
  const fixture = createFixture([]);
  try {
    const internal = withStorage(fixture, ({ business }) =>
      business.getOrCreateWindow({
        roleId: fixture.roleId,
        kind: "custom",
        source: "nowadays-autonomy",
      }),
    );
    const legacy = withStorage(fixture, ({ business }) =>
      business.createWindow({
        roleId: fixture.roleId,
        kind: "custom",
        source: "legacy-client",
      }),
    );
    const base = await start(fixture);

    const denied = await api(
      base,
      "PATCH",
      `/v1/roles/${fixture.roleId}/windows/${internal.windowId}/settings`,
      { dialogueMode: "story", storyAutoContinue: true },
    );
    assert.equal(denied.status, 400);
    assert.equal(errorCode(denied), "WINDOW_SOURCE_RESERVED");
    assert.equal(
      withStorage(fixture, ({ business }) =>
        business.getWindow(fixture.roleId, internal.windowId).dialogueMode),
      "chat",
    );

    // 导入旧角色包的历史自定义来源不属于内部窗口，仍可切换故事模式。
    const allowed = await api(
      base,
      "PATCH",
      `/v1/roles/${fixture.roleId}/windows/${legacy.windowId}/settings`,
      { dialogueMode: "story", storyAutoContinue: true },
    );
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body.dialogueMode, "story");
    assert.equal(allowed.body.storyAutoContinue, true);
  } finally {
    await fixture.close();
  }
});
