type Place={roleId:string;assetId?:string;category:'indoor'|'street'|'outdoor'|'cafe'|'neutral'};

export type Seat = {roleId:string; name:string; present:boolean; available:boolean; homeAssetId?:string|null; assetId:string|null};
export type Turn = {seq:number;turnId:string; revision:number; addressedTo?:string[]; speakerRoleId:string|null; name:string; content:string; seatSnapshot?:Seat; before?:{background?:Place|null}; scene?:{assetId:string;layer:'background'|'full_scene'}|null; assetId:string|null;
  kind:'role'|'user'|'narrator'; status:string; segments:{segmentId:string;text:string;voice?:string;kind?:string;otherSpeaker?:string;spriteMotion?:import('../types').SpriteMotion;assetId?:string;homeAssetId?:string;background?:Place}[]; sealed:boolean; deleted?:boolean};
export type RoomName = {roomId:string; name:string; metadataRevision:number};
export type Index = RoomName & {directorResourceId:string|null; directorModelName:string|null; unavailable?:string};
export type Page = {turns:Turn[]; nextBefore:number|null};
export type Snapshot = Index & Page & {version:number; baseVersion?:number; seats:Seat[]; used:number; pending:string|null; presented:string|null; waitReason:string|null;
  mediaVersion?: number; imageJob?: {layer:'background'|'full_scene'; status:'queued'|'generating'|'failed'|'succeeded'|'discarded'} | null};

export type RoomMergeResult =
  | { kind: 'applied'; snapshot: Snapshot }
  | { kind: 'ignored' }
  | { kind: 'resync_required' };

export function mergeMetadata<T extends Index>(current: T, patch: RoomName | Index): T {
  if (patch.roomId !== current.roomId || patch.metadataRevision < current.metadataRevision) return current;
  const { name, metadataRevision } = patch;
  const director = 'directorResourceId' in patch
    ? { directorResourceId: patch.directorResourceId, directorModelName: patch.directorModelName } : {};
  return { ...current, name, metadataRevision, ...director };
}

// 演出和元数据独立推进。命令应答、断线重连和同版本改名允许乱序抵达。
export function mergeRoom(current: Snapshot | null, incoming: Snapshot): RoomMergeResult {
  if (current && current.roomId !== incoming.roomId) return { kind: 'ignored' };
  if (current && (incoming.version < current.version || (incoming.version === current.version &&
      (incoming.baseVersion !== undefined || (incoming.mediaVersion ?? 0) < (current.mediaVersion ?? 0))))) {
    return incoming.metadataRevision > current.metadataRevision
      ? { kind: 'applied', snapshot: mergeMetadata(current, incoming) } : { kind: 'ignored' };
  }
  let next = incoming;
  if (incoming.baseVersion !== undefined) {
    if (!current || current.version !== incoming.baseVersion || incoming.version !== incoming.baseVersion + 1 ||
        (incoming.mediaVersion ?? 0) !== (current.mediaVersion ?? 0)) return { kind: 'resync_required' };
    const first = incoming.turns[0]?.seq ?? Infinity;
    const all = [...current.turns.filter(turn => turn.seq < first), ...incoming.turns];
    const turns = all.slice(-40);
    next = { ...incoming, turns, nextBefore: all.length > 40 ? turns[0]!.seq : current.nextBefore };
  }
  return { kind: 'applied', snapshot: current && current.metadataRevision > next.metadataRevision ? mergeMetadata(next, current) : next };
}

/** 一次房间会话共用一个合并点。请求期间的新缺口提高目标版本，旧回包不得冲掉更新的流。 */
export function createRoomSync(options: {
  roomId: string;
  fetchSnapshot: (signal: AbortSignal) => Promise<Snapshot>;
  apply: (value: Snapshot) => void;
  onError: () => void;
}) {
  let current: Snapshot | null = null;
  let target = -1, failures = 0;
  let request: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  function commit(value: Snapshot) {
    current = value;
    if (value.version >= target) {
      clearTimeout(timer);
      timer = undefined;
      target = -1;
      failures = 0;
    }
    options.apply(value);
  }
  function receive(data: unknown) {
    const next = data as Snapshot;
    if (closed || next?.roomId !== options.roomId || !Number.isSafeInteger(next.version) ||
        !Number.isSafeInteger(next.metadataRevision) || !Array.isArray(next.seats) || !Array.isArray(next.turns) ||
        !next.turns.every(t => Number.isSafeInteger(t?.seq) && Array.isArray(t?.segments))) return;
    const result = mergeRoom(current, next);
    if (result.kind === 'applied') commit(result.snapshot);
    else if (result.kind === 'resync_required') {
      target = Math.max(target, next.version);
      void refresh();
    }
  }
  async function refresh() {
    if (closed || request || timer !== undefined || target < 0) return;
    request = new AbortController();
    try {
      const snapshot = await options.fetchSnapshot(request.signal);
      if (snapshot.baseVersion === undefined) receive(snapshot);
    } catch {
      if (!closed && target >= 0) options.onError();
    } finally {
      request = undefined;
      if (!closed && target >= 0) {
        timer = setTimeout(() => { timer = undefined; void refresh(); }, Math.min(15000, 500 * 2 ** failures++));
      }
    }
  }
  return {
    receive,
    metadata(info: RoomName | Index, seats?: Seat[]) {
      if (!closed && current && info.roomId === options.roomId && info.metadataRevision >= current.metadataRevision)
        commit({ ...mergeMetadata(current, info), ...(seats && { seats }) });
    },
    close() {
      closed = true;
      request?.abort();
      clearTimeout(timer);
    },
  };
}
