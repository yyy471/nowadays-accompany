import type { IncomingMessage } from "node:http";

export interface ToolOperations {
  taskOpen(): boolean;
  handle(route: string, body: unknown, check: () => void, onDispatch: () => void, signal?: AbortSignal): Promise<unknown>;
}

export interface LeasedTools extends ToolOperations {
  belongsTo(roleId: string, jobId: string, taskId: string, autonomous: boolean): boolean;
}

// 每次读取都重新鉴权。工具代理只能监听撤销，不能修改租约状态。
export interface ToolLeaseReader {
  resolveTool(request: IncomingMessage): {
    readonly tools: ToolOperations | undefined;
    readonly signal: AbortSignal;
  };
}
