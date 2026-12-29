// 对话只接受公开配置。凭据走本机设置页，服务端保留已保存的值。
const protectedField = /^(?:secret|token|credential(?:Ref)?|api[-_]?key|authorization|pass(?:word|wd)|(?:access|auth|refresh)[-_]?token|private[-_]?key|cookie|client[-_]?secret)$/iu;
export function needsCredentialEntry(name: string, value: unknown): boolean {
  // 分步委托中的配置目标也会写进任务与检查点，沿用管理工具的凭据入口。
  if (name === "task_control" && value && typeof value === "object") {
    const args = value as Record<string, unknown>;
    if (Object.hasOwn(args, "secret")) return true;
    if (args.action !== "plan") return false;
    let plan = args;
    if (typeof args.note === "string") {
      try { plan = JSON.parse(args.note); } catch { return false; }
    }
    return Array.isArray(plan?.steps) && plan.steps.some(step =>
      needsCredentialEntry("app_settings", [step?.target, step?.expected]));
  }
  if (!["app_resource_create", "app_resource_update", "app_role_scene_image_set", "app_settings",
    "app_rooms", "app_stories", "app_workspace", "app_diagnostics", "app_media", "app_confirm_action"].includes(name)) return false;
  function check(arg: unknown): boolean {
    if (typeof arg === "string")
      return /(?:^|\s)(?:--?(?:api[-_]?key|token|password|secret|authorization)(?:\s|=|$)|Bearer\s+\S+|(?:api[-_]?key|token|password|secret|authorization)\s*[:=])|(?:[a-z0-9+.-]+:\/\/|^)[^/\s]*@|[?&](?:access_token|api[-_]?key|key|token|secret|auth|password|passwd|pwd|credential|bearer|client[-_]?secret)=/iu.test(arg);
    if (typeof arg !== "object" || !arg) return false;
    const allowRedactedPlaceholder = name !== "app_resource_create";
    return Object.entries(arg).some(([key, field]) => protectedField.test(key) ||
      (key === "env" || key === "headers") && !!field && typeof field === "object" && Object.values(field).some(v => !allowRedactedPlaceholder || v !== "***") || check(field));
  }
  return check(value);
}

export function publicConnection(config: object) {
  const safe: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(config)) {
    if (protectedField.test(name)) continue;
    if ((name === "env" || name === "headers") && value && typeof value === "object")
      safe[name] = Object.fromEntries(Object.keys(value).map(k => [k, "***"]));
    else if (name === "args" && Array.isArray(value)) safe.argumentCount = value.length;
    else if (typeof value === "string" && /url$/i.test(name)) safe[name] = publicUrl(value);
    else if (typeof value !== "object" && !needsCredentialEntry("app_settings", value)) safe[name] = value;
  }
  return safe;
}

export function publicUrl(value: string | null) {
  if (!value) return null;
  try {
    const url = new URL(value);
    url.username = url.password = url.search = url.hash = "";
    return url.toString();
  } catch { return null; }
}

/** 探测失败时厂商可能把请求头、代理或启动参数原样写回，管理工具仅转交操作类型和本机错误码。 */
export function diagnosticOnly(name: string, action: unknown) {
  return name === "app_model_test" || name === "app_settings" &&
    ["model_list", "mcp_probe", "voice_probe", "image_probe", "image_workflows"].includes(String(action));
}
