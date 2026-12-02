/**
 * 冷启动选角页的纯逻辑（DL-147）。
 * 页面只负责渲染，排序、标识与选中解析放在这里，便于离线单测。
 */
import type { RoleListItem } from '../types';

/** 内置默认助手优先，其余保持后端返回顺序（创建顺序）。 */
export function entryRoles(roles: RoleListItem[] | undefined): RoleListItem[] {
  return (roles || [])
    .map((role, index) => ({ role, index }))
    .sort((left, right) => {
      const builtin = Number(!!right.role.isBuiltin) - Number(!!left.role.isBuiltin);
      return builtin !== 0 ? builtin : left.index - right.index;
    })
    .map(item => item.role);
}

/** 内置角色在入口页的席位标识。 */
export function entryBadge(role: RoleListItem | undefined): string | null {
  return role && role.isBuiltin ? '常驻主角色 · 默认保留' : null;
}

/** 卡片副标题：优先人物介绍，其次初始化状态。 */
export function entrySubtitle(role: RoleListItem | undefined): string {
  if (!role) return '';
  const bio = typeof role.bio === 'string' ? role.bio.trim() : '';
  if (bio) return bio;
  if (role.status && role.status !== 'ready') return '准备中';
  return '暂未写下介绍';
}

/**
 * 冷启动是否需要先停在选角页。
 * 只要尚未进入（含读取失败与健康零角色），都停在入口页，由页面呈现空态、错误与重试；
 * 进入后由 entered 放行，不再拦路。其余参数仅为兼容调用方保留。
 */
export function needsEntryPick({
  entered,
}: {
  loading: boolean;
  roles: RoleListItem[] | undefined;
  entered: boolean;
  error?: string;
}): boolean {
  return !entered;
}

/** 选定角色进入工作区；编号失效时回退到排序后的第一位。 */
export function resolveEntryChoice(roles: RoleListItem[] | undefined, roleId: string): string {
  const ordered = entryRoles(roles);
  if (roleId && ordered.some(role => role.roleId === roleId)) return roleId;
  return ordered[0] ? ordered[0].roleId : '';
}

/** 默认焦点：内置默认助手，其次第一位。 */
export function defaultEntryChoice(roles: RoleListItem[] | undefined): string {
  const ordered = entryRoles(roles);
  const builtin = ordered.find(role => role.isBuiltin);
  return builtin ? builtin.roleId : ordered[0] ? ordered[0].roleId : '';
}

/** 选角初始高亮：若传入当前角色且仍在列表中则优先选中，否则回退默认选择。 */
export function initialEntryChoice(roles: RoleListItem[] | undefined, preferredRoleId?: string): string {
  if (preferredRoleId) {
    const ordered = entryRoles(roles);
    if (ordered.some(role => role.roleId === preferredRoleId)) return preferredRoleId;
  }
  return defaultEntryChoice(roles);
}
