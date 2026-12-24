import type { ServiceKind } from './ServiceParts';

export type CatalogViewMode = 'list' | 'detail';

export interface CatalogListSnapshot {
  search: string;
  scrollTop: number;
  lastSelectedId: string;
}

export interface PendingServiceTarget {
  key: number;
  kind: ServiceKind;
  id: string;
}

export interface MissingServiceNotice {
  kind: ServiceKind;
  id: string;
  message: string;
}

export interface WorkbenchCatalogState {
  mode: CatalogViewMode;
  selectedId: string;
  lists: Partial<Record<ServiceKind, CatalogListSnapshot>>;
  pendingTarget: PendingServiceTarget | null;
  missingNotice: MissingServiceNotice | null;
  /** 返回清单时等待恢复滚动与焦点的目标（仅一次性消费）。 */
  pendingRestore: { kind: ServiceKind; focusId: string; scrollTop: number; fallbackToAdd: boolean } | null;
}

export const MISSING_SERVICE_MESSAGE = '该服务已不存在';

export const ALL_SERVICES_LABEL: Record<ServiceKind, string> = {
  model: '全部服务',
  voice: '全部服务',
  image: '全部服务',
  mcp: '全部 MCP',
  skill: '全部技能',
};

export function createInitialWorkbenchCatalogState(): WorkbenchCatalogState {
  return {
    mode: 'list',
    selectedId: '',
    lists: {},
    pendingTarget: null,
    missingNotice: null,
    pendingRestore: null,
  };
}

export function getListSnapshot(state: WorkbenchCatalogState, kind: ServiceKind): CatalogListSnapshot {
  return state.lists[kind] ?? { search: '', scrollTop: 0, lastSelectedId: '' };
}

export function updateListSearch(state: WorkbenchCatalogState, kind: ServiceKind, search: string): WorkbenchCatalogState {
  const prev = getListSnapshot(state, kind);
  return {
    ...state,
    lists: { ...state.lists, [kind]: { ...prev, search } },
  };
}

/** 普通点击左栏分区：一律落到清单视图，并作废旧的待处理定位。 */
export function enterSectionList(state: WorkbenchCatalogState, kind: ServiceKind): WorkbenchCatalogState {
  const prev = getListSnapshot(state, kind);
  return {
    ...state,
    mode: 'list',
    selectedId: '',
    pendingTarget: null,
    missingNotice: null,
    pendingRestore: null,
    lists: { ...state.lists, [kind]: prev },
  };
}

/** 在详情页再次点击左栏当前分区，或点击详情返回按钮：回到清单并恢复搜索、滚动与触发行焦点。 */
export function returnToList(
  state: WorkbenchCatalogState,
  kind: ServiceKind,
  options?: { clearMissing?: boolean },
): WorkbenchCatalogState {
  const prev = getListSnapshot(state, kind);
  const focusId = state.selectedId || prev.lastSelectedId;
  return {
    ...state,
    mode: 'list',
    selectedId: '',
    pendingTarget: null,
    missingNotice: options?.clearMissing === false ? state.missingNotice : null,
    pendingRestore: {
      kind,
      focusId,
      scrollTop: prev.scrollTop,
      fallbackToAdd: !focusId,
    },
  };
}

/** 切换模型分类（对话与通用 / 语音 / 生图）：取消旧定位意图，留在清单视图。 */
export function switchServiceKind(state: WorkbenchCatalogState, nextKind: ServiceKind): WorkbenchCatalogState {
  const prev = getListSnapshot(state, nextKind);
  return {
    ...state,
    mode: 'list',
    selectedId: '',
    pendingTarget: null,
    missingNotice: null,
    pendingRestore: null,
    lists: { ...state.lists, [nextKind]: prev },
  };
}

/** 从清单点击某一行进入详情，记录当前滚动位置与触发行 ID。 */
export function openServiceDetail(
  state: WorkbenchCatalogState,
  kind: ServiceKind,
  id: string,
  scrollTop = 0,
): WorkbenchCatalogState {
  const prev = getListSnapshot(state, kind);
  return {
    ...state,
    mode: 'detail',
    selectedId: id,
    pendingTarget: null,
    missingNotice: null,
    pendingRestore: null,
    lists: {
      ...state.lists,
      [kind]: { ...prev, scrollTop, lastSelectedId: id },
    },
  };
}

/** 在详情页内通过「切换服务」切换到同分类另一项。 */
export function switchServiceInDetail(
  state: WorkbenchCatalogState,
  kind: ServiceKind,
  id: string,
): WorkbenchCatalogState {
  const prev = getListSnapshot(state, kind);
  return {
    ...state,
    mode: 'detail',
    selectedId: id,
    pendingTarget: null,
    missingNotice: null,
    pendingRestore: null,
    lists: {
      ...state.lists,
      [kind]: { ...prev, lastSelectedId: id },
    },
  };
}

/**
 * 外部工作区跳转 / 深链意图：
 * - 新建意图优先于 resourceId：落到清单并取消旧定位。
 * - 携带 resourceId：记录 pendingTarget 等待对应目录就绪后直达详情。
 * - 普通跳转：落到清单并取消旧定位。
 */
