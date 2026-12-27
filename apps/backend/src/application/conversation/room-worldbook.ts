import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import type { RoomBackground } from "../../domain/room-turn.js";
import { roomWorldbookOption, roomWorldbookView, type RoomWorldbookOption, type RoomWorldbookRef } from "../../domain/room-worldbook.js";
import { matchSceneBackground, resolveSceneBackground, type ScenePlace } from "../../domain/scene-background.js";
import type { WorldbookRuntimeSnapshot, WorldbookSource } from "../../domain/worldbook.js";
import { isWorldbookRevisionCurrent, readWorldbookRuntime } from "../../storage/role/worldbook-store.js";
import type { RoleAccess } from "../role/role-access.js";
import { worldbookLookupTool } from "./agent-tools.js";
import { turnWorldbook } from "./turn-worldbook.js";

export { invalidateRoomWorldbook } from "../../storage/role/worldbook-activation-store.js";

type Access = Pick<RoleAccess, "withStore">;

/** 成员离线、删除或角色库不可用时不替换来源，也不阻塞其他席位的个人设定。 */
function readSource<T>(access: Access, roleId: string, read: (db: Database.Database) => T): T | undefined {
  try {
    return access.withStore(roleId, ({ business }) => read(business.db));
  } catch (error) {
    if (error instanceof AppError && ["ROLE_NOT_FOUND", "ROLE_NOT_READY", "STORAGE_ERROR"].includes(error.code)) return;
    throw error;
  }
}

export function listRoomWorldbooks(access: Access, roleIds: readonly string[]): RoomWorldbookOption[] {
  const options: RoomWorldbookOption[] = [];
  for (const roleId of new Set(roleIds)) {
    const snapshot = readSource(access, roleId, db => readWorldbookRuntime(db, roleId));
    if (!snapshot) continue;
    for (const book of snapshot.books) {
      const option = roomWorldbookOption(roleId, snapshot.revision, book);
      if (option) options.push(option);
    }
  }
  return options;
}

function selectedBook(access: Access, ref: RoomWorldbookRef, own?: WorldbookRuntimeSnapshot) {
  const data = own ?? readSource(access, ref.roleId, db => readWorldbookRuntime(db, ref.roleId));
  if (data?.revision !== ref.revision) return;
  return data.books.find(book => book.id === ref.bookId && book.enabled &&
    book.entries.some(entry => entry.enabled && entry.visibility === "known"));
}

export function validateRoomWorldbook(access: Access, roleIds: readonly string[], ref: RoomWorldbookRef | null): RoomWorldbookOption | null {
  if (!ref) return null;
  if (!roleIds.includes(ref.roleId)) {
    throw new AppError(400, "ROOM_WORLDBOOK_NOT_MEMBER", "只能选用房间成员的世界书。");
  }
  const book = selectedBook(access, ref);
  if (!book) throw new AppError(409, "ROOM_WORLDBOOK_UNAVAILABLE", "世界书已更新或不再可用，请重新选择。");
  return roomWorldbookOption(ref.roleId, ref.revision, book);
}

/** 仅复核已校验并保存的选择。编辑、删除、停用任一本书都会推进整库修订。 */
export function isRoomWorldbookCurrent(access: Access, ref: RoomWorldbookRef): boolean {
  return readSource(access, ref.roleId, db => isWorldbookRevisionCurrent(db, ref.roleId, ref.revision)) === true;
}

interface RoomWorldbookInput {
  access: Access;
  roleId: string;
  roomId: string;
  turnId: string;
  turnSeq: number;
  executionId: string;
  stageId?: string | null;
  channel: "scene" | "phone";
  sources: WorldbookSource[];
  sharedWorldbook?: RoomWorldbookRef | null;
}

export function roomTurnWorldbook(db: Database.Database, input: RoomWorldbookInput) {
  const { access, roleId, roomId, executionId, stageId, channel, sources, sharedWorldbook: ref = null } = input;
  const own = readWorldbookRuntime(db, roleId);
  const source = ref && selectedBook(access, ref, ref.roleId === roleId ? own : undefined);
  const { snapshot, sharedId } = roomWorldbookView(roleId, own, ref, source ?? undefined);
  // 无个人书的角色仍然可以使用共享书。修订 0 表示本次没有本席材料需要复核。
  const isCurrent = () => (!own.revision || isWorldbookRevisionCurrent(db, roleId, own.revision)) &&
    (!ref || !sharedId || ref.roleId === roleId || isRoomWorldbookCurrent(access, ref));
  const plan = turnWorldbook(db, roleId, executionId, snapshot, false, {
    scope: { kind: "room", id: roomId, turnId: input.turnId, turnSeq: input.turnSeq, channel, stageId: stageId ?? null },
    channel, sources, isCurrent,
  });
  // 工具目录随书库配置稳定，实际查阅始终复用本轮的条件、权限、渠道和整条预算。
  const hasKnown = snapshot.books.some(book => book.enabled && book.entries.some(entry =>
    entry.enabled && entry.visibility === "known" && (!entry.channels || entry.channels.includes(channel))));
  return {
    ...plan,
    lookupTool: hasKnown ? worldbookLookupTool({ roleId, executionId, revision: snapshot.revision }) : undefined,
    resolveBackground(place: ScenePlace): RoomBackground {
      const books = channel === "scene" && plan.access.isCurrent() ? plan.access.snapshot.books : [];
      const shared = sharedId && books.find(book => book.id === sharedId);
      if (shared && ref) {
        const { background, matched } = matchSceneBackground([shared], place);
        if (matched) return { ...background, roleId: ref.roleId, bookRevision: ref.revision };
      }
      return { ...resolveSceneBackground(books, place), roleId, bookRevision: own.revision };
    },
  };
}
