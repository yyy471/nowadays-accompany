export const ROLE_EXPORT_MODULES = [
  { key: "card", label: "角色卡", defaultSelected: true },
  { key: "worldbooks", label: "世界书", defaultSelected: true },
  { key: "presets", label: "对话预设", defaultSelected: true },
  { key: "outfits", label: "服装", defaultSelected: true },
  { key: "voice", label: "语音参考", defaultSelected: false },
  { key: "memory", label: "记忆", defaultSelected: false },
  { key: "conversations", label: "对话记录", defaultSelected: false },
  { key: "diaries", label: "日记", defaultSelected: false },
] as const;

export type RoleExportModuleKey = (typeof ROLE_EXPORT_MODULES)[number]["key"];
export const ROLE_EXPORT_MODULE_KEYS = ROLE_EXPORT_MODULES.map(({ key }) => key);
