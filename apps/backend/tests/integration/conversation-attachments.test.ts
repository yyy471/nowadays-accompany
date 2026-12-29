import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import test from "node:test";
import sharp from "sharp";
import { listen } from "../../src/bootstrap/app.js";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import { ModelRequestFailedError } from "../../src/domain/errors.js";
import { findAgentEvidence } from "../../src/application/conversation/conversation-history.js";
import { selectCycleHistory } from "../../src/application/conversation/window-context-cycle.js";
import { serializeModelRequest } from "../../src/model/protocol-serializers.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import { loadEvidenceContent } from "../../src/storage/memory/memory-store-types.js";
import { createFixtureWithModel, ScriptedChatModel } from "../fixtures/conversation-fixture.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function upload(
  baseUrl: string,
  roleId: string,
  files: Array<{ name: string; type: string; data: Buffer }>,
): Promise<Response> {
  const form = new FormData();
  for (const file of files) {
    form.append("files", new File([new Uint8Array(file.data)], file.name, { type: file.type }));
  }
  return fetch(`${baseUrl}/v1/roles/${roleId}/attachments`, {
    method: "POST",
    body: form,
  });
}

test("attachment upload, pure attachment send and current-turn images reach the model", { timeout: 20_000 }, async () => {
  const model = new ScriptedChatModel([
    [
      { type: "text_delta", text: "照片和行程都收到了。" },
      { type: "completed", stopReason: "stop" },
    ],
  ]);
  const fixture = createFixtureWithModel(model);
  try {
    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;
    const roleBase = `${baseUrl}/v1/roles/${fixture.roleId}`;

    const uploaded = await upload(baseUrl, fixture.roleId, [
      { name: "photo.png", type: "image/png", data: TINY_PNG },
      { name: "行程.md", type: "text/markdown", data: Buffer.from("# 第二天\n上午去美术馆\n") },
    ]);
    assert.equal(uploaded.status, 201);
    const uploadedBody = (await uploaded.json()) as {
      items: Array<{ attachmentId: string; kind: string; fileName: string; ordinal: number }>;
    };
    assert.equal(uploadedBody.items.length, 2);
    assert.equal(uploadedBody.items[0]?.kind, "image");
    assert.equal(uploadedBody.items[1]?.kind, "document");
    assert.equal(uploadedBody.items[1]?.fileName, "行程.md");
    const [imageAttachment, documentAttachment] = uploadedBody.items;

    const submissionId = randomUUID();
    const submitted = await fetch(
      `${roleBase}/windows/${fixture.windowId}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content: "",
          attachmentIds: [imageAttachment!.attachmentId, documentAttachment!.attachmentId],
          submissionId,
        }),
      },
    );
    assert.equal(submitted.status, 201);
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    // 本轮模型请求：图片以多模态载荷发送，正文为空时用附件事实补足上下文。
    const request = model.requests.at(-1)!;
    const current = request.messages.find((message) => message.source?.currentUserRequest);
    assert.ok(current !== undefined && current.role === "user");
    assert.match(current.content, /\[附件 1：photo\.png（图片，image\/png/u);
    assert.match(current.content, /\[附件 2：行程\.md（文档，text\/markdown/u);
    assert.equal(current.images?.length, 1);
    assert.equal(current.images?.[0]?.mediaType, "image/png");

    // 消息页返回附件顺序与摘要，二进制接口按角色归属读取原文件。
    const page = await fetch(
      `${roleBase}/windows/${fixture.windowId}/messages?limit=10`,
    );
    assert.equal(page.status, 200);
    const pageBody = (await page.json()) as {
      items: Array<{ sender: string; content: string; attachments?: Array<{ attachmentId: string; ordinal: number; fileName: string }> }>;
    };
    const userMessage = pageBody.items.find((item) => item.sender === "user");
    assert.ok(userMessage !== undefined);
    assert.equal(userMessage.attachments?.length, 2);
    assert.equal(userMessage.attachments?.[0]?.fileName, "photo.png");
    assert.equal(userMessage.attachments?.[1]?.fileName, "行程.md");

    const imageResponse = await fetch(
      `${roleBase}/attachments/${imageAttachment!.attachmentId}`,
    );
    assert.equal(imageResponse.status, 200);
    assert.equal(imageResponse.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), TINY_PNG);

    // 同一提交标识重试返回原消息；换附件或换正文则冲突。
    const duplicate = await fetch(
      `${roleBase}/windows/${fixture.windowId}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content: "",
          attachmentIds: [imageAttachment!.attachmentId, documentAttachment!.attachmentId],
          submissionId,
        }),
      },
    );
    assert.equal(duplicate.status, 200);
    const conflict = await fetch(
      `${roleBase}/windows/${fixture.windowId}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "改了", attachmentIds: [imageAttachment!.attachmentId], submissionId }),
      },
    );
    assert.equal(conflict.status, 409);

    // 已随消息发送的附件不能删除，避免历史消息失去文件。
    const removeSent = await fetch(
      `${roleBase}/attachments/${imageAttachment!.attachmentId}`,
      { method: "DELETE" },
    );
    assert.equal(removeSent.status, 409);
  } finally {
    await fixture.close();
  }
});

test("text-only attachment sends without images and staged uploads can be removed", { timeout: 20_000 }, async () => {
  const model = new ScriptedChatModel([
    [
      { type: "text_delta", text: "行程我看到了。" },
      { type: "completed", stopReason: "stop" },
    ],
  ]);
  const fixture = createFixtureWithModel(model);
  try {
    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;
    const roleBase = `${baseUrl}/v1/roles/${fixture.roleId}`;

    const uploaded = await upload(baseUrl, fixture.roleId, [
      { name: "notes.txt", type: "text/plain", data: Buffer.from("美术馆周一闭馆\n") },
    ]);
    const uploadedBody = (await uploaded.json()) as { items: Array<{ attachmentId: string }> };
    const attachmentId = uploadedBody.items[0]!.attachmentId;

    const submitted = await fetch(
      `${roleBase}/windows/${fixture.windowId}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "看这份笔记", attachmentIds: [attachmentId], submissionId: randomUUID() }),
      },
    );
    assert.equal(submitted.status, 201);
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const current = model.requests.at(-1)!.messages.find((message) => message.source?.currentUserRequest);
    assert.ok(current !== undefined && current.role === "user");
    assert.equal(current.images, undefined);
    assert.match(current.content, /notes\.txt/u);

    // 暂存后取消：删除成功，再用同一标识发送会被拒绝。
    const second = await upload(baseUrl, fixture.roleId, [
      { name: "draft.md", type: "text/markdown", data: Buffer.from("# 草稿\n") },
    ]);
    const secondBody = (await second.json()) as { items: Array<{ attachmentId: string }> };
    const draftId = secondBody.items[0]!.attachmentId;
    const removed = await fetch(`${roleBase}/attachments/${draftId}`, { method: "DELETE" });
    assert.equal(removed.status, 200);
    const rejected = await fetch(
      `${roleBase}/windows/${fixture.windowId}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "", attachmentIds: [draftId], submissionId: randomUUID() }),
      },
    );
    assert.equal(rejected.status, 400);
    const rejectedBody = (await rejected.json()) as { error: { code: string } };
    assert.equal(rejectedBody.error.code, "ATTACHMENT_NOT_FOUND");
  } finally {
    await fixture.close();
  }
});

test("checkpoints exclude base64 images while second turn, memory and history keep attachment facts", { timeout: 20_000 }, async () => {
  const model = new ScriptedChatModel([
    [
      { type: "text_delta", text: "第一轮收到图片和行程了。" },
      { type: "completed", stopReason: "stop" },
    ],
    [
      { type: "text_delta", text: "是 photo.png 和 行程.md。" },
      { type: "completed", stopReason: "stop" },
    ],
  ]);
  const fixture = createFixtureWithModel(model);
  try {
    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;
    const roleBase = `${baseUrl}/v1/roles/${fixture.roleId}`;

    const uploaded = await upload(baseUrl, fixture.roleId, [
      { name: "photo.png", type: "image/png", data: TINY_PNG },
      { name: "行程.md", type: "text/markdown", data: Buffer.from("# 美术馆\n九点开门\n") },
    ]);
    assert.equal(uploaded.status, 201);
    const uploadedBody = (await uploaded.json()) as {
      items: Array<{ attachmentId: string; fileName: string; ordinal: number }>;
    };
    const [img, doc] = uploadedBody.items;
    assert.ok(img !== undefined && doc !== undefined);

    const submissionId = randomUUID();
    const submitted = await fetch(
      `${roleBase}/windows/${fixture.windowId}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content: "",
          attachmentIds: [img.attachmentId, doc.attachmentId],
          submissionId,
        }),
      },
    );
    assert.equal(submitted.status, 201);
    const submittedBody = (await submitted.json()) as {
      message: { messageId: string; attachments?: Array<{ attachmentId: string; ordinal: number }> };
    };
    assert.deepEqual(
      submittedBody.message.attachments?.map((item) => item.ordinal),
      [0, 1],
    );

    // 幂等重放需带回原附件列表，且同文异序附件不得伪装成同一提交。
    const duplicate = await fetch(
      `${roleBase}/windows/${fixture.windowId}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content: "",
          attachmentIds: [img.attachmentId, doc.attachmentId],
          submissionId,
        }),
      },
    );
    assert.equal(duplicate.status, 200);
    const duplicateBody = (await duplicate.json()) as {
      duplicate: boolean;
      message: { attachments?: Array<{ attachmentId: string; ordinal: number }> };
    };
    assert.equal(duplicateBody.duplicate, true);
    assert.deepEqual(
      duplicateBody.message.attachments?.map((item) => item.ordinal),
      [0, 1],
    );

    const reorderedConflict = await fetch(
      `${roleBase}/windows/${fixture.windowId}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content: "",
          attachmentIds: [doc.attachmentId, img.attachmentId],
          submissionId,
        }),
      },
    );
    assert.equal(reorderedConflict.status, 409);

    // UTF-8 文件名通过 RFC 5987 filename* 保留。
    const docDownload = await fetch(`${roleBase}/attachments/${doc.attachmentId}`);
    assert.equal(docDownload.status, 200);
    assert.match(
      docDownload.headers.get("content-disposition") ?? "",
      /filename\*=UTF-8''%E8%A1%8C%E7%A8%8B\.md/u,
    );

    await fixture.app.conversation.waitForIdle(fixture.roleId);

    // 发送第二轮消息，检查下一轮上下文与历史检索均保留首轮附件事实，且不重传历史图片二进制。
    const second = await fetch(
      `${roleBase}/windows/${fixture.windowId}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content: "刚才发的两份文件是什么",
          submissionId: randomUUID(),
        }),
      },
    );
    assert.equal(second.status, 201);
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const secondRequest = model.requests.at(-1)!;
    const firstTurnInHistory = secondRequest.messages.find(
      (message) => message.source?.messageId === submittedBody.message.messageId,
    );
    assert.ok(firstTurnInHistory !== undefined && firstTurnInHistory.role === "user");
    assert.match(firstTurnInHistory.content, /\[附件 1：photo\.png（图片，image\/png/u);
    assert.match(firstTurnInHistory.content, /\[附件 2：行程\.md（文档，text\/markdown/u);
    assert.equal(firstTurnInHistory.images, undefined);

    const paths = rolePaths(parseBackendConfig(["--app-root", fixture.root]).dataRoot, fixture.roleId);
    const storage = RoleStorage.openExisting(paths);
    try {
      const checkpointRows = storage.checkpoint.db
        .prepare("SELECT state_json FROM execution_checkpoints")
        .all() as Array<{ state_json: string }>;
      assert.ok(checkpointRows.length > 0);
      const tinyBase64 = TINY_PNG.toString("base64");
      for (const checkpoint of checkpointRows) {
        assert.equal(checkpoint.state_json.includes(tinyBase64), false);
        const parsed = JSON.parse(checkpoint.state_json) as { messages?: Array<{ images?: unknown }> };
        assert.equal(
          parsed.messages?.some((msg) => msg.images !== undefined),
          false,
        );
      }

      const cycle = selectCycleHistory(
        storage.business.db,
        fixture.roleId,
        fixture.windowId,
        new Set(),
        new Date().toISOString(),
      );
      const cycleFirstMsg = cycle.messages.find((msg) => msg.messageId === submittedBody.message.messageId);
      assert.equal(cycleFirstMsg?.attachments?.length, 2);

      const evidenceRow = storage.business.db
        .prepare("SELECT role_id, source_kind, source_id FROM evidence_records WHERE source_kind = 'message' AND source_id = ?")
        .get(submittedBody.message.messageId) as { role_id: string; source_kind: "message"; source_id: string } | undefined;
      assert.ok(evidenceRow !== undefined);
      const evidenceContent = loadEvidenceContent(storage.business.db, evidenceRow);
      assert.match(evidenceContent, /\[附件 1：photo\.png（图片，image\/png/u);
      assert.match(evidenceContent, /\[附件 2：行程\.md（文档，text\/markdown/u);

      const recalled = findAgentEvidence(
        storage.business.db,
        { roleId: fixture.roleId, windowId: fixture.windowId, taskId: null, scope: "window" },
        "行程.md",
        [],
        false,
      );
      const foundFirst = recalled.find((msg) => msg.source?.messageId === submittedBody.message.messageId);
      assert.ok(foundFirst !== undefined);
      assert.match(String(foundFirst.content), /\[附件 2：行程\.md/u);
    } finally {
      storage.close();
    }
  } finally {
    await fixture.close();
  }
});

test("enforces 96 MiB combined attachment limit on submit and rolls back partial multi-file upload failure", { timeout: 30_000 }, async () => {
  const model = new ScriptedChatModel([]);
  const fixture = createFixtureWithModel(model);
  try {
    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;
    const roleBase = `${baseUrl}/v1/roles/${fixture.roleId}`;

    // 4 份各 25 MiB 的分次上传可通过单文件 32 MiB 校验，但合集 100 MiB 在提交时必须触发 413。
    const chunk25MiB = Buffer.alloc(25 * 1024 * 1024, 0x61);
    const ids: string[] = [];
    for (let idx = 0; idx < 4; idx += 1) {
      const uploaded = await upload(baseUrl, fixture.roleId, [
        { name: `part-${idx}.txt`, type: "text/plain", data: chunk25MiB },
      ]);
      assert.equal(uploaded.status, 201);
      const body = (await uploaded.json()) as { items: Array<{ attachmentId: string }> };
      ids.push(body.items[0]!.attachmentId);
    }
    const overLimit = await fetch(
      `${roleBase}/windows/${fixture.windowId}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "超大合集", attachmentIds: ids, submissionId: randomUUID() }),
      },
    );
    assert.equal(overLimit.status, 413);
    const overBody = (await overLimit.json()) as { error: { code: string } };
    assert.equal(overBody.error.code, "ATTACHMENTS_TOTAL_TOO_LARGE");

    // 多文件上传若其中一份为空文件失败，整批不应残留首份暂存记录或文件。
    const paths = rolePaths(parseBackendConfig(["--app-root", fixture.root]).dataRoot, fixture.roleId);
    const attachDir = paths.attachmentsDir;
    const filesBefore = fs.existsSync(attachDir) ? fs.readdirSync(attachDir) : [];
    const mixed = await upload(baseUrl, fixture.roleId, [
      { name: "ok.txt", type: "text/plain", data: Buffer.from("hello") },
      { name: "empty.txt", type: "text/plain", data: Buffer.alloc(0) },
    ]);
    assert.equal(mixed.status, 400);
    const filesAfter = fs.existsSync(attachDir) ? fs.readdirSync(attachDir) : [];
    assert.equal(filesAfter.length, filesBefore.length);
  } finally {
    await fixture.close();
  }
});