export function applyWorkspaceNavigationIntent(
  state: WorkbenchCatalogState,
  intent: {
    key: number;
    kind: ServiceKind | null;
    resourceId?: string;
    isCreate?: boolean;
  },
): WorkbenchCatalogState {
  if (!intent.kind) {
    return {
      ...state,
      pendingTarget: null,
      missingNotice: null,
      pendingRestore: null,
    };
  }
  if (intent.isCreate) {
    return {
      ...state,
      mode: 'list',
      selectedId: '',
      pendingTarget: null,
      missingNotice: null,
      pendingRestore: null,
    };
  }
  if (intent.resourceId) {
    return {
      ...state,
      mode: 'list',
      selectedId: '',
      pendingTarget: { key: intent.key, kind: intent.kind, id: intent.resourceId },
      missingNotice: null,
      pendingRestore: null,
    };
  }
  return enterSectionList(state, intent.kind);
}

/**
 * 当目录数据或当前分类变化时解析 pendingTarget：
 * - 仅匹配当前激活分类与 pendingTarget.kind 一致时生效。
 * - 存在则直达详情并清除 pendingTarget。
 * - 目录已就绪但不存在则留在清单、提示「该服务已不存在」，绝不静默打开其他服务。
 */
export function resolvePendingServiceTarget(
  state: WorkbenchCatalogState,
  activeKind: ServiceKind | null,
  ids: readonly string[],
  ready: boolean,
): { state: WorkbenchCatalogState; resolvedId: string | null; missing: boolean } {
  const pending = state.pendingTarget;
  if (!pending || !activeKind || pending.kind !== activeKind) {
    return { state, resolvedId: null, missing: false };
  }
  if (ids.includes(pending.id)) {
    return {
      state: openServiceDetail(state, activeKind, pending.id, getListSnapshot(state, activeKind).scrollTop),
      resolvedId: pending.id,
      missing: false,
    };
  }
  if (!ready) {
    return { state, resolvedId: null, missing: false };
  }
  return {
    state: {
      ...state,
      mode: 'list',
      selectedId: '',
      pendingTarget: null,
      missingNotice: {
        kind: pending.kind,
        id: pending.id,
        message: MISSING_SERVICE_MESSAGE,
      },
    },
    resolvedId: null,
    missing: true,
  };
}

/** 详情内删除某项后：计算回到清单时应聚焦的相邻行 ID（无则空串，回退聚焦添加按钮）。 */
export function removeServiceFromWorkbench(
  state: WorkbenchCatalogState,
  kind: ServiceKind,
  orderedIds: readonly string[],
  removedId: string,
): { state: WorkbenchCatalogState; nextFocusId: string } {
  const index = orderedIds.indexOf(removedId);
  const nextFocusId = index >= 0 ? (orderedIds[index + 1] ?? orderedIds[index - 1] ?? '') : '';
  const prev = getListSnapshot(state, kind);
  return {
    state: {
      ...state,
      mode: 'list',
      selectedId: '',
      pendingTarget: state.pendingTarget?.id === removedId ? null : state.pendingTarget,
      lists: {
        ...state.lists,
        [kind]: { ...prev, lastSelectedId: nextFocusId },
      },
      pendingRestore: {
        kind,
        focusId: nextFocusId,
        scrollTop: prev.scrollTop,
        fallbackToAdd: !nextFocusId,
      },
    },
    nextFocusId,
  };
}

/** 清除一次性的滚动/焦点恢复意图。 */
export function clearPendingRestore(state: WorkbenchCatalogState): WorkbenchCatalogState {
  if (!state.pendingRestore) return state;
  return { ...state, pendingRestore: null };
}

/** 按名称、协议/副标题（主机、模型名、命令、来源目录等）内存过滤清单条目。 */
export function filterServiceEntries<T extends { name: string; subtitle: string; searchText?: string }>(
  entries: readonly T[],
  rawQuery: string,
): T[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [...entries];
  return entries.filter(entry => {
    const haystack = `${entry.name}\n${entry.subtitle}\n${entry.searchText ?? ''}`.toLowerCase();
    return haystack.includes(query);
  });
}

/** 当被删除/移除后，确认清单焦点目标：原 ID 仍存在则返回它，否则退回空串由调用方聚焦添加按钮。 */
export function pickRestoredRowId(visibleIds: readonly string[], targetId: string): string {
  if (targetId && visibleIds.includes(targetId)) return targetId;
  return visibleIds[0] ?? '';
}

/** 判断本地设置滚动时当前高亮的分组 ID（包含滚到底部高亮末组）。 */
export function computeActiveLocalAnchor(
  groupTops: ReadonlyArray<{ id: string; top: number }>,
  line: number,
  scroll: { top: number; clientHeight: number; scrollHeight: number },
  firstId = 'appearance',
  lastId = 'connection',
): string {
  if (scroll.top > 0 && scroll.top + scroll.clientHeight >= scroll.scrollHeight - 1) {
    return lastId;
  }
  const matched = groupTops.filter(group => group.top <= line).at(-1);
  return matched?.id ?? firstId;
}
