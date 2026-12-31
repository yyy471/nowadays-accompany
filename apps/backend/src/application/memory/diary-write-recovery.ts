import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import type { DiaryDetail } from "../../domain/memory.js";
import { DiaryWriteJournalStore, type DiaryWrite, type PrepareDiaryWrite } from "../../storage/memory/diary-write-journal-store.js";
import { sha256 } from "../../storage/memory/evidence.js";
import { MemoryStore } from "../../storage/memory/memory-store.js";

function invalidPath(): never {
  throw new AppError(400, "DIARY_PATH_INVALID", "日记路径不在安全的工作空间内");
}

/** 日志和历史快照中的路径都不可信。逐级拒绝符号链接、目录联接和 Windows 驱动器路径。 */
export function safeWorkspacePath(workspaceDir: string, relativePath: string): string {
  const parts = relativePath.split("/");
  if (path.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath) ||
      parts.some(part => !part || /[\\:\0]|[. ]$/u.test(part))) invalidPath();
  const root = path.resolve(workspaceDir);
  const target = path.resolve(root, relativePath);
  if (!target.startsWith(root + path.sep) || !fs.lstatSync(root).isDirectory()) invalidPath();
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink() || (current === target ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) invalidPath();
  }
  return target;
}

export function readDiaryFile(target: string) {
  try {
    const data = fs.readFileSync(target);
    return { content: data.toString("utf8"), hash: createHash("sha256").update(data).digest("hex") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** 只核对本次将要交付的原件。外部改删或路径不再可信时撤下快照，不覆盖用户编辑。 */
export function diaryFileMatches(workspaceDir: string, relativePath: string, expectedHash: string, expectedBytes?: number) {
  try {
    const target = safeWorkspacePath(workspaceDir, relativePath);
    if (expectedBytes !== undefined && fs.lstatSync(target, { throwIfNoEntry: false })?.size !== expectedBytes) return false;
    return readDiaryFile(target)?.hash === expectedHash;
  } catch {
    return false;
  }
}

function conflict(): never {
  throw new AppError(409, "DIARY_WRITE_CONFLICT", "日记在写入期间发生了其他修改，已保留现有文件");
}

/** 强杀可能留下半个文件，只清理本次操作已写入的目标前缀。 */
function discardInterruptedTemp(temp: string, content: string): void {
  const stat = fs.lstatSync(temp, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > Buffer.byteLength(content) ||
      !fs.readFileSync(temp).equals(Buffer.from(content).subarray(0, stat.size))) invalidPath();
  fs.unlinkSync(temp);
}

function writeDiaryFileAtomic(workspaceDir: string, target: string, temp: string, row: DiaryWrite): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  safeWorkspacePath(workspaceDir, row.relativePath);
  const fd = fs.openSync(temp, "wx", 0o600);
  let published = false;
  try {
    try {
      fs.writeFileSync(fd, row.targetContent, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // 刷盘期间用户也可能保存文件。发布前再核对路径和原始字节，不能用旧读数覆盖新编辑。
    safeWorkspacePath(workspaceDir, row.relativePath);
    const hash = readDiaryFile(target)?.hash ?? null;
    if (hash === row.targetHash) return;
    if (hash !== row.previousHash) conflict();
    fs.renameSync(temp, target);
    published = true;
  } finally {
    if (!published) {
      safeWorkspacePath(workspaceDir, row.relativePath);
      fs.rmSync(temp, { force: true });
    }
  }
}

/** 前台写入和崩溃恢复都只发布已准备好的完整正文，绝不重新计算追加内容。 */
export class DiaryWriteRecovery {
  private readonly journal: DiaryWriteJournalStore;

  constructor(
    private readonly db: Database.Database,
    private readonly roleId: string,
    private readonly workspaceDir: () => string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.journal = new DiaryWriteJournalStore(db, roleId);
  }

  recoverPending(diaryId?: string) {
    const result = { completed: 0, conflict: 0, failed: 0 };
    let firstError: unknown;
    for (const pending of this.journal.listPending(diaryId)) {
      try {
        const row = this.journal.getByOperationId(pending.operationId);
        if (!row || (row.state !== "prepared" && row.state !== "file_committed")) continue;
        this.finish(row, false);
        result.completed++;
      } catch (error) {
        // 确定性冲突和坏路径已经隔离。暂时性 I/O 或数据库失败留待重试，继续处理同角色其他日记。
        const state = this.journal.getByOperationId(pending.operationId)?.state;
        if (state === "conflict" || state === "failed") result[state]++;
        else firstError ??= error;
      }
    }
    if (firstError) throw firstError;
    return result;
  }

  write(operationId: string, requestHash: string, prepare: () => Omit<PrepareDiaryWrite, "operationId">): DiaryDetail {
    // 已完成请求不再读取文件重算正文，重放旧追加也不会覆盖其后的合法修订。
    const existing = this.journal.getByOperationId(operationId);
    const row = existing ?? this.prepare(operationId, requestHash, prepare());
    if (row.metadata?.requestHash && row.metadata.requestHash !== requestHash) {
      throw new AppError(409, "DIARY_OPERATION_ID_CONFLICT", "同一操作编号的日记写入参数不一致");
    }
    if (row.state === "completed") return new MemoryStore(this.db).getDiary(this.roleId, row.diaryId);
    if (row.state === "conflict") conflict();
    if (row.state === "failed") throw new AppError(409, row.errorCode ?? "DIARY_WRITE_FAILED", "该次日记写入已失败");
    return this.finish(row, !existing);
  }

  private prepare(operationId: string, requestHash: string, input: Omit<PrepareDiaryWrite, "operationId">) {
    return this.journal.prepare({ ...input, operationId, metadata: { ...input.metadata, requestHash } });
  }

  private finish(row: DiaryWrite, fresh: boolean): DiaryDetail {
    const { operationId, diaryId, relativePath, targetHash, eventIds, metadata } = row;
    let targetContent = row.targetContent;
    // 普通记忆检索只查未决索引，确有待写操作才依赖工作空间。
    const workspaceDir = this.workspaceDir();
    const store = new MemoryStore(this.db);
    try {
      const target = safeWorkspacePath(workspaceDir, row.relativePath);
      if (!Array.isArray(eventIds) || !eventIds.every(id => typeof id === "string") || typeof metadata?.occurredAt !== "string" ||
          typeof metadata.experienceDate !== "string") {
        throw new AppError(500, "DIARY_JOURNAL_INVALID", "待恢复的日记写入记录损坏");
      }
      const snapshot = store.findDiarySnapshot(this.roleId, diaryId);
      if (relativePath !== (snapshot?.detail.relativePath ?? `diaries/${metadata.experienceDate}/${diaryId}.md`)) invalidPath();
      const file = readDiaryFile(target);
      const hash = file?.hash ?? null;
      // 已发布的文件可独立补齐快照，即使遗留日志中的临时正文已经清空。
      if (file?.hash === targetHash) targetContent = file.content;
      if (sha256(targetContent) !== targetHash) throw new AppError(500, "DIARY_JOURNAL_INVALID", "日记正文与目标哈希不符");
      const temp = path.join(path.dirname(target), `.nowadays-diary-${sha256(row.operationId)}.tmp`);
      if (!fresh) discardInterruptedTemp(temp, targetContent);
      if (snapshot && snapshot.contentHash !== targetHash &&
          (row.operationKind === "create" || (metadata.snapshotHash && snapshot.contentHash !== metadata.snapshotHash))) conflict();
      // 允许原本就缺文件的显式重写。准备之后才被删除的旧文件不能自动复活。
      if (hash !== targetHash && (hash !== row.previousHash || (hash === null && row.operationKind === "append"))) conflict();
      // 关联错误必须在发布文件之前暴露，事务内仍由日记存储按角色复核。
      for (const eventId of eventIds) store.getEvent(this.roleId, eventId);
      if (hash !== targetHash) writeDiaryFileAtomic(workspaceDir, target, temp, row);
    } catch (error) {
      const code = error instanceof AppError ? error.code : "DIARY_WRITE_FAILED";
      const now = this.now().toISOString();
      if (code === "DIARY_WRITE_CONFLICT") this.journal.markConflict(operationId, now);
      else if (fresh || code === "DIARY_PATH_INVALID" || code === "DIARY_JOURNAL_INVALID" || code === "MEMORY_EVENT_NOT_FOUND") {
        this.journal.markFailed(operationId, now, code);
      }
      throw error;
    }

    // 替换已生效。此后即使 SQLite 暂时不可用也保留可恢复记录，不能回写旧文件。
    const now = this.now().toISOString();
    if (readDiaryFile(safeWorkspacePath(workspaceDir, row.relativePath))?.hash !== targetHash) {
      this.journal.markConflict(operationId, now);
      conflict();
    }
    if (row.state === "prepared") this.journal.markFileCommitted(operationId, now);
    return this.db.transaction(() => {
      const existing = store.findDiarySnapshot(this.roleId, diaryId);
      const input = { roleId: this.roleId, diaryId, content: targetContent, contentHash: targetHash, eventIds, now: row.createdAt };
      if (!existing) {
        store.createDiary({ ...input, relativePath, occurredAt: metadata.occurredAt, experienceDate: metadata.experienceDate });
      } else if (existing.contentHash !== targetHash || existing.detail.content !== targetContent ||
          eventIds.some(id => !existing.detail.eventIds.includes(id)) ||
          store.getSearchDocument(this.roleId, "diary", diaryId)?.body !== targetContent) {
        store.updateDiarySnapshot(input);
      }
      this.journal.markCompleted(operationId, now);
      return store.getDiary(this.roleId, diaryId);
    })();
  }
}
