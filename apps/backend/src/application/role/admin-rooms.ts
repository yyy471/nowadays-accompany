import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import { roomWorldbookRefSchema, type RoomWorldbookOption } from "../../domain/room-worldbook.js";
import type { GroupRooms } from "../conversation/group-rooms.js";
import { approval, delegatedTool } from "./admin-delegation.js";

type Rooms = Pick<GroupRooms, "list" | "view" | "worldbooks" | "create" | "rename" | "nominate" | "setWorldbook">;
type Room = ReturnType<Rooms["view"]>;
const roleId = z.string().trim().min(1).max(160);
const roomId = z.uuid();
const name = z.string().trim().min(1).max(100);
const expectedVersion = z.int().nonnegative();
const offset = z.int().nonnegative().default(0);
const schema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list"), offset }),
  z.strictObject({ action: z.literal("get"), roomId }),
  z.strictObject({ action: z.literal("worldbooks"), roomId, offset }),
  z.strictObject({ action: z.literal("create"), name, roleIds: z.array(roleId).min(1).max(32),
    channel: z.enum(["scene", "phone"]).default("scene"), premise: z.string().trim().max(2000).optional() }),
  z.strictObject({ action: z.literal("rename"), roomId, name, metadataRevision: expectedVersion }),
  z.strictObject({ action: z.literal("nominate"), roomId, roleId, expectedVersion }),
  z.strictObject({ action: z.literal("set_worldbook"), roomId, sharedWorldbook: roomWorldbookRefSchema.nullable(), expectedVersion }),
]);

const changed = () => new AppError(409, "ROOM_STATE_CHANGED", "房间状态已变化，请重新核对。");
const channelName = (channel: Room["channel"]) => channel === "phone" ? "群消息" : "现场";
const stagePolicy = {
  isolated: "群聊不推进主线阶段",
  allow_main_review: "群聊可向主线提交阶段变更建议，需人工复核",
  allow_main_auto_apply: "群聊可自动推进主线阶段",
} satisfies Record<Room["stageEvidencePolicy"], string>;
const label = (value: string) => JSON.stringify(value);
function page<T>(rows: T[], start: number) {
  const items = rows.slice(start, start + 15);
  return { items, total: rows.length, nextOffset: start + items.length < rows.length ? start + items.length : null };
}

function bookInfo({ roleId, bookId, revision, name, entryCount }: RoomWorldbookOption) {
  return { roleId, bookId, revision, name, entryCount };
}

function memberName(value: string) {
  const chars = Array.from(value);
  return chars.length > 32 ? chars.slice(0, 32).join("") + "…" : value;
}

// 群聊视图还包含原话、现场、私密账本和后台任务。直聊只能看到办理所需的公开状态。
function status(room: Room) {
  const { roomId, name, channel, metadataRevision, version, pending, ready, waitReason, sharedWorldbook } = room;
  return { roomId, name, channel, metadataRevision, version, pending, ready, waitReason,
    stageEvidencePolicy: room.stageEvidencePolicy, policyRevision: room.policyRevision,
    generating: room.turns.at(-1)?.status === "generating",
    sharedWorldbook: sharedWorldbook && { ...bookInfo(sharedWorldbook), stale: sharedWorldbook.stale },
    seats: room.seats.map(({ roleId, name, present, available, canSpeak, scenePresent, phonePresent }) =>
      ({ roleId, name: memberName(name), present, available, canSpeak, scenePresent, phonePresent })) };
}

