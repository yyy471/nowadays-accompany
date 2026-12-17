import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { loadAgentTools } from "../../src/application/conversation/agent-tools.js";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { rolePaths } from "../../src/bootstrap/config.js";
import { DiaryWriteJournalStore, type PrepareDiaryWrite } from "../../src/storage/memory/diary-write-journal-store.js";
import { sha256 } from "../../src/storage/memory/evidence.js";
import { createFixture, seedEvent, withStorage, type Fixture } from "../fixtures/conversation-fixture.js";

const occurredAt = "2026-12-16T19:02:03.000Z";
const original = "旧稿纸飞机";
const addition = "雨夜去秋日车站。";
const operationId = "restart-operation";
type Kind = PrepareDiaryWrite["operationKind"];
const options = { disableMemoryRuntime: true, disablePresetAssistant: true, timeZone: "Asia/Shanghai" };

// 只在独立进程拦截真实的重命名系统调用。两个断点都处于已刷新临时文件、尚未提交快照的窗口。
// 不抛异常，不执行应用关闭逻辑，父进程随后用另一连接检查强杀现场。
const worker = `
  import fs from "node:fs";
  import path from "node:path";
  import { createBackendApp } from "./src/bootstrap/app.ts";
  import { parseBackendConfig } from "./src/bootstrap/config.ts";
  const [root, roleId, kind, phase, diaryId, request] = process.argv.slice(1);
  const input = JSON.parse(request);
  const app = createBackendApp(parseBackendConfig(["--app-root", root, "--port", "0"]), {
    disableMemoryRuntime: true, disablePresetAssistant: true, timeZone: "Asia/Shanghai",
  });
  const rename = fs.renameSync;
  const sync = fs.fsyncSync;
  let flushed;
  fs.fsyncSync = fd => { sync(fd); flushed = fs.fstatSync(fd, { bigint: true }).ino; };
  fs.renameSync = (from, to) => {
    if (!String(to).endsWith(".md")) return rename(from, to);
    const sameDir = path.dirname(from) === path.dirname(to);
    const synced = flushed === fs.statSync(from, { bigint: true }).ino;
    if (phase === "after") rename(from, to);
    app.roleAccess.withStore(roleId, ({ business: { db } }) => {
      const state = db.prepare("SELECT state FROM diary_write_journal WHERE operation_id=?").pluck().get(input.operationId);
      fs.writeSync(1, JSON.stringify({ node: process.versions.node, sameDir, synced, state, tx: db.inTransaction }));
    });
    process.kill(process.pid, "SIGKILL");
    process.exit(98);
  };
  if (kind === "create") app.services.memory.createDiary(roleId, input);
  else app.services.memory.updateDiary(roleId, diaryId, { ...input, mode: kind });
  process.exit(99);
`;

function event(f: Fixture, title: string) {
  return seedEvent(f, { title, content: title, summary: title, occurredAt }).eventId;
}

function ftsHits(db: Database.Database, text: string) {
  return db.prepare(`SELECT d.record_id FROM memory_search_fts
    JOIN memory_search_documents d ON d.document_id=memory_search_fts.rowid
    WHERE memory_search_fts MATCH ? AND d.record_type='diary'`).pluck().all(text);
}

async function crash(t: TestContext, kind: Kind, phase: "before" | "after") {
  const f = createFixture([]);
  t.after(() => f.close());
  const { app, roleId } = f;
  const previousIds = kind === "create" ? [] : [event(f, "出发")];
  const old = kind === "create" ? null : app.services.memory.createDiary(roleId, {
    content: original, eventIds: previousIds, occurredAt,
  });
  const input = { operationId, content: addition, eventIds: [event(f, "到站")], ...(old ? {} : { occurredAt }) };
  const expected = kind === "append" ? original + "\n\n" + addition : addition;
  await app.close();
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", worker,
    f.root, roleId, kind, phase, old?.diaryId ?? "", JSON.stringify(input)], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)), encoding: "utf8", windowsHide: true, timeout: 30_000,
  });
  assert.ifError(child.error);
  assert.ok(child.signal === "SIGKILL" || (process.platform === "win32" && child.status === 1), child.stderr + child.stdout);
  const { node, ...marker } = JSON.parse(child.stdout);
  assert.match(node, /^24\./);
  assert.deepEqual(marker, { sameDir: true, synced: true, state: "prepared", tx: false });
  const row = withStorage(f, ({ business: { db }, paths }) => {
    const pending = new DiaryWriteJournalStore(db, roleId).getByOperationId(operationId)!;
    assert.equal(pending.state, "prepared");
    assert.equal(pending.operationKind, kind);
    assert.equal(pending.targetContent, expected);
    assert.equal(pending.targetHash, sha256(expected));
    assert.equal(pending.previousHash, old ? sha256(original) : null);
    const file = path.join(paths.workspaceDir, pending.relativePath);
    assert.equal(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null, phase === "after" ? expected : old?.content ?? null);
    assert.equal(db.prepare("SELECT content FROM diaries").pluck().get(), old?.content);
    assert.deepEqual(db.prepare("SELECT event_id FROM diary_events").pluck().all(), previousIds);
    assert.deepEqual(ftsHits(db, "秋日车站"), []);
    return { ...pending, file };
  });
  return { f, row, input, expected, eventIds: [...previousIds, ...input.eventIds].sort() };
}

