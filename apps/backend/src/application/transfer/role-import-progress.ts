import { AppError } from "../../domain/errors.js";

export type ImportProgress = {
  phase: "queued" | "checking" | "staging" | "committing";
  done: number;
  total: number;
  file?: string;
};

/** 进度查询和停止请求绕开串行写队列。进入同步事务后以实际提交结果为准。 */
export class ImportOperation {
  private cancelled = false;
  progress: ImportProgress = { phase: "queued", done: 0, total: 0 };

  cancel() {
    if (this.progress.phase !== "committing") this.cancelled = true;
  }

  check() {
    if (this.cancelled) throw new AppError(409, "ROLE_MODULE_IMPORT_CANCELLED", "已停止本次导入");
  }

  update(progress: ImportProgress) {
    this.check();
    this.progress = progress;
  }
}

export class ImportOperations {
  private readonly active = new Map<string, ImportOperation>();

  async run<T>(id: string | undefined, action: (task: ImportOperation) => Promise<T>): Promise<T> {
    const task = new ImportOperation();
    if (!id) return action(task);
    if (this.active.has(id)) throw new AppError(409, "ROLE_IMPORT_OPERATION_BUSY", "此操作正在执行");
    this.active.set(id, task);
    try { return await action(task); } finally { this.active.delete(id); }
  }

  status(id: string, cancel = false) {
    const task = this.active.get(id);
    if (cancel) task?.cancel();
    return task?.progress ?? null;
  }
}
