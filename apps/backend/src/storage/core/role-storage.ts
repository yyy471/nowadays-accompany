import fs from "node:fs";
import type { RolePaths } from "../../infra/backend-paths.js";
import { CheckpointStore } from "../conversation/checkpoint-store.js";
import { RoleStore } from "../role/role-store.js";
import { bindStreamNotifications, type StreamNotificationPort } from "../conversation/stream-notification.js";

export type RoleStorageMode = "initialize" | "open";

export class RoleStorage {
  readonly paths: RolePaths;
  readonly business: RoleStore;
  private checkpointStore: CheckpointStore | undefined;

  get checkpoint(): CheckpointStore {
    if (this.closed) throw new Error("ROLE_STORAGE_CLOSED");
    return this.checkpointStore ??= new CheckpointStore(this.paths.executionDatabasePath, { create: false });
  }
  private closed = false;

  get isClosed(): boolean {
    return this.closed;
  }

  get isHealthy(): boolean {
    return (
      !this.closed &&
      this.business.db.open &&
      (this.checkpointStore === undefined || this.checkpointStore.db.open)
    );
  }

  constructor(paths: RolePaths, mode: RoleStorageMode = "initialize") {
    this.paths = paths;
    if (mode === "open") {
      assertExistingRolePaths(paths);
    } else {
      fs.mkdirSync(paths.workspaceDir, { recursive: true });
      fs.mkdirSync(paths.appearanceDir, { recursive: true });
      fs.mkdirSync(paths.voiceDir, { recursive: true });
      fs.mkdirSync(paths.sceneImageDir, { recursive: true });
      fs.mkdirSync(paths.attachmentsDir, { recursive: true });
    }
    const create = mode === "initialize";
    this.business = new RoleStore(paths.businessDatabasePath, { create });
    try {
      if (create) this.checkpointStore = new CheckpointStore(paths.executionDatabasePath, { create });
    } catch (error) {
      this.business.close();
      throw error;
    }
  }

  static openExisting(paths: RolePaths, notifications?: StreamNotificationPort): RoleStorage {
    const storage = new RoleStorage(paths, "open");
    if (notifications) bindStreamNotifications(storage.business.db, notifications);
    return storage;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.checkpointStore?.close();
    this.business.close();
  }
}

function assertExistingRolePaths(paths: RolePaths): void {
  assertPath(paths.roleDir, "directory", "role");
  assertPath(paths.workspaceDir, "directory", "workspace");
  assertPath(paths.businessDatabasePath, "file", "business");
  assertPath(paths.executionDatabasePath, "file", "execution");
}

function assertPath(
  target: string,
  kind: "file" | "directory",
  label: string,
): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(target);
  } catch {
    throw new Error(`ROLE_STORAGE_PATH_MISSING:${label}`);
  }
  const valid = kind === "file" ? stat.isFile() : stat.isDirectory();
  if (!valid) {
    throw new Error(`ROLE_STORAGE_PATH_INVALID:${label}`);
  }
}
