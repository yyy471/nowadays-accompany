import { test } from "node:test";
import assert from "node:assert/strict";
import {
  rowNavigation,
  attachmentContentUrl,
  attachmentDownloadUrl,
  canRetryDraftAttachment,
  formatReferenceLabel,
  isReadableDocumentAttachment,
  MAX_DRAFT_ATTACHMENTS,
  restoreSentAttachments,
  restoreSentReferences,
  shouldDeleteStagedOnScopeChange,
  type DraftAttachment,
  type DraftReference,
} from "../src/conversation/attachments.ts";
import { filterHistoryRows, type PerfRow } from "../src/conversation/history.ts";
import { rowsForMessage } from "../src/conversation/window-model.ts";

test("CSV 下一段按实际结束行定位，超长末行继续当前行", () => {
  const page = { attachmentId: "a", fileName: "a.csv", format: "csv" as const, content: "1: A", label: "",
    locator: { type: "csv_rows" as const, startRow: 1, endRow: 1 }, startRow: 1, endRow: 1, totalRows: 80, truncated: true };
  assert.deepEqual(rowNavigation(page)?.next?.locator, { type: "csv_rows", startRow: 2, endRow: 41 });
  const partial = rowNavigation({ ...page, startRow: 80, endRow: 80, nextOffset: 7973 });
  assert.ok(partial?.next);
  assert.equal(attachmentContentUrl("role", "a", partial.next.locator, partial.next.offset),
    "/v1/roles/role/attachments/a/content?startRow=80&endRow=80&offset=7973");
  assert.equal(rowNavigation({ ...page, startRow: 80, endRow: 80 })?.next, null);
});

function draftItem(
  localId: string,
  overrides: Partial<DraftAttachment> = {},
): DraftAttachment {
  return {
    localId,
    fileName: `${localId}.png`,
    mediaType: "image/png",
    byteSize: 128,
    kind: "image",
    status: "ready",
    attachmentId: `att-${localId}`,
    ...overrides,
  };
}

test("超限不可重试附件不显示重试入口，仅可恢复失败保留重试", () => {
  assert.equal(canRetryDraftAttachment({ status: "failed", retryable: false }), false);
  assert.equal(canRetryDraftAttachment({ status: "failed", retryable: true }), true);
  assert.equal(canRetryDraftAttachment({ status: "failed" }), true);
  assert.equal(canRetryDraftAttachment({ status: "ready", retryable: false }), false);
  assert.equal(canRetryDraftAttachment({ status: "uploading" }), false);
});

test("跨角色切换即使窗口同为 null 也触发按原角色清理暂存附件", () => {
  assert.equal(
    shouldDeleteStagedOnScopeChange(
      { roleId: "role-a", windowId: "win-1" },
      { roleId: "role-a", windowId: "win-1" },
    ),
    false,
  );
  assert.equal(
    shouldDeleteStagedOnScopeChange(
      { roleId: "role-a", windowId: "win-1" },
      { roleId: "role-b", windowId: "win-1" },
    ),
    true,
  );
  assert.equal(
    shouldDeleteStagedOnScopeChange(
      { roleId: "role-a", windowId: null },
      { roleId: "role-b", windowId: null },
    ),
    true,
  );
  assert.equal(
    shouldDeleteStagedOnScopeChange(
      { roleId: "role-a", windowId: "win-1" },
      { roleId: "role-a", windowId: "win-2" },
    ),
    true,
  );
});

test("发送失败回滚时恢复已暂存附件，保留期间新拖入项并遵守上限", () => {
  const sent = [draftItem("a1", { previewUrl: "blob:a1" }), draftItem("a2")];
  const addedDuringFlight = [draftItem("a3"), draftItem("a1")];
  const restored = restoreSentAttachments(addedDuringFlight, sent);
  assert.deepEqual(
    restored.map((item) => item.localId),
    ["a1", "a2", "a3"],
  );
  assert.equal(restored[0]?.previewUrl, "blob:a1");

  const overflow = Array.from({ length: MAX_DRAFT_ATTACHMENTS + 2 }, (_, idx) =>
    draftItem(`extra-${idx}`),
  );
  assert.equal(restoreSentAttachments(overflow, sent).length, MAX_DRAFT_ATTACHMENTS);
});