function buildStage1TestPdf(): Buffer {
  const cMapStream = Buffer.from(
    [
      "begincmap",
      "6 beginbfchar",
      "<0001> <7B2C>", // 第
      "<0002> <4E8C>", // 二
      "<0003> <9875>", // 页
      "<0004> <7F8E>", // 美
      "<0005> <672F>", // 术
      "<0006> <9986>", // 馆
      "endbfchar",
      "endcmap",
    ].join("\n"),
    "latin1",
  );
  const page1Stream = Buffer.from("BT /F1 12 Tf 72 720 Td (Page 1 Agenda Overview) Tj ET", "latin1");
  const page2Stream = zlib.deflateSync(
    Buffer.from("BT /F1 12 Tf 72 720 Td <000100020003> Tj T* <000400050006> Tj ET", "latin1"),
  );
  const objects: Array<{ id: number; body: string | Buffer }> = [
    { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { id: 2, body: "<< /Type /Pages /Kids [3 0 R 5 0 R 7 0 R] /Count 3 >>" },
    { id: 3, body: "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>" },
    { id: 4, body: Buffer.concat([Buffer.from(`<< /Length ${page1Stream.length} >>\nstream\n`, "latin1"), page1Stream, Buffer.from("\nendstream", "latin1")]) },
    { id: 5, body: "<< /Type /Page /Parent 2 0 R /Contents 6 0 R /Resources << /Font << /F1 9 0 R >> >> >>" },
    { id: 6, body: Buffer.concat([Buffer.from(`<< /Filter /FlateDecode /Length ${page2Stream.length} >>\nstream\n`, "latin1"), page2Stream, Buffer.from("\nendstream", "latin1")]) },
    { id: 7, body: "<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Im1 8 0 R >> >> /Contents 10 0 R >>" },
    { id: 8, body: "<< /Type /XObject /Subtype /Image /Width 10 /Height 10 /Length 0 >>\nstream\n\nendstream" },
    { id: 9, body: Buffer.concat([Buffer.from(`<< /ToUnicode 11 0 R >>`, "latin1")]) },
    { id: 10, body: "<< /Length 14 >>\nstream\nq /Im1 Do Q\nendstream" },
    { id: 11, body: Buffer.concat([Buffer.from(`<< /Length ${cMapStream.length} >>\nstream\n`, "latin1"), cMapStream, Buffer.from("\nendstream", "latin1")]) },
  ];
  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n", "latin1")];
  for (const obj of objects) {
    chunks.push(Buffer.from(`${obj.id} 0 obj\n`, "latin1"));
    chunks.push(typeof obj.body === "string" ? Buffer.from(obj.body, "latin1") : obj.body);
    chunks.push(Buffer.from("\nendobj\n", "latin1"));
  }
  chunks.push(Buffer.from("%%EOF\n", "latin1"));
  return Buffer.concat(chunks);
}

test("resizes oversized image for model, downgrades unsupported vision and handles unknown vision fallback", { timeout: 25_000 }, async () => {
  const bigPng = await sharp({
    create: { width: 2400, height: 1800, channels: 3, background: { r: 60, g: 120, b: 180 } },
  }).png().toBuffer();

  // 1. 大图压缩限边（<=1568px），原文件仍原样保存；2. unknown 模型拒图报错后自动退回纯文本完成本轮。
  let firstCall = true;
  const model = new ScriptedChatModel([
    (request) => {
      assert.equal(firstCall, true);
      firstCall = false;
      const userMsg = request.messages.find((item) => item.source?.currentUserRequest);
      assert.ok(userMsg && userMsg.role === "user" && userMsg.images?.length === 1);
      throw new ModelRequestFailedError("upstream rejected", {
        status: 400,
        body: "This model does not support image_url input",
      });
    },
    (request) => {
      const userMsg = request.messages.find((item) => item.source?.currentUserRequest);
      assert.ok(userMsg && userMsg.role === "user");
      assert.equal(userMsg.images, undefined);
      assert.match(userMsg.content, /不支持识图/u);
      return [
        { type: "text_delta", text: "抱歉，当前模型无法识别图片，我已只按附件信息回应。" },
        { type: "completed", stopReason: "stop" },
      ];
    },
    [
      { type: "text_delta", text: "这张图我已经缩放看到了。" },
      { type: "completed", stopReason: "stop" },
    ],
  ]);
  const fixture = createFixtureWithModel(model);
  try {
    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;
    const roleBase = `${baseUrl}/v1/roles/${fixture.roleId}`;

    const up1 = await upload(baseUrl, fixture.roleId, [
      { name: "wide.png", type: "image/png", data: bigPng },
    ]);
    const bigId = ((await up1.json()) as { items: Array<{ attachmentId: string }> }).items[0]!.attachmentId;
    const rawSaved = await fetch(`${roleBase}/attachments/${bigId}`);
    assert.deepEqual(Buffer.from(await rawSaved.arrayBuffer()), bigPng);

    // 首次请求模型拒图并自动回退纯文本完成。
    const post1 = await fetch(`${roleBase}/windows/${fixture.windowId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "看看这图", attachmentIds: [bigId], submissionId: randomUUID() }),
    });
    assert.equal(post1.status, 201);
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.equal(model.requests.length, 2);
    const firstImg = model.requests[0]!.messages.find((item) => item.source?.currentUserRequest);
    assert.ok(firstImg && firstImg.role === "user" && firstImg.images?.[0]);
    const resizedMeta = await sharp(Buffer.from(firstImg.images[0]!.dataBase64, "base64")).metadata();
    assert.ok((resizedMeta.width ?? 0) <= 1568 && (resizedMeta.height ?? 0) <= 1568);

    // 显式标为 vision: "unsupported" 后根本不再带图，也不用等上游报错。
    const resources = fixture.app.services.resources.list("model");
    const chatResource = resources[0]!;
    await fixture.app.services.resources.update(chatResource.resourceId, {
      config: { ...chatResource.config, vision: "unsupported" },
    });
    const up2 = await upload(baseUrl, fixture.roleId, [
      { name: "small.png", type: "image/png", data: TINY_PNG },
    ]);
    const smallId = ((await up2.json()) as { items: Array<{ attachmentId: string }> }).items[0]!.attachmentId;
    const post2 = await fetch(`${roleBase}/windows/${fixture.windowId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "这张呢", attachmentIds: [smallId], submissionId: randomUUID() }),
    });
    assert.equal(post2.status, 201);
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const thirdReq = model.requests[2]!;
    const reqUser = thirdReq.messages.find((item) => item.source?.currentUserRequest);
    assert.ok(reqUser && reqUser.role === "user");
    assert.equal(reqUser.images, undefined);
    assert.match(reqUser.content, /不支持视觉识图/u);
  } finally {
    await fixture.close();
  }
});

