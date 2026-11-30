// 按角色记忆最近停留的对话窗口（UX-06）。
// 工厂返回实例级闭包，避免模块级可变状态在测试与多页面间串扰。

/** 内部自主活动窗口的来源标记；这类窗口不属于用户直接聊天。 */
export const INTERNAL_WINDOW_SOURCE = 'nowadays-autonomy';

/** 仅内部自主窗口需要被排除；导入旧角色包的历史自定义窗口仍按直接聊天处理。 */
export function isInternalWindowSource(source: string | null | undefined): boolean {
  return source === INTERNAL_WINDOW_SOURCE;
}

export type RoleWindowMemory = {
  /** 记录角色最近活跃的直接聊天子窗口；空角色、空窗口或内部自主窗口不覆盖已有记忆。 */
  remember: (roleId: string, windowId: string | null | undefined, source?: string | null) => void;
  /** 角色删除时清理记忆。 */
  forget: (roleId: string) => void;
  /** 读取角色最近记忆的窗口；未记忆时返回 null。 */
  get: (roleId: string) => string | null;
  /**
   * 解析返回对话页时应优先打开的窗口：显式目标 > 已记忆窗口 > 角色默认主窗口。
   * 调用方提供 directWindowIds 时，该列表具有权威性：目标与记忆不在列表内会被跳过，
   * 默认主窗口也不在列表内时返回 null，而不是回落到内部或已删除窗口。
   */
  resolvePreferredWindow: (
    roleId: string,
    options: {
      initialTarget?: { roleId: string; windowId: string } | null;
      defaultWindowId?: string | null;
      directWindowIds?: Iterable<string> | null;
    }
  ) => string | null;
};

export function createRoleWindowMemory(): RoleWindowMemory {
  const remembered = new Map<string, string>();
  return {
    remember(roleId, windowId, source) {
      if (!roleId || !windowId || isInternalWindowSource(source)) return;
      remembered.set(roleId, windowId);
    },
    forget(roleId) {
      remembered.delete(roleId);
    },
    get(roleId) {
      return remembered.get(roleId) ?? null;
    },
    resolvePreferredWindow(roleId, { initialTarget, defaultWindowId, directWindowIds }) {
      const direct = directWindowIds ? new Set(directWindowIds) : null;
      const allowed = (windowId: string): boolean => direct === null || direct.has(windowId);
      if (initialTarget && initialTarget.roleId === roleId && allowed(initialTarget.windowId)) return initialTarget.windowId;
      const rememberedId = remembered.get(roleId);
      if (rememberedId && allowed(rememberedId)) return rememberedId;
      // 调用方给出直接聊天列表时，该列表对回退结果同样具有权威性，不返回列表外窗口。
      return defaultWindowId && allowed(defaultWindowId) ? defaultWindowId : null;
    }
  };
}
