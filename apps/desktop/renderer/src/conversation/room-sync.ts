import type { PresentEntry, SceneTimeAndScene } from './api-types';

export type RoomChannel = 'scene' | 'phone';
export type AudienceView = {
  channel: RoomChannel; zoneId?: string; zoneLabel: string;
  listenerIds: string[]; addressedIds: string[]; speakableIds: string[];
  audienceEpoch: number; audienceKey?: string; originKind: 'desktop' | 'restricted_mobile'; isHistorical: boolean;
};
export type RoomSpace = {
  generation: number; revision: number; focusZoneId: string; assignments: Record<string, string>;
  zones: { zoneId: string; name: string }[];
};
export type WorldbookRef = { roleId: string; bookId: string; revision: number };
export type WorldbookOption = WorldbookRef & { name: string; entryCount: number };
type Ledger = {
  timeAndScene: SceneTimeAndScene;
  positions: Omit<PresentEntry, 'subtext'>[];
  spatialRelations: string;
};
type Place={roleId:string;location?:string;assetId?:string;category:'indoor'|'street'|'outdoor'|'cafe'|'neutral'};

export type PublicPosition = { publicRole: string; publicInterest: string; visibleStyle: string };
export type Seat = {
  sceneJoined?: boolean;
  publicPosition?: Partial<PublicPosition>;
  roleId: string; name: string; present: boolean; scenePresent?: boolean; phonePresent?: boolean;
  available: boolean; canSpeak?: boolean; outfitId?: string | null; homeAssetId?: string | null; assetId: string | null;
};
export type Turn = {seq:number;turnId:string; revision:number; addressedTo?:string[]; speakerRoleId:string|null; name:string; content:string; seatSnapshot?:Seat; before?:{background?:Place|null; cast?: Pick<Seat, 'roleId' | 'name'>[]}; scene?:{assetId:string;layer:'background'|'full_scene'}|null; assetId:string|null;
  audience?: AudienceView; witnesses?: string[];
  channel?: RoomChannel; replyToTurnId?: string | null; replyToRevision?: number; createdAt?: string;
  boundary?: { declaredPlace?: boolean }; afterLedger?: Ledger;
  kind:'role'|'user'|'narrator'; status:string; segments:{segmentId:string;text:string;voice?:string;kind?:string;otherSpeaker?:string;spriteMotion?:import('../types').SpriteMotion;assetId?:string;outfitId?:string;homeAssetId?:string;background?:Place}[]; sealed:boolean; deleted?:boolean};
export type RoomName = {roomId:string; name:string; metadataRevision:number; avatarId?:string|null};
export type RoomSummary = {
  members: Pick<Seat, 'roleId' | 'name' | 'assetId'>[];
  premise?: string; channel: RoomChannel; activityAt: string; preview: string; unread: boolean;
};
export type Index = RoomName & {directorResourceId:string|null; directorModelName:string|null; unavailable?:string; summary?:RoomSummary; createdAt?:string};
export type Page = {turns:Turn[]; nextBefore:number|null};
export type Snapshot = Index & Page & {version:number; baseVersion?:number; seats:Seat[]; used:number; pending:string|null; presented:string|null; waitReason:string|null;
  audiences?: Record<RoomChannel, AudienceView>; pendingAudience?: AudienceView | null; spatialState?: RoomSpace;
  ready?: boolean; channel?: RoomChannel; pendingChannel?: RoomChannel | null; premise?: string; ledger?: Ledger;
  sharedWorldbook?: (WorldbookOption & { stale: boolean }) | null;
  mediaVersion?: number; imageJob?: {layer:'background'|'full_scene'; status:'queued'|'generating'|'failed'|'succeeded'|'discarded'} | null};

/** 现场只保留最近一页。回看时接上新快照重叠的部分，保留向前翻过的记录和游标。 */
export function mergeRoomHistory(history: Page, latest: Page): Page {
  if (history.turns === latest.turns) return history;
  if (latest.nextBefore === null) return latest;
  const start = history.turns.findIndex(turn => turn.seq === latest.nextBefore);
  // 断线太久、两页没有重叠时，从新游标重新分页，避免把不连续的两段当作完整记录。
  if (start <= 0) return latest;
  return { turns: history.turns.slice(0, start).concat(latest.turns), nextBefore: history.nextBefore };
}

export type RoomMergeResult =
  | { kind: 'applied'; snapshot: Snapshot }
  | { kind: 'ignored' }
  | { kind: 'resync_required' };

export function mergeMetadata<T extends Index>(current: T, patch: RoomName | Index): T {
  if (patch.roomId !== current.roomId || patch.metadataRevision < current.metadataRevision) return current;
  const { name, metadataRevision } = patch;
  const director = 'directorResourceId' in patch
    ? { directorResourceId: patch.directorResourceId, directorModelName: patch.directorModelName } : {};
  return { ...current, name, metadataRevision, ...director, ...('avatarId' in patch && { avatarId: patch.avatarId }) };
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
    refresh() {
      target = Math.max(target, current?.version ?? 0);
      return refresh();
    },
    metadata(info: (RoomName | Index) & Partial<Pick<Snapshot, 'version' | 'audiences' | 'pendingAudience' | 'spatialState'>>,
      seats?: Seat[], book?: Snapshot['sharedWorldbook']) {
      if (closed || !current || info.roomId !== options.roomId || info.metadataRevision < current.metadataRevision) return;
      // 房间改名与对话独立推进。旧名单不能覆盖刚生效的到场范围。
      if (info.version !== undefined && info.version !== current.version) {
        if (info.metadataRevision > current.metadataRevision) commit(mergeMetadata(current, info));
        if (Number.isSafeInteger(info.version) && info.version > current.version) {
          target = Math.max(target, info.version);
          void refresh();
        }
        return;
      }
      const previous = current.sharedWorldbook;
      // 角色资料变动会发同版本元数据。它只更新当前书的有效性，绝不能把刚换下的书写回。
      const same = book && previous && book.roleId === previous.roleId && book.bookId === previous.bookId && book.revision === previous.revision;
      commit({ ...mergeMetadata(current, info), ...(seats && { seats }), ...(same && { sharedWorldbook: book }),
        ...(info.audiences && { audiences: info.audiences }),
        ...(info.spatialState && { spatialState: info.spatialState }),
        ...(info.pendingAudience !== undefined && { pendingAudience: info.pendingAudience }) });
    },
    close() {
      closed = true;
      request?.abort();
      clearTimeout(timer);
    },
  };
}
