// 409 UX-05：工作空间笔记格式化与单角色迁移门禁的纯逻辑。
import test from "node:test";
import assert from "node:assert/strict";
import {
  formatNoteBytes,
  noteListFeedback,
  notePreviewView,
  pickSelectedNotePath,
  type NoteDetailRequest,
  type NoteDetailState,
  type WorkspaceNoteSummary
} from "../src/components/config/role/workspace-notes.ts";
import {
  canApplyTransfer,
  candidatesForBinding,
  transferCapabilityLabel,
  transferRelationMeta,
  type TransferBinding,
  type TransferPreview,
  type TransferRelation
} from "../src/components/config/role-transfer.ts";
import { exportDirectoryTree } from "../src/components/config/role-module-export.ts";
import { defaultChoices, itemKey, roleImportDefinition, toggleMaterial } from "../src/components/config/role-module-import.ts";

test("已有角色只默认添加普通材料，切卡只清除其他卡的内嵌书", () => {
  const row = (id: string, parentCardId?: string) => ({ id, label: id, parentCardId, defaultSelected: true });
  const groups = [
    { key: "card", items: [row("a"), row("b")] },
    { key: "worldbooks", items: [row("book-a", "a"), row("book-b", "b"), row("free")] },
    { key: "diaries", items: [row("day")] },
    { key: "outfits", items: [row("dress"), { ...row("bad"), issue: "缺图" }] },
  ].map(group => ({ ...group, defaultSelected: true, label: group.key }));
  const initial = defaultChoices(groups, true, false);
  assert.deepEqual([...initial], [itemKey("worldbooks", "free"), itemKey("outfits", "dress")]);
  const a = toggleMaterial(groups, initial, "card", "a", true);
  const withBook = toggleMaterial(groups, a, "worldbooks", "book-a", true);
  const b = toggleMaterial(groups, withBook, "card", "b", true);
  assert.deepEqual([...b], [...initial, itemKey("card", "b")]);
  assert.deepEqual([...toggleMaterial(groups, b, "card", "b", false)], [...initial]);
});

test("取消角色卡时仅提交手填草稿，重新选中卡恢复该卡的编辑", () => {
  const manual = { displayName: "我的名字", profile: "手填设定" };
  const card = { displayName: "作者角色", profile: "作者设定", bio: "作者简介" };
  const cardEdits = { profile: "作者设定加补充" };
  assert.deepEqual(roleImportDefinition(manual, card, cardEdits), { ...manual, ...cardEdits, bio: card.bio });
  assert.deepEqual(roleImportDefinition(manual, undefined, cardEdits), manual);
  assert.deepEqual(roleImportDefinition(manual, card, cardEdits), { ...manual, ...cardEdits, bio: card.bio });
});

test("只选择配套材料时空草稿不会采用角色卡的默认定义", () => {
  const manual = { displayName: "", profile: "" };
  const card = { displayName: "作者角色", profile: "作者设定", bio: "作者简介" };
  assert.deepEqual(roleImportDefinition(manual, card), card);
  assert.deepEqual(roleImportDefinition(manual), manual);
});

test("预览复用共同父目录，并保留全部相对文件路径", () => {
  const tree = exportDirectoryTree([
    "nowadays-files/manifest.json",
    "nowadays-files/outfits/weekend/outfit.json",
    "nowadays-files/outfits/weekend/portrait.webp",
    "nowadays-files/memory/records.json"
  ]);
  assert.deepEqual([...tree.keys()], ["nowadays-files"]);
  const root = tree.get("nowadays-files");
  assert.deepEqual([...root!.keys()], ["manifest.json", "outfits", "memory"]);
  assert.equal(root!.get("manifest.json"), null);
  assert.deepEqual([...root!.get("outfits")!.get("weekend")!.entries()], [["outfit.json", null], ["portrait.webp", null]]);
  assert.equal(root!.get("memory")!.get("records.json"), null);
});

const note = (relativePath: string): WorkspaceNoteSummary => ({
  relativePath,
  name: relativePath.split("/").at(-1) ?? relativePath,
  sizeBytes: 1024,
  updatedAt: "2026-11-27T08:00:00.000Z"
});

const binding = (
  capability: TransferBinding["capability"],
  category: TransferBinding["category"]
): TransferBinding => ({
  key: `${capability}-1`,
  capability,
  category,
  sourceResourceId: "source-resource",
  modelName: null,
  enabled: true
});

