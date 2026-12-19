import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import {
  globalProfileSchema, roleProfileSchema, type GlobalProfile, type RoleProfile, type SaveGlobalProfile, type SaveRoleProfile,
} from "../../domain/user-profile.js";

// 用户自己的偏好归本机应用库，独立资料按角色隔离，避免随角色卡或角色迁移包一起导出。
const globalKey = "user-profile";
export const roleProfileKey = (roleId: string) => "user-profile:" + roleId;

interface ProfileStorage {
  db: Database.Database;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
}

export class UserProfileStore {
  constructor(private readonly storage: ProfileStorage) {}

  global(): GlobalProfile {
    const raw = this.storage.getMeta(globalKey);
    return raw === null ? { revision: 0, profile: { callName: "", persona: "" } }
      : globalProfileSchema.parse(JSON.parse(raw));
  }

  role(roleId: string): RoleProfile {
    const raw = this.storage.getMeta(roleProfileKey(roleId));
    return raw === null
      ? { revision: 0, source: "global", knowledge: "natural", profile: { callName: "", persona: "" } }
      : roleProfileSchema.parse(JSON.parse(raw));
  }

  saveGlobal(input: SaveGlobalProfile) {
    return this.save(globalKey, input.expectedRevision, () => this.global(), () =>
      globalProfileSchema.parse({ revision: input.expectedRevision + 1, profile: input.profile }));
  }

  saveRole(roleId: string, input: SaveRoleProfile) {
    const { expectedRevision, ...settings } = input;
    return this.save(roleProfileKey(roleId), expectedRevision, () => this.role(roleId), () =>
      roleProfileSchema.parse({ ...settings, revision: expectedRevision + 1 }));
  }

  private save<T extends GlobalProfile>(key: string, expected: number, read: () => T, next: () => T): T {
    return this.storage.db.transaction(() => {
      const { revision } = read();
      if (revision !== expected) {
        throw new AppError(409, "USER_PROFILE_REVISION_CONFLICT", "资料已在别处更新，请重新读取后再保存。", { revision });
      }
      const saved = next();
      this.storage.setMeta(key, JSON.stringify(saved));
      return saved;
    })();
  }
}
