type Place={roleId:string;assetId?:string;category:'indoor'|'street'|'outdoor'|'cafe'|'neutral'};

export type Seat = {roleId:string; name:string; present:boolean; available:boolean; homeAssetId?:string|null; assetId:string|null};
export type Turn = {seq:number;turnId:string; revision:number; addressedTo?:string[]; speakerRoleId:string|null; name:string; content:string; seatSnapshot?:Seat; before?:{background?:Place|null}; scene?:{assetId:string;layer:'background'|'full_scene'}|null; assetId:string|null;
  kind:'role'|'user'|'narrator'; status:string; segments:{segmentId:string;text:string;voice?:string;kind?:string;otherSpeaker?:string;spriteMotion?:import('../types').SpriteMotion;assetId?:string;homeAssetId?:string;background?:Place}[]; sealed:boolean; deleted?:boolean};
export type RoomName = {roomId:string; name:string; metadataRevision:number};
export type Index = RoomName & {directorResourceId:string|null; directorModelName:string|null; unavailable?:string};
export type Page = {turns:Turn[]; nextBefore:number|null};
export type Snapshot = Index & Page & {version:number; baseVersion?:number; seats:Seat[]; used:number; pending:string|null; presented:string|null; waitReason:string|null};

export function mergeMetadata<T extends Index>(current: T, patch: RoomName | Index): T {
  if (patch.roomId !== current.roomId || patch.metadataRevision < current.metadataRevision) return current;
  const { name, metadataRevision } = patch;
  const director = 'directorResourceId' in patch
    ? { directorResourceId: patch.directorResourceId, directorModelName: patch.directorModelName } : {};
  return { ...current, name, metadataRevision, ...director };
}

// 演出和元数据独立推进。命令应答、断线重连和同版本改名允许乱序抵达。
export function mergeRoom(current: Snapshot | null, incoming: Snapshot): Snapshot | null {
  if (current && current.roomId !== incoming.roomId) return current;
  if (current && incoming.version < current.version) return mergeMetadata(current, incoming);
  let next = incoming;
  if (incoming.baseVersion !== undefined) {
    if (!current || current.version !== incoming.baseVersion) return current;
    const first = incoming.turns[0]?.seq ?? Infinity;
    const all = [...current.turns.filter(turn => turn.seq < first), ...incoming.turns];
    const turns = all.slice(-40);
    next = { ...incoming, turns, nextBefore: all.length > 40 ? turns[0]!.seq : current.nextBefore };
  }
  return current && current.metadataRevision > next.metadataRevision ? mergeMetadata(next, current) : next;
}
