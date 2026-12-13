import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { BackendConfig } from "../../infra/backend-paths.js";
import { checkedInstallEntry } from "../../storage/core/installation-lock.js";
import { BUSINESS_SCHEMA_VERSION, openBusinessDatabase } from "../../storage/core/schema.js";
import { assertRegularPath } from "./role-transfer-files.js";

/** 旧库先迁移隔离副本，导出仅在副本上补齐表和列。 */
export function withReadableTransferSource<T>(
  config: BackendConfig, roleId: string, action: (db: Database.Database) => T,
): T {
  const sourcePath = assertRegularPath(config.appRoot, `data/roles/${roleId}/business.sqlite`, false);
  for (const suffix of ["-journal", "-wal", "-shm"]) checkedInstallEntry(sourcePath + suffix, "file");
  const source = new Database(sourcePath, { readonly: true, fileMustExist: true });
  let working = source;
  let tempDir: string | undefined;
  try {
    const version = Number(source.pragma("user_version", { simple: true }));
    if (version < 1 || version > BUSINESS_SCHEMA_VERSION) throw new Error("ROLE_TRANSFER_SOURCE_VERSION_UNSUPPORTED");
    if (version < BUSINESS_SCHEMA_VERSION) {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-transfer-"));
      const copy = path.join(tempDir, "business.sqlite");
      source.prepare("VACUUM INTO ?").run(copy);
      working = openBusinessDatabase(copy, { create: false }).db;
    }
    return action(working);
  } finally {
    if (working !== source) working.close();
    source.close();
    if (tempDir !== undefined) fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