for (const kind of ["create", "append", "rewrite"] as const) {
  for (const phase of ["before", "after"] as const) {
    test(`Node 24 强杀 ${kind} · ${phase === "before" ? "prepared 后原子替换前" : "替换后提交前"}，启动补齐快照、关联、FTS 和精简回执`,
      { timeout: 45_000 }, async t => {
        const { f, row, input, expected, eventIds } = await crash(t, kind, phase);
        const { roleId } = f;
        for (let pass = 0; pass < 2; pass++) {
          const app = createBackendApp(f.app.config, options);
          try {
            // 先直查持久状态，避免由第一次业务读取代替启动恢复。
            app.roleAccess.withStore(roleId, ({ business: { db } }) => {
              const journal = new DiaryWriteJournalStore(db, roleId);
              assert.deepEqual(journal.listPending(), []);
              const receipt = journal.getByOperationId(operationId)!;
              assert.equal(receipt.state, "completed");
              assert.equal(receipt.targetContent, "");
              assert.equal(receipt.targetHash, sha256(expected));
              assert.equal(receipt.diaryId, row.diaryId);
              assert.equal(receipt.errorCode, null);
              assert.equal(fs.readFileSync(row.file, "utf8"), expected);
              assert.deepEqual(fs.readdirSync(path.dirname(row.file)), [path.basename(row.file)]);
              assert.deepEqual(db.prepare("SELECT diary_id,content,content_hash,occurred_at,experience_date FROM diaries").all(),
                [{ diary_id: row.diaryId, content: expected, content_hash: sha256(expected), occurred_at: occurredAt, experience_date: "2026-12-17" }]);
              assert.deepEqual(db.prepare("SELECT event_id FROM diary_events WHERE diary_id=? ORDER BY event_id").pluck().all(row.diaryId), eventIds);
              assert.deepEqual(db.prepare("SELECT body FROM memory_search_documents WHERE record_type='diary'").pluck().all(), [expected]);
              assert.deepEqual(ftsHits(db, "秋日车站"), [row.diaryId]);
              assert.deepEqual(ftsHits(db, "纸飞机"), kind === "append" ? [row.diaryId] : []);
              assert.deepEqual(db.pragma("foreign_key_check"), []);
            });
            const memory = app.services.memory;
            const replay = () => kind === "create" ? memory.createDiary(roleId, input)
              : memory.updateDiary(roleId, row.diaryId, { ...input, mode: kind });
            const detail = replay();
            assert.equal(detail.diaryId, row.diaryId);
            assert.equal(detail.content, expected);
            assert.deepEqual(replay(), detail);
            assert.equal(fs.readFileSync(row.file, "utf8"), expected);
          } finally { await app.close(); }
        }
      });
  }
}

test("替换后强杀再手改，启动记 DIARY_WRITE_CONFLICT，重放不覆盖第三种内容", { timeout: 45_000 }, async t => {
  const { f, row, input } = await crash(t, "append", "after");
  const manual = "用户手改\r\n保留空行与尾随空格。  \r\n";
  fs.writeFileSync(row.file, manual);
  const app = createBackendApp(f.app.config, options);
  try {
    app.roleAccess.withStore(f.roleId, ({ business: { db } }) => {
      assert.deepEqual(db.prepare("SELECT state,error_code FROM diary_write_journal WHERE operation_id=?").get(operationId),
        { state: "conflict", error_code: "DIARY_WRITE_CONFLICT" });
      assert.equal(db.prepare("SELECT content FROM diaries").pluck().get(), original);
      assert.deepEqual(ftsHits(db, "秋日车站"), []);
    });
    assert.throws(() => app.services.memory.updateDiary(f.roleId, row.diaryId, { ...input, mode: "append" }),
      { code: "DIARY_WRITE_CONFLICT" });
    assert.equal(app.services.memory.getDiary(f.roleId, row.diaryId).content, manual);
    assert.deepEqual(fs.readFileSync(row.file), Buffer.from(manual));
  } finally { await app.close(); }
});