test("view_image re-inspects history attachment & outfit portrait with zero base64 in checkpoints and valid Anthropic serialization", { timeout: 25_000 }, async () => {
  let firstMsgId = "";
  let firstImageId = "";
  let hookError: unknown = null;
  const model = new ScriptedChatModel([
    // Turn 1 正常接收图片。
    [
      { type: "text_delta", text: "第一张图看到了。" },
      { type: "completed", stopReason: "stop" },
    ],
    // Turn 2 重看 Turn 1 图片与自己立绘。
    [
      {
        type: "tool_call",
        callId: "call-view-history",
        name: "view_image",
        arguments: { source: "attachment", fileName: "old.png" },
      },
      {
        type: "tool_call",
        callId: "call-view-outfit",
        name: "view_image",
        arguments: { source: "appearance" },
      },
      { type: "completed", stopReason: "tool_calls" },
    ],
    (request) => {
      try {
        // 工具续轮末尾应注入一条瞬时 user 图片载体（含 2 张图），且 Anthropic 序列化合法合并 user turn。
        const tail = request.messages.at(-1);
        assert.ok(tail && tail.role === "user" && tail.images?.length === 2);
        const wire = JSON.parse(
          serializeModelRequest("anthropic-messages", "http://127.0.0.1", request),
        ) as {
          messages: Array<{ role: string; content: Array<{ type: string }> }>;
        };
        const lastWire = wire.messages.at(-1)!;
        assert.equal(lastWire.role, "user");
        assert.ok(lastWire.content.some((block) => block.type === "tool_result"));
        assert.ok(lastWire.content.some((block) => block.type === "image"));
        assert.equal(
          wire.messages.some((msg, idx) => idx > 0 && msg.role === wire.messages[idx - 1]!.role),
          false,
        );
        const gemWire = JSON.parse(
          serializeModelRequest(
            "google-gemini",
            "https://aiplatform.googleapis.com/v1/publishers/google",
            request,
          ),
        ) as {
          contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
        };
        const gemTail = gemWire.contents.at(-1)!;
        const gemPrev = gemWire.contents.at(-2)!;
        assert.equal(gemPrev.role, "user");
        assert.equal(gemPrev.parts.filter((part) => "functionResponse" in part).length, 2);
        assert.equal(gemPrev.parts.some((part) => "inlineData" in part || "text" in part), false);
        assert.equal(gemTail.role, "user");
        assert.equal(gemTail.parts.filter((part) => "inlineData" in part).length, 2);
        assert.equal(gemTail.parts.some((part) => "functionResponse" in part), false);
      } catch (err) {
        hookError = err;
        throw err;
      }
      return [
        { type: "text_delta", text: "历史图片和现在的立绘我都看清了。" },
        { type: "completed", stopReason: "stop" },
      ];
    },
  ]);
  const fixture = createFixtureWithModel(model);
  try {
    // 给角色创建一套含立绘主页图的服饰。
    await fixture.app.services.appearance.importOutfit(fixture.roleId, {
      name: "美术馆常服",
      description: null,
      imagePrompt: null,
      home: { fileName: "home.png", data: TINY_PNG },
      sprites: [],
    });
    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;
    const roleBase = `${baseUrl}/v1/roles/${fixture.roleId}`;

    const up = await upload(baseUrl, fixture.roleId, [
      { name: "old.png", type: "image/png", data: TINY_PNG },
    ]);
    firstImageId = ((await up.json()) as { items: Array<{ attachmentId: string }> }).items[0]!.attachmentId;
    const p1 = await fetch(`${roleBase}/windows/${fixture.windowId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "先收着图", attachmentIds: [firstImageId], submissionId: randomUUID() }),
    });
    firstMsgId = ((await p1.json()) as { message: { messageId: string } }).message.messageId;
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const p2 = await fetch(`${roleBase}/windows/${fixture.windowId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: "再看一眼我刚才发的图和你的立绘",
        references: [{ targetKind: "attachment", messageId: firstMsgId, attachmentId: firstImageId }],
        submissionId: randomUUID(),
      }),
    });
    assert.equal(p2.status, 201);
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.ifError(hookError);
    assert.equal(model.requests.length, 3);
    const msgsRes = await fetch(`${roleBase}/windows/${fixture.windowId}/messages`);
    assert.equal(msgsRes.status, 200);
    const msgsBody = (await msgsRes.json()) as {
      items: Array<{ sender: string; status: string; content: string }>;
    };
    const lastReply = msgsBody.items.at(-1);
    assert.equal(lastReply?.sender, "assistant");
    assert.equal(lastReply?.status, "completed");
    assert.equal(lastReply?.content, "历史图片和现在的立绘我都看清了。");

    const paths = rolePaths(parseBackendConfig(["--app-root", fixture.root]).dataRoot, fixture.roleId);
    const storage = RoleStorage.openExisting(paths);
    try {
      const tinyBase64 = TINY_PNG.toString("base64");
      const checkpoints = storage.checkpoint.db
        .prepare("SELECT state_json FROM execution_checkpoints")
        .all() as Array<{ state_json: string }>;
      for (const row of checkpoints) {
        assert.equal(row.state_json.includes(tinyBase64), false);
      }
    } finally {
      storage.close();
    }
  } finally {
    await fixture.close();
  }
});

