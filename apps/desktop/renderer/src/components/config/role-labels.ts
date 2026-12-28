type NamedRole = { roleId: string; name: string; originalName?: string };

/** 只有同名时显示编号。末六位也相同时用完整编号，避免误选会话或浏览器。 */
export function distinguishRoles(roles: readonly NamedRole[]): NamedRole[] {
  const ids = new Map<string, string[]>();
  for (const { name, roleId } of roles) {
    const group = ids.get(name);
    if (group) group.push(roleId);
    else ids.set(name, [roleId]);
  }
  return roles.map(role => {
    const group = ids.get(role.name)!;
    if (group.length === 1) return role;
    const short = role.roleId.slice(-6);
    const code = group.some(id => id !== role.roleId && id.endsWith(short)) ? role.roleId : short;
    return { ...role, originalName: role.name, name: role.name + ' · #' + code };
  });
}