test("日志路径被篡改为越界、绝对路径或目录联接时隔离坏记录，其他新建日记仍能补建目录", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const { app, roleId } = f;
  const { workspaceDir, roleDir } = rolePaths(app.config.dataRoot, roleId);
  const target = path.join(roleDir, "escape.md");
  const inside = path.join(workspaceDir, "absolute.md");
  const link = path.join(workspaceDir, "linked");
  fs.symlinkSync(roleDir, link, process.platform === "win32" ? "junction" : "dir");
  const invalid = ["../escape.md", "..\\escape.md", target, inside, "C:/escape.md", "linked/escape.md"];
  const valid = "diaries/2026-12-17/good.md";
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const journal = new DiaryWriteJournalStore(db, roleId);
    for (const [index, relativePath] of [...invalid, valid].entries()) {
      const diaryId = relativePath === valid ? "good" : `bad-${index}`;
      journal.prepare({
        operationId: diaryId, diaryId, operationKind: "create", relativePath: `diaries/2026-12-17/${diaryId}.md`,
        previousHash: null, targetHash: sha256(addition), targetContent: addition, eventIds: [],
        metadata: { occurredAt, experienceDate: "2026-12-17" }, createdAt: occurredAt,
      });
      db.prepare("UPDATE diary_write_journal SET relative_path=? WHERE operation_id=?").run(relativePath, diaryId);
    }
  });
  await app.close();
  const restarted = createBackendApp(app.config, options);
  try {
    restarted.roleAccess.withStore(roleId, ({ business: { db } }) => {
      assert.equal(db.prepare("SELECT count(*) FROM diary_write_journal WHERE state='failed' AND error_code='DIARY_PATH_INVALID'")
        .pluck().get(), invalid.length);
      assert.deepEqual(db.prepare("SELECT diary_id FROM diaries").pluck().all(), ["good"]);
    });
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(inside), false);
    assert.equal(fs.readFileSync(path.join(workspaceDir, valid), "utf8"), addition);
  } finally { await restarted.close(); }
});

test("提交末尾中断时快照、事件、FTS 一起回滚，原操作重试从 file_committed 恢复一次", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const { app, roleId } = f;
  const memory = app.services.memory;
  const diary = memory.createDiary(roleId, { content: original });
  const eventId = event(f, "秋雨");
  const input = { operationId, mode: "append" as const, content: addition, eventIds: [eventId] };
  const expected = original + "\n\n" + addition;
  app.roleAccess.withStore(roleId, ({ business: { db }, paths }) => {
    const journal = new DiaryWriteJournalStore(db, roleId);
    db.exec(`CREATE TEMP TRIGGER reject_receipt AFTER UPDATE ON diary_write_journal WHEN NEW.state='completed'
      BEGIN SELECT RAISE(ABORT, 'RECEIPT_REJECTED'); END`);
    assert.throws(() => memory.updateDiary(roleId, diary.diaryId, input), /RECEIPT_REJECTED/);
    assert.equal(fs.readFileSync(path.join(paths.workspaceDir, diary.relativePath), "utf8"), expected);
    assert.equal(journal.getByOperationId(operationId)?.state, "file_committed");
    assert.equal(db.prepare("SELECT content FROM diaries").pluck().get(), original);
    assert.equal(db.prepare("SELECT count(*) FROM diary_events").pluck().get(), 0);
    assert.deepEqual(ftsHits(db, "秋日车站"), []);
    db.exec("DROP TRIGGER reject_receipt");
    const replay = memory.updateDiary(roleId, diary.diaryId, input);
    assert.equal(replay.content, expected);
    assert.deepEqual(replay.eventIds, [eventId]);
    assert.deepEqual(ftsHits(db, "秋日车站"), [diary.diaryId]);
    assert.equal(journal.getByOperationId(operationId)?.targetContent, "");
    assert.deepEqual(memory.updateDiary(roleId, diary.diaryId, input), replay);
    assert.throws(() => memory.updateDiary(roleId, diary.diaryId, { ...input, content: "另一笔" }), { code: "DIARY_OPERATION_ID_CONFLICT" });
    // 两侧都达到目标时只能收口，不能再改更新时间、触发索引更新或追加一次。
    db.prepare(`UPDATE diary_write_journal SET state='file_committed',event_ids_json=? WHERE operation_id=?`)
      .run(JSON.stringify([eventId]), operationId);
    db.exec("CREATE TEMP TRIGGER no_second_write BEFORE UPDATE ON diaries BEGIN SELECT RAISE(ABORT, 'SECOND_WRITE'); END");
    assert.deepEqual(memory.recoverPendingDiaries(roleId), { completed: 1, conflict: 0, failed: 0 });
    assert.equal(journal.getByOperationId(operationId)?.targetContent, "");
    assert.deepEqual(memory.getDiary(roleId, diary.diaryId), replay);
  });
});

