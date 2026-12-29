import type { AutonomyService } from "../application/conversation/autonomy-service.js";
import type { ConversationService } from "../application/conversation/conversation-service.js";
import type { FeedEventHub } from "../application/conversation/feed-events.js";
import type { MessageService } from "../application/conversation/message-service.js";
import type { AppearanceService } from "../application/media/appearance-service.js";
import type { GlobalVoiceService } from "../application/media/global-voice-service.js";
import type { ImageServiceService } from "../application/media/image-service.js";
import type { MediaMaintenance } from "../application/media/media-maintenance.js";
import type { SceneImageService } from "../application/media/scene-image-service.js";
import type { SceneImageSettingsService } from "../application/media/scene-image-settings.js";
import type { VoiceService } from "../application/media/voice-service.js";
import type { MemoryEmbeddingSettingsService } from "../application/memory/memory-embedding-settings.js";
import type { MemoryQueryService } from "../application/memory/memory-query-service.js";
import type { ModelService } from "../application/resources/model-service.js";
import type { ResourceService } from "../application/resources/resource-service.js";
import type { TokenUsageService } from "../application/resources/token-usage-service.js";
import type { RoleActivityService } from "../application/role/role-activity-service.js";
import type { RoleCardService } from "../application/role/role-card-service.js";
import type { RoleDeletionService } from "../application/role/role-deletion-service.js";
import type { RoleService } from "../application/role/role-service.js";
import type { RoleWorkspaceService } from "../application/role/role-workspace-service.js";
import type { NetworkProxySettingsService } from "../application/settings/network-proxy-settings.js";
import type { RoleTransferHttpService } from "../application/transfer/role-transfer-service.js";
import type { EngineeringPool } from "../mcp/engineering-pool.js";

export interface ApiServices {
  mobile?: import("../application/mobile/mobile-devices.js").MobileDevices;
  pc?: import("../application/pc/pc-permissions.js").PcPermissions;
  rooms: import("../application/conversation/group-rooms.js").GroupRooms;
  engineeringPool: EngineeringPool;
  browser: import("../application/resources/managed-browser.js").ManagedBrowser;
  managedEngineering: import("../mcp/managed-engineering.js").ManagedEngineering;
  /** 旧宿主接入名指向相同实例。 */
  pi: import("../mcp/managed-engineering.js").ManagedEngineering;
  toolProxy: import("../mcp/tool-proxy.js").PiToolProxy;
  modelProxy: import("../mcp/model-proxy.js").PiModelProxy;
  extensions: import("../application/extensions/extension-host.js").ExtensionHost;
  stories: import("../application/story/story-service.js").StoryService;
  roles: RoleService;
  messages: MessageService;
  resources: ResourceService;
  memory: MemoryQueryService;
  memoryEmbeddingSettings: MemoryEmbeddingSettingsService;
  /** DL-209：出站代理策略（auto／manual／off）。 */
  networkProxySettings: NetworkProxySettingsService;
  modelServices: ModelService;
  roleCards: RoleCardService;
  conversation: ConversationService;
  autonomy: AutonomyService;
  appearance: AppearanceService;
  /** DL-232：对话附件上传、移除与读取。 */
  attachments: import("../application/conversation/message-attachment-service.js").MessageAttachmentService;
  voice: VoiceService;
  voiceServices: GlobalVoiceService;
  sceneImages: SceneImageService;
  modelDirectory: import("../application/resources/model-directory.js").ModelDirectory;
  imageServices: ImageServiceService;
  sceneImageSettings: SceneImageSettingsService;
  activity: RoleActivityService;
  roleDeletion: RoleDeletionService;
  roleWorkspace: RoleWorkspaceService;
  roleTransfer: RoleTransferHttpService;
  mediaMaintenance: MediaMaintenance;
  tokenUsage: TokenUsageService;
  feedEvents: FeedEventHub;
}
