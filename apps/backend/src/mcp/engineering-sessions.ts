import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

export type EngineeringSession = {
  roleId: string; taskId: string; key: string; sessionDir: string; sessionCwd: string; sessionId?: string;
};
type IdleSession = EngineeringSession & { timer: NodeJS.Timeout };

export function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// 原生会话仅在本机内存登记。取走即独占，另一分支或进程重启后从冻结草稿继续。
export class EngineeringSessions {
  private idle = new Map<string, IdleSession>();
  take(roleId: string, taskId: string, key: string, source?: { jobId: string }) {
    const old = source && this.idle.get(source.jobId);
    if (source && old && old.roleId === roleId && old.taskId === taskId && old.key === key) {
      this.idle.delete(source.jobId);
      clearTimeout(old.timer);
      try {
        if (fs.realpathSync.native(old.sessionDir) === old.sessionDir &&
            fs.realpathSync.native(old.sessionCwd) === old.sessionCwd && !fs.readdirSync(old.sessionCwd).length) return old;
      } catch { /* 会话已被清理，改用本轮冻结输入。 */ }
      this.discard(old);
    }
    const sessionDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-engineering-session-")));
    const sessionCwd = path.join(sessionDir, "work");
    fs.mkdirSync(sessionCwd);
    return { roleId, taskId, key, sessionDir, sessionCwd } as EngineeringSession;
  }
  release(jobId: string, session: EngineeringSession, sessionId?: string) {
    if (!sessionId) return this.discard(session);
    const timer = setTimeout(() => this.drop(jobId), 15 * 60_000).unref();
    this.idle.set(jobId, { ...session, sessionId, timer });
  }
  discard(session: EngineeringSession) {
    // 仅处理本实例创建的私有目录，禁止续接引用成为任意文件操作。
    const root = session.sessionDir;
    if (path.dirname(root) !== fs.realpathSync.native(os.tmpdir()) ||
        !path.basename(root).startsWith("nowadays-engineering-session-")) return;
    fs.rm(root, { recursive: true, force: true, maxRetries: 3 }, error => {
      if (error) console.warn("ENGINEERING_SESSION_CLEANUP_FAILED", error.code);
    });
  }
  private drop(jobId: string) {
    const session = this.idle.get(jobId);
    if (!session) return;
    this.idle.delete(jobId);
    clearTimeout(session.timer);
    this.discard(session);
  }
  stop(roleId?: string, taskId?: string) {
    for (const [id, session] of this.idle) {
      if ((!roleId || session.roleId === roleId) && (!taskId || session.taskId === taskId)) this.drop(id);
    }
  }
}