const preview = (overrides: Partial<TransferPreview> = {}): TransferPreview => ({
  roleId: "role-1",
  displayName: "林窗",
  localActivityState: null,
  token: "preview-token",
  relation: "same",
  requiresChoice: false,
  packageDigest: "package-digest",
  localFingerprint: null,
  packageFingerprint: "package-fingerprint",
  registered: true,
  bindings: [],
  unresolved: [],
  ...overrides
});

const catalogs = {
  resources: [
    { resourceId: "model-1", kind: "model", name: "对话模型 A" },
    { resourceId: "mcp-1", kind: "mcp", name: "MCP 工具 A" },
    { resourceId: "skill-1", kind: "skill", name: "Skill 知识 A" }
  ],
  voiceServices: [{ serviceId: "voice-1", name: "语音服务 A" }],
  imageServices: [{ serviceId: "image-1", name: "生图服务 A" }]
};

test("formatNoteBytes：按 1024 进位并压低小数", () => {
  assert.equal(formatNoteBytes(0), "0 B");
  assert.equal(formatNoteBytes(-8), "0 B");
  assert.equal(formatNoteBytes(Number.NaN), "0 B");
  assert.equal(formatNoteBytes(512), "512 B");
  assert.equal(formatNoteBytes(1024), "1 KB");
  assert.equal(formatNoteBytes(1536), "1.5 KB");
  assert.equal(formatNoteBytes(1024 * 1024), "1 MB");
});

test("pickSelectedNotePath：空列表清空选择，失效路径退回第一条", () => {
  const items = [note("drafts/b.md"), note("notes/a.md")];
  assert.equal(pickSelectedNotePath([], "notes/a.md"), "");
  assert.equal(pickSelectedNotePath(items, "notes/a.md"), "notes/a.md");
  assert.equal(pickSelectedNotePath(items, "removed.md"), "drafts/b.md");
  assert.equal(pickSelectedNotePath(items, ""), "drafts/b.md");
});

test("noteListFeedback：完整空列表显示空态，截断空列表只提示扫描范围", () => {
  assert.deepEqual(noteListFeedback(false, 0, false), { kind: "empty", message: "工作空间里还没有 Markdown 笔记。" });
  assert.deepEqual(noteListFeedback(false, 0, true), { kind: "scan-empty", message: "当前扫描范围内未找到 Markdown 笔记。" });
});

test("noteListFeedback：截断非空提示数量，加载与正常列表各自独立", () => {
  assert.deepEqual(noteListFeedback(false, 2, true), {
    kind: "truncated",
    message: "工作空间目录较大，仅展示前 2 篇笔记（已跳过 node_modules 等依赖目录）。"
  });
  assert.equal(noteListFeedback(true, 0, false).kind, "loading");
  assert.equal(noteListFeedback(false, 2, false).kind, "list");
});

const request = (overrides: Partial<NoteDetailRequest> = {}): NoteDetailRequest => ({
  roleId: "role-a",
  path: "notes/a.md",
  revision: 0,
  ...overrides
});

const detail = (relativePath: string, content: string) => ({ ...note(relativePath), content });

test("notePreviewView：没有选中路径时显示占位", () => {
  assert.deepEqual(notePreviewView(null, null), { kind: "placeholder" });
});

test("notePreviewView：A 已就绪时切到 B，身份不匹配立即回到加载中", () => {
  const state: NoteDetailState = { phase: "ready", request: request(), note: detail("notes/a.md", "笔记 A 正文") };
  assert.deepEqual(notePreviewView(request(), state), { kind: "content", note: detail("notes/a.md", "笔记 A 正文") });
  assert.deepEqual(notePreviewView(request({ path: "notes/b.md" }), state), { kind: "loading" });
  assert.deepEqual(notePreviewView(request({ roleId: "role-b" }), state), { kind: "loading" });
});

test("notePreviewView：同篇刷新保留已读预览，加载与失败仍按轮次校验", () => {
  const ready: NoteDetailState = { phase: "ready", request: request(), note: detail("notes/a.md", "笔记 A 正文") };
  // 刷新同一篇（角色与路径不变、仅轮次递增）继续展示已读正文，避免闪烁。
  assert.deepEqual(notePreviewView(request({ revision: 1 }), ready), { kind: "content", note: detail("notes/a.md", "笔记 A 正文") });
  // 旧轮次的加载与失败不回显到新轮次；当前轮次的失败仍给出错误状态。
  const staleLoading: NoteDetailState = { phase: "loading", request: request() };
  const staleError: NoteDetailState = { phase: "error", request: request(), error: "读取失败" };
  assert.deepEqual(notePreviewView(request({ revision: 1 }), staleLoading), { kind: "loading" });
  assert.deepEqual(notePreviewView(request({ revision: 1 }), staleError), { kind: "loading" });
  assert.deepEqual(notePreviewView(request(), staleError), { kind: "error", message: "读取失败" });
});