test("相同正文仍补齐事件，发布前关联错误记 failed，释放未决写入名额", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const { app, roleId } = f;
  const memory = app.services.memory;
  const diary = memory.createDiary(roleId, { content: original });
  assert.throws(() => memory.updateDiary(roleId, diary.diaryId, {
    operationId, mode: "rewrite", content: "不能落盘", eventIds: [randomUUID()],
  }), { code: "MEMORY_EVENT_NOT_FOUND" });
  app.roleAccess.withStore(roleId, ({ business: { db }, paths }) => {
    const journal = new DiaryWriteJournalStore(db, roleId);
    assert.equal(journal.getByOperationId(operationId)?.state, "failed");
    assert.deepEqual(journal.listPending(), []);
    assert.equal(fs.readFileSync(path.join(paths.workspaceDir, diary.relativePath), "utf8"), original);
  });
  const eventId = event(f, "同文补记");
  const result = memory.updateDiary(roleId, diary.diaryId, { mode: "rewrite", content: original, eventIds: [eventId, eventId] });
  assert.deepEqual(result.eventIds, [eventId]);
});

test("检索前修复已落盘但缺索引的日记，损坏的待写正文不会被发布", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const { app, roleId } = f;
  const memory = app.services.memory;
  const diary = memory.createDiary(roleId, { content: original });
  app.roleAccess.withStore(roleId, ({ business: { db }, paths }) => {
    const journal = new DiaryWriteJournalStore(db, roleId);
    const input: PrepareDiaryWrite = {
      operationId, diaryId: diary.diaryId, operationKind: "rewrite", relativePath: diary.relativePath,
      previousHash: sha256(original), targetHash: sha256(addition), targetContent: "已被篡改", eventIds: [],
      metadata: { occurredAt: diary.occurredAt, experienceDate: diary.experienceDate }, createdAt: diary.createdAt,
    };
    journal.prepare(input);
    assert.equal(memory.recoverPendingDiaries(roleId).failed, 1);
    assert.equal(journal.getByOperationId(operationId)?.errorCode, "DIARY_JOURNAL_INVALID");
    assert.equal(fs.readFileSync(path.join(paths.workspaceDir, diary.relativePath), "utf8"), original);
    db.prepare("DELETE FROM memory_search_documents WHERE record_type='diary' AND record_id=?").run(diary.diaryId);
    assert.deepEqual(ftsHits(db, "纸飞机"), []);
    journal.prepare({ ...input, operationId: "fix-index", targetHash: sha256(original), targetContent: original });
    journal.markFileCommitted("fix-index", diary.createdAt);
    const result = memory.search(roleId, { query: "纸飞机", types: ["diary"] });
    assert.deepEqual(result.items.map(item => item.id), [diary.diaryId]);
    assert.deepEqual(ftsHits(db, "纸飞机"), [diary.diaryId]);
    assert.equal(journal.getByOperationId("fix-index")?.state, "completed");
  });
});

test("角色工具重放沿用宿主调用号，创建与追加各一次，忽略模型自行提供的操作号", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const catalog = await loadAgentTools({
    appStore: app.appStore, roleId, roleAccess: app.roleAccess, memory: app.services.memory,
    appRoot: app.config.appRoot, workspaceDir: rolePaths(app.config.dataRoot, roleId).workspaceDir,
  });
  try {
    const write = catalog.tools.find(tool => tool.name === "memory_write")!;
    const context = { roleId, windowId, executionId: randomUUID(), taskId: randomUUID(), signal: new AbortController().signal };
    const create = () => write.execute({ action: "diary", content: original, operationId: "untrusted" },
      { ...context, toolCallId: "create-call" });
    const first = await create();
    assert.equal(first.status, "success");
    assert.deepEqual(await create(), first);
    const [diary] = app.services.memory.listDiaries(roleId);
    const append = () => write.execute({
      action: "diary", diaryId: diary!.diaryId, mode: "append", content: addition, operationId: "untrusted",
    }, { ...context, internalStepKey: "tool:execution:2:0:memory_write" });
    const result = await append();
    assert.equal(result.status, "success");
    assert.deepEqual(await append(), result);
    assert.equal(app.services.memory.listDiaries(roleId).length, 1);
    assert.equal(app.services.memory.getDiary(roleId, diary!.diaryId).content, original + "\n\n" + addition);
    app.roleAccess.withStore(roleId, ({ business: { db } }) => {
      assert.deepEqual(db.prepare("SELECT operation_id FROM diary_write_journal ORDER BY operation_id").pluck().all(),
        ["diary:create-call", "diary:tool:execution:2:0:memory_write"]);
    });
  } finally { await catalog.close(); }
});
