import type { TaskRecord } from "../../storage/role/role-store.js";
import type { AutonomyService } from "../conversation/autonomy-service.js";
import type { MessageService } from "../conversation/message-service.js";
import type { ExtensionHost } from "../extensions/extension-host.js";
import type { GlobalVoiceService } from "../media/global-voice-service.js";
import type { ImageServiceService } from "../media/image-service.js";
import type { SceneImageSettingsService } from "../media/scene-image-settings.js";
import type { VoiceService } from "../media/voice-service.js";
import type { MemoryQueryService } from "../memory/memory-query-service.js";
import type { ModelService } from "../resources/model-service.js";
import type { ResourceService } from "../resources/resource-service.js";
import type { RoleActivityService } from "./role-activity-service.js";
import type { RoleService } from "./role-service.js";
import type { AdminDelegation } from "./admin-delegation.js";
import type { ConversationTool } from "../../domain/conversation.js";

export interface AdminConversation {
  listTasks(roleId: string): TaskRecord[];
  getTask(roleId: string, taskId: string): TaskRecord;
  runMemoryPending(roleId: string): Promise<void>;
}

export interface AdminToolServices {
  /** 本机用户来源只决定投递范围。管理席位和电脑权限分别核验。 */
  desktopRequest?: (request: { roleId: string; windowId: string; executionId: string }) => boolean;
  pcTools?: { forWindow(roleId: string, windowId: string): ConversationTool[] };
  delegation?: Pick<AdminDelegation, "forWindow">;
  proxy?: import("../settings/network-proxy-settings.js").NetworkProxySettingsService;
  engineering?: import("../../mcp/engineering-pool.js").EngineeringPool;
  roleTransfer?: import("../transfer/role-transfer-service.js").RoleTransferHttpService;
  browser?: import("../resources/managed-browser.js").ManagedBrowser;
  managedEngineering?: import("../../mcp/managed-engineering.js").ManagedEngineering;
  extensions?: ExtensionHost;
  /** 当前内置助手角色编号；由 loadAgentTools 按实际角色注入。 */
  builtinRoleId?: string;
  roles: RoleService;
  activity: RoleActivityService;
  messages: MessageService;
  memory: MemoryQueryService;
  autonomy: AutonomyService;
  /** 对话服务；由应用层构造完成后补上（任务查询与手动记忆整理使用）。 */
  conversation?: AdminConversation;
  resources: ResourceService;
  modelServices: ModelService;
  voiceServices: GlobalVoiceService;
  imageServices: ImageServiceService;
  /** 角色语音服务：只读查询与热生效开关；未注入时相关工具返回 503。 */
  voice?: VoiceService;
  /** 角色过场图设置：只读查询与热生效写入；未注入时相关工具返回 503。 */
  sceneImageSettings?: SceneImageSettingsService;
  now: () => Date;
}