test("notePreviewView：旧请求的加载与失败也不会落到新选择上", () => {
  const staleLoading: NoteDetailState = { phase: "loading", request: request() };
  const staleError: NoteDetailState = { phase: "error", request: request(), error: "读取失败" };
  assert.deepEqual(notePreviewView(request({ path: "notes/b.md" }), staleLoading), { kind: "loading" });
  assert.deepEqual(notePreviewView(request({ path: "notes/b.md" }), staleError), { kind: "loading" });
  assert.deepEqual(notePreviewView(request(), staleError), { kind: "error", message: "读取失败" });
});

test("transferRelationMeta：每种关系都有可见标签、说明与状态色调", () => {
  const relations: TransferRelation[] = ["new", "same", "package-ahead", "local-ahead", "diverged", "unknown"];
  for (const relation of relations) {
    const meta = transferRelationMeta(relation);
    assert.ok(meta.label.length > 0, `${relation} 缺少标签`);
    assert.ok(meta.detail.length > 0, `${relation} 缺少说明`);
    assert.ok(["ok", "dirty", "error", "off"].includes(meta.tone), `${relation} 色调非法`);
  }
  assert.equal(transferRelationMeta("diverged").tone, "error");
});

test("transferCapabilityLabel：能力与分类都能得到中文标签", () => {
  assert.equal(transferCapabilityLabel("chat_model"), "对话模型");
  assert.equal(transferCapabilityLabel("memory_model"), "记忆模型");
  assert.equal(transferCapabilityLabel("mcp"), "MCP 工具");
  assert.equal(transferCapabilityLabel("skill"), "Skill 知识");
  assert.equal(transferCapabilityLabel("voice"), "语音服务");
  assert.equal(transferCapabilityLabel("image"), "生图服务");
});

test("candidatesForBinding：按类别挑选本机资源与服务", () => {
  assert.deepEqual(candidatesForBinding(binding("chat_model", "model"), catalogs), [{ id: "model-1", name: "对话模型 A" }]);
  assert.deepEqual(candidatesForBinding(binding("mcp", "mcp"), catalogs), [{ id: "mcp-1", name: "MCP 工具 A" }]);
  assert.deepEqual(candidatesForBinding(binding("skill", "skill"), catalogs), [{ id: "skill-1", name: "Skill 知识 A" }]);
  assert.deepEqual(candidatesForBinding(binding("voice", "voice"), catalogs), [{ id: "voice-1", name: "语音服务 A" }]);
  assert.deepEqual(candidatesForBinding(binding("image", "image"), catalogs), [{ id: "image-1", name: "生图服务 A" }]);
});

test("canApplyTransfer：没有检查结果不放行", () => {
  assert.deepEqual(canApplyTransfer(null, null), { allowed: false, reason: "请先检查迁移内容。" });
});

test("canApplyTransfer：角色未停止时即使选了对话进度也不放行", () => {
  for (const localActivityState of ["active", "stopping"] as const) {
    const gate = canApplyTransfer(preview({ localActivityState, requiresChoice: true }), "package");
    assert.equal(gate.allowed, false);
    assert.equal(gate.reason, "请先停止角色活动后再导入。");
  }
});

test("canApplyTransfer：对话进度与本机不同且缺少选择时被拒", () => {
  const diverged = preview({ relation: "diverged", requiresChoice: true, localActivityState: "stopped" });
  assert.deepEqual(canApplyTransfer(diverged, null), { allowed: false, reason: "请选择要保留的对话进度。" });
});

test("canApplyTransfer：选择 package 或 local 后放行，一致时无需选择", () => {
  const diverged = preview({ relation: "diverged", requiresChoice: true, localActivityState: "stopped" });
  assert.equal(canApplyTransfer(diverged, "package").allowed, true);
  assert.equal(canApplyTransfer(diverged, "local").allowed, true);
  assert.equal(canApplyTransfer(preview({ relation: "same", localActivityState: "stopped" }), null).allowed, true);
});