test("filterHistoryRows filters by all, image, document, and assistant delivery", () => {
  const rows: PerfRow[] = [
    {
      id: "u1",
      role: "user",
      content: "看看截图",
      attachments: [
        {
          id: "att-img",
          fileName: "screen.png",
          mimeType: "image/png",
          kind: "image",
          byteLength: 1200,
          createdAt: "2026-12-05T10:00:00Z",
        },
      ],
    },
    {
      id: "u2",
      role: "user",
      content: "读文档",
      attachments: [
        {
          id: "att-pdf",
          fileName: "report.pdf",
          mimeType: "application/pdf",
          kind: "document",
          byteLength: 4096,
          createdAt: "2026-12-05T10:01:00Z",
        },
      ],
    },
    {
      id: "a1",
      role: "assistant",
      content: "整理好了",
      attachments: [
        {
          id: "att-md",
          fileName: "summary.md",
          mimeType: "text/markdown",
          kind: "document",
          byteLength: 512,
          createdAt: "2026-12-05T10:02:00Z",
        },
      ],
    },
    {
      id: "a2",
      role: "assistant",
      content: "纯文本消息",
    },
  ];

  assert.deepEqual(
    filterHistoryRows(rows, "all").map((row) => row.id),
    ["u1", "u2", "a1", "a2"],
  );
  assert.deepEqual(
    filterHistoryRows(rows, "image").map((row) => row.id),
    ["u1"],
  );
  assert.deepEqual(
    filterHistoryRows(rows, "document").map((row) => row.id),
    ["u2", "a1"],
  );
  assert.deepEqual(
    filterHistoryRows(rows, "delivery").map((row) => row.id),
    ["a1"],
  );
});

test("attachment URLs, reference labels, readable doc detection and rollback work", () => {
  assert.equal(
    attachmentDownloadUrl("role-1", "att 1"),
    "/v1/roles/role-1/attachments/att%201?download=1",
  );
  assert.equal(
    attachmentContentUrl("role-1", "att-pdf", {
      type: "page",
      page: 2,
    }),
    "/v1/roles/role-1/attachments/att-pdf/content?page=2",
  );
  assert.equal(
    attachmentContentUrl("role-1", "att-txt", {
      type: "lines",
      startLine: 10,
      endLine: 25,
    }),
    "/v1/roles/role-1/attachments/att-txt/content?startLine=10&endLine=25",
  );
  assert.equal(
    isReadableDocumentAttachment("spec.pdf", "document"),
    true,
  );
  assert.equal(
    isReadableDocumentAttachment("notes.txt", "document"),
    true,
  );
  assert.equal(
    isReadableDocumentAttachment("bin.dat", "image"),
    false,
  );
  assert.equal(
    formatReferenceLabel({
      targetKind: "attachment",
      fileName: "report.pdf",
      locator: { type: "lines", startLine: 12, endLine: 18 },
      excerpt: "预算结论",
    }),
    "report.pdf · 第 12-18 行",
  );

  const existing: DraftReference[] = [
    { localId: "l1", targetKind: "message", messageId: "m1", excerpt: "keep" },
  ];
  const sent: DraftReference[] = [
    { localId: "l0", targetKind: "message", messageId: "m0", excerpt: "rollback" },
    { localId: "l1", targetKind: "message", messageId: "m1", excerpt: "dup" },
  ];
  assert.deepEqual(
    restoreSentReferences(existing, sent).map((item) => item.localId),
    ["l0", "l1"],
  );
});

test("rowsForMessage preserves references and renders pure-delivery assistant messages", () => {
  const rows = rowsForMessage(
    {
      messageId: "msg-deliv",
      windowId: "win-1",
      sender: "assistant",
      content: "",
      sourcePlatform: "desktop",
      status: "completed",
      sequence: 2,
      submissionId: null,
      createdAt: "2026-12-05T10:05:00Z",
      updatedAt: "2026-12-05T10:05:00Z",
      attachments: [
        {
          attachmentId: "att-out",
          ordinal: 0,
          fileName: "deliverable.md",
          mediaType: "text/markdown",
          kind: "document",
          byteSize: 256,
          width: null,
          height: null,
        },
      ],
      references: [
        {
          referenceId: "ref-1",
          ordinal: 0,
          targetKind: "attachment",
          messageId: "msg-u",
          attachmentId: "att-in",
          fileName: "notes.txt",
          locator: { type: "lines", startLine: 2, endLine: 4 },
          excerpt: "核心要求",
        },
      ],
    },
    [],
    () => 1,
  );

  assert.equal(rows.length, 1);
  assert.equal(rows[0].role, "assistant");
  assert.equal(rows[0].attachments?.length, 1);
  assert.equal(rows[0].references?.length, 1);
  assert.deepEqual(rows[0].references?.[0].locator, {
    type: "lines",
    startLine: 2,
    endLine: 4,
  });
});
