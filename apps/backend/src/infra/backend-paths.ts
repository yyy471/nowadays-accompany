import path from "node:path";

export const LOOPBACK_HOST = "127.0.0.1";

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
}

export function rolePaths(dataRoot: string, roleId: string): RolePaths {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(roleId)) {
    throw new Error(`INVALID_ROLE_ID:${roleId}`);
  }
  const roleDir = path.join(dataRoot, "roles", roleId);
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
  };
}