export function createRoomsTool(rooms: Rooms, roleName: (id: string) => string, serviceSnapshot: (roleId: string) => unknown) {
  return delegatedTool({
    name: "app_rooms", schema, confirm: ["create", "rename", "nominate", "set_worldbook"],
    description: "list 查群，get 查成员和状态，不读取群消息。create 建隔离群，rename 用 metadataRevision。nominate 按当前渠道点名，set_worldbook 选 worldbooks 中的成员书（只传 roleId、bookId、revision），传 null 解绑。两者均用 get 的 version 作 expectedVersion。list 和 worldbooks 用 nextOffset 续页。写操作须先确认。",
    prepare(args) {
      if (args.action === "list") {
        return page(rooms.list().map(item => ({ roomId: item.roomId, name: item.name, metadataRevision: item.metadataRevision,
          unavailable: "unavailable" in item ? item.unavailable : null })), args.offset);
      }
      if (args.action === "create") {
        const { name, roleIds, channel, premise } = args;
        if (new Set(roleIds).size !== roleIds.length) throw new AppError(400, "ROOM_DUPLICATE_MEMBER", "群成员重复。");
        const members = roleIds.map(roleId => ({ roleId, name: roleName(roleId) }));
        const names = members.map(m => label(m.name) + "〔" + m.roleId.slice(0, 8) + "〕").join("、");
        return approval(`创建${channelName(channel)}群 ${label(name)}，成员 ${names}，${stagePolicy.isolated}` +
          (premise ? `，全群共享背景 ${label(premise)}` : "。"), { members, name, channel, premise },
          () => status(rooms.create(name, roleIds, null, "isolated", { channel, premise })));
      }
      const room = rooms.view(args.roomId);
      const view = status(room);
      const target = label(room.name) + "〔" + room.roomId.slice(0, 8) + "〕";
      if (args.action === "get") return view;
      if (args.action === "rename") {
        if (args.metadataRevision !== room.metadataRevision) throw changed();
        return approval(`将群 ${target} 改名为 ${label(args.name)}。`,
          { roomId: room.roomId, metadataRevision: room.metadataRevision, name: room.name },
          () => {
            // 改名服务本身不接收修订号，提交前再同步核对一次。
            if (rooms.view(room.roomId).metadataRevision !== args.metadataRevision) throw changed();
            const { roomId, name, metadataRevision } = rooms.rename(room.roomId, args.name);
            return { roomId, name, metadataRevision };
          });
      }
      const options = () => rooms.worldbooks(room.seats.map(s => s.roleId)).items.map(bookInfo);
      if (args.action === "worldbooks") return { version: room.version, ...page(options(), args.offset) };
      if (args.expectedVersion !== room.version || view.generating || room.pending) throw changed();
      if (args.action === "nominate") {
        const seat = room.seats.find(s => s.roleId === args.roleId);
        if (!seat?.canSpeak || !(room.channel === "phone" ? seat.phonePresent : seat.scenePresent)) throw changed();
        const last = room.turns.at(-1);
        const turnId = last?.turnId ?? null, revision = last?.revision ?? null;
        const policy = stagePolicy[room.stageEvidencePolicy] + `〔策略修订 ${room.policyRevision}〕`;
        const art = room.channel === "scene" ? "现场还可能自动绘影，向绘影服务发送群内内容、服饰参考图或已授权的世界书参考图，另行计费。" : "";
        return approval(`在群 ${target} 的${channelName(room.channel)}点名 ${label(seat.name)}〔${seat.roleId.slice(0, 8)}〕接话。${policy}。按发言时的群聊设置向模型发送群内内容，可能产生模型费用。${art}`,
          { view, turnId, revision, service: serviceSnapshot(seat.roleId) }, current => {
            const next = rooms.nominate(room.roomId, current.toolCallId ?? randomUUID(), seat.roleId, turnId, revision, room.channel);
            return { nominatedRoleId: seat.roleId, ...status(next) };
          });
      }
      if (room.ready) throw changed();
      const ref = args.sharedWorldbook;
      const book = ref && options().find(b => b.roleId === ref.roleId && b.bookId === ref.bookId && b.revision === ref.revision);
      if (ref && !book) throw new AppError(409, "ROOM_WORLDBOOK_UNAVAILABLE", "请重新选择成员当前可共享的世界书。");
      const previous = room.sharedWorldbook ? label(room.sharedWorldbook.name) : "";
      const summary = book
        ? `将 ${label(roleName(book.roleId))}〔${book.roleId.slice(0, 8)}〕的 ${label(book.name)}〔${label(book.bookId)}，修订 ${book.revision}，${book.entryCount} 条已知条目〕设为群 ${target} 的共享世界书，供全群使用${previous ? "，替换 " + previous : ""}。`
        : `解除群 ${target} 的共享世界书 ${previous} 绑定。`;
      return approval(summary, { view, book }, () => status(rooms.setWorldbook(room.roomId, ref, room.version)));
    },
  });
}
