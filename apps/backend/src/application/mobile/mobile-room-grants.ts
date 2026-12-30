import { randomUUID } from "node:crypto";
import { AppError } from "../../domain/errors.js";
import type { MobileBinding, MobileGrant } from "../../domain/mobile.js";
import type { MobileRoomPermission, MobileRoomSelection } from "../../domain/mobile-link.js";
import type { MobileRoomScope } from "../../domain/room-turn.js";
import type { GroupRooms } from "../conversation/group-rooms.js";

export type GroupGrant = Extract<MobileGrant, { kind: "group" }>;
export const roomDenied = () => new AppError(403, "MOBILE_ROOM_DENIED", "没有此项群聊权限");
export const roomChanged = () => new AppError(409, "MOBILE_ROOM_CHANGED", "群聊状态已变化，请刷新后再操作");

export function roomScope(binding: MobileBinding, grant: GroupGrant, action: MobileRoomScope["action"]): MobileRoomScope {
  return { hostId: binding.hostId, deviceId: binding.deviceId, chatId: grant.chatId, roomId: grant.roomId,
    fromSequence: grant.fromSequence, scopeVersion: binding.scopeVersion, action,
    ...(grant.audienceVersion && { audienceVersion: grant.audienceVersion }) };
}
export function permits(grant: GroupGrant, action: MobileRoomScope["action"]) {
  return action === "send" ? grant.canSend : action === "nominate" ? grant.canNominate === true : grant.canContinue === true;
}

export class MobileRoomGrants {
  constructor(protected readonly rooms: GroupRooms) {}

  private roster(id: string) {
    const store = this.rooms.mobileStore(id);
    const state = store.read();
    const seats = state.seats.map(s => ({ roleId: s.roleId, name: s.name,
      phonePresent: s.present && this.rooms.mobileMemberExists(s.roleId) &&
        (state.channelOnly?.[s.roleId] ?? "phone") === "phone" }));
    if (new Set(seats.map(s => s.roleId)).size !== seats.length) throw roomChanged();
    return { title: store.info.name, generation: store.info.createdAt, seats, store };
  }

  list() {
    return this.rooms.list().flatMap(({ roomId }) => {
      try {
        const { title, seats } = this.roster(roomId);
        // 仅供电脑上的授权设置确认当前手机名单，设备协议仍按已授权 memberId 独立投影。
        const memberNames = seats.filter(s => s.phonePresent).map(s => s.name);
        return memberNames.length ? [{ roomId, title, memberCount: memberNames.length, memberNames }] : [];
      } catch { return []; }
    });
  }

  select(permission: MobileRoomPermission): MobileRoomSelection {
    const { title, generation, seats } = this.roster(permission.roomId);
    if (!seats.some(s => s.phonePresent)) throw roomChanged();
    return { ...permission, title, generation, roster: JSON.stringify(seats) };
  }

  grant(selection: MobileRoomSelection, includeHistory: boolean): GroupGrant {
    const { roomId, canSend, canNominate, canContinue } = selection;
    const { title, generation, seats, store } = this.roster(roomId);
    if (selection.title !== title || generation !== selection.generation || selection.roster !== JSON.stringify(seats)) throw roomChanged();
    return { kind: "group", roomId, title, canSend, canNominate, canContinue, chatId: randomUUID(),
      generation, includeHistory, audienceVersion: randomUUID(), name: title,
      fromSequence: includeHistory ? 1 : (store.latest()?.seq ?? 0) + 1,
      seats: seats.map(seat => ({ ...seat, memberId: randomUUID() })) };
  }

  refresh(grant: GroupGrant) {
    const { title, generation, seats } = this.roster(grant.roomId);
    // 旧目录被替换或出现从未批准的新角色时重新授权。既有成员的在场状态可由桌面自由调整。
    if (grant.generation !== generation || grant.seats.length !== seats.length ||
        seats.some((s, i) => grant.seats[i]?.roleId !== s.roleId)) return null;
    if (title === grant.name && seats.every((s, i) =>
        s.phonePresent === grant.seats[i]!.phonePresent && s.name === grant.seats[i]!.name)) return grant;
    return { ...grant, name: title, title: title === grant.name ? grant.title : title, audienceVersion: randomUUID(),
      seats: seats.map((s, i) => ({ ...s, memberId: grant.seats[i]!.memberId })) };
  }

  bind(check: (scope: MobileRoomScope) => boolean) {
    this.rooms.setMobileAuthority(check);
  }

  authorized(binding: MobileBinding, scope: MobileRoomScope) {
    const grant = binding.grants.find(g => g.kind === "group" && g.chatId === scope.chatId);
    return !!grant && grant.kind === "group" && binding.active &&
      scope.hostId === binding.hostId && scope.deviceId === binding.deviceId &&
      scope.roomId === grant.roomId && scope.fromSequence === grant.fromSequence &&
      !!scope.audienceVersion && scope.audienceVersion === grant.audienceVersion &&
      permits(grant, scope.action) && this.refresh(grant) === grant;
  }
}