test("reads/searches PDF, CSV & TXT with scanned-page detection, window boundary, references and deliver_file filters", { timeout: 25_000 }, async () => {
  const pdfBuffer = buildStage1TestPdf();
  const csvBuffer = Buffer.from("日期,地点,备注\n第一天,\"东京,银座\",抵达\n第二天,美术馆,\"上午九点\"\"准时\"\"\"\n", "utf8");
  let pdfId = "";
  let firstMsgId = "";

  const model = new ScriptedChatModel([
    // Turn 1: 先搜后读 PDF 第 2 页和第 3 页（扫描页），再读 CSV，并在工作空间写文件后 deliver_file 交付两次相同文件验证去重。
    [
      { type: "tool_call", callId: "s-pdf", name: "attachment_inspect", arguments: { action: "search", fileName: "行程.pdf", query: "美术馆" } },
      { type: "tool_call", callId: "r-pdf2", name: "attachment_inspect", arguments: { action: "read", fileName: "行程.pdf", page: 2 } },
      { type: "tool_call", callId: "r-pdf3", name: "attachment_inspect", arguments: { action: "read", fileName: "行程.pdf", page: 3 } },
      { type: "tool_call", callId: "r-csv", name: "attachment_inspect", arguments: { action: "read", fileName: "预算.csv", startRow: 1, endRow: 5 } },
      { type: "completed", stopReason: "tool_calls" },
    ],
    (request) => {
      const tools = request.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
      assert.ok(tools.some((txt) => txt.includes("第二页") && txt.includes("美术馆")));
      assert.ok(tools.some((txt) => txt.includes("scanned_or_empty")));
      assert.ok(tools.some((txt) => txt.includes("东京,银座") && txt.includes("上午九点\\\"准时\\\"")));
      return [
        { type: "tool_call", callId: "d-1", name: "deliver_file", arguments: { filePath: "itinerary.md" } },
        { type: "tool_call", callId: "d-dup", name: "deliver_file", arguments: { filePath: "itinerary.md" } },
        { type: "completed", stopReason: "tool_calls" },
      ];
    },
    [
      { type: "text_delta", text: "PDF 第 2 页写了美术馆，第 3 页是扫描图。整理好的行程已随附件发送。" },
      { type: "completed", stopReason: "stop" },
    ],
    // Turn 2: 引用第 2 页后模型上下文出现引用事实。
    (request) => {
      const user = request.messages.find((m) => m.source?.currentUserRequest);
      assert.ok(user && user.role === "user");
      assert.match(user.content, /\[引用 1：附件 行程\.pdf（第 2 页）/u);
      return [
        { type: "text_delta", text: "第 2 页的行程已记录。" },
        { type: "completed", stopReason: "stop" },
      ];
    },
  ]);

  const fixture = createFixtureWithModel(model);
  try {
    const paths = rolePaths(parseBackendConfig(["--app-root", fixture.root]).dataRoot, fixture.roleId);
    fs.writeFileSync(path.join(paths.workspaceDir, "itinerary.md"), "# 回执行程 v1\n上午去美术馆\n", "utf8");

    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;
    const roleBase = `${baseUrl}/v1/roles/${fixture.roleId}`;

    const up = await upload(baseUrl, fixture.roleId, [
      { name: "行程.pdf", type: "application/pdf", data: pdfBuffer },
      { name: "预算.csv", type: "text/csv", data: csvBuffer },
    ]);
    assert.equal(up.status, 201);
    const upBody = (await up.json()) as { items: Array<{ attachmentId: string }> };
    pdfId = upBody.items[0]!.attachmentId;
    const csvId = upBody.items[1]!.attachmentId;

    const p1 = await fetch(`${roleBase}/windows/${fixture.windowId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: "帮我看行程并整理成文件发给我",
        attachmentIds: [pdfId, csvId],
        submissionId: randomUUID(),
      }),
    });
    assert.equal(p1.status, 201);
    firstMsgId = ((await p1.json()) as { message: { messageId: string } }).message.messageId;
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    // 验证角色交付文件仅挂入 1 份（重复 deliver_file 已去重），且版本固化不随工作空间改写而变。
    fs.writeFileSync(path.join(paths.workspaceDir, "itinerary.md"), "# 被后续改写 v2\n", "utf8");
    const deliveryPage = await fetch(`${roleBase}/windows/${fixture.windowId}/messages?attachmentFilter=delivery`);
    assert.equal(deliveryPage.status, 200);
    const deliveryBody = (await deliveryPage.json()) as {
      items: Array<{ sender: string; attachments?: Array<{ attachmentId: string; fileName: string }> }>;
    };
    assert.equal(deliveryBody.items.length, 1);
    assert.equal(deliveryBody.items[0]?.sender, "assistant");
    assert.equal(deliveryBody.items[0]?.attachments?.length, 1);
    assert.equal(deliveryBody.items[0]?.attachments?.[0]?.fileName, "itinerary.md");
    const deliveredId = deliveryBody.items[0]!.attachments![0]!.attachmentId;
    const deliveredDownload = await fetch(`${roleBase}/attachments/${deliveredId}?download=1`);
    assert.equal(await deliveredDownload.text(), "# 回执行程 v1\n上午去美术馆\n");
    assert.match(deliveredDownload.headers.get("content-disposition") ?? "", /^attachment;/u);

    // HTTP /content 定位 PDF 第 2 页。
    const pdfContentRes = await fetch(`${roleBase}/attachments/${pdfId}/content?page=2`);
    assert.equal(pdfContentRes.status, 200);
    const pdfContent = (await pdfContentRes.json()) as { page: number; content: string; pageStatus: string };
    assert.equal(pdfContent.page, 2);
    assert.equal(pdfContent.pageStatus, "text");
    assert.match(pdfContent.content, /美术馆/u);

    // 另一窗口无权通过工具读取该窗口附件。
    const secondWindow = fixture.app.services.roles.createWindow(fixture.roleId, { kind: "custom", source: "external" });
    assert.throws(
      () => fixture.app.services.attachments.readWindowAttachment(fixture.roleId, secondWindow.windowId, { attachmentId: pdfId }, { page: 1 }),
      (err: unknown) => (err as { code?: string }).code === "ATTACHMENT_WINDOW_FORBIDDEN",
    );

    // 普通引用（与 replyToMessageId 解耦）。
    const p2 = await fetch(`${roleBase}/windows/${fixture.windowId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: "就看这页吧",
        references: [{ targetKind: "attachment", messageId: firstMsgId, attachmentId: pdfId, locator: { type: "page", page: 2 }, excerpt: "美术馆" }],
        submissionId: randomUUID(),
      }),
    });
    assert.equal(p2.status, 201);
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const docFiltered = await fetch(`${roleBase}/windows/${fixture.windowId}/messages?attachmentFilter=document`);
    const docBody = (await docFiltered.json()) as { items: Array<{ messageId: string }> };
    assert.equal(docBody.items.length, 2);
    const searchHistory = async (windowId: string, query: string) => {
      const response = await fetch(`${roleBase}/windows/${windowId}/messages/search`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query, channel: "scene" }),
      });
      assert.equal(response.status, 200);
      return (await response.json() as { items: Array<{ messageId: string; content: string }> }).items;
    };
    assert.deepEqual((await searchHistory(fixture.windowId, "预算.CSV")).map(item => item.messageId), [firstMsgId]);
    assert.deepEqual((await searchHistory(fixture.windowId, "这页 美术馆 行程.pdf")).map(item => item.content), ["就看这页吧"]);
    assert.deepEqual(await searchHistory(secondWindow.windowId, "预算.csv"), []);
  } finally {
    await fixture.close();
  }
});
