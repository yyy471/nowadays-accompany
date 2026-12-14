import path from "node:path";

export const LOOPBACK_HOST = "127.0.0.1";

/** 角色根目录下的本机运行态。禁止作为角色材料或时间线文件交换。 */
const runtimeDirs = { browser: "browser", toolImages: "tool-images" } as const;

export function isRoleRuntimePath(relative: string): boolean {
  const root = relative.split(/[\\/]/, 1)[0]!.toLowerCase();
  return Object.values(runtimeDirs).some(name => name === root);
}

export interface BackendConfig {
  appRoot: string;
  dataRoot: string;
  appDatabasePath: string;
  presetAssetsDir: string;
  port: number;
  host: typeof LOOPBACK_HOST;
  watchStdin: boolean;
  hostToken?: string;
  masterKey?: string;
  allowedOrigins?: string[];
  allowUnauthenticated?: boolean;
  warnFallbackMasterKey?: boolean;
}

export interface RolePaths {
  roleId: string;
  roleDir: string;
  businessDatabasePath: string;
  executionDatabasePath: string;
  workspaceDir: string;
  appearanceDir: string;
  voiceDir: string;
  sceneImageDir: string;
  /** 对话附件与角色交付文件（DL-232）；按需创建，旧角色目录可以暂时没有。 */
  attachmentsDir: string;
  browserDir: string;
  toolImagesDir: string;
}

export function rolePaths(dataRoot: string, roleId: string): RolePaths {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(roleId)) {
    throw new Error(`INVALID_ROLE_ID:${roleId}`);
  }
  return pathsInRoleDirectory(path.join(dataRoot, "roles", roleId), roleId);
}

/** 正式目录与迁移暂存目录使用同一份布局，运行态目录仅按需创建。 */
export function pathsInRoleDirectory(roleDir: string, roleId: string): RolePaths {
  return {
    roleId,
    roleDir,
    businessDatabasePath: path.join(roleDir, "business.sqlite"),
    executionDatabasePath: path.join(roleDir, "execution.sqlite"),
    workspaceDir: path.join(roleDir, "workspace"),
    appearanceDir: path.join(roleDir, "appearance"),
    voiceDir: path.join(roleDir, "voice"),
    sceneImageDir: path.join(roleDir, "scene-images"),
    attachmentsDir: path.join(roleDir, "attachments"),
    browserDir: path.join(roleDir, runtimeDirs.browser),
    toolImagesDir: path.join(roleDir, runtimeDirs.toolImages),
  };
}
