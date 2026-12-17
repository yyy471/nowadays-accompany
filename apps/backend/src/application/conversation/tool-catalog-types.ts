import type { ConversationTool, SkillBrief } from "../../domain/conversation.js";
import type { McpDiscoveryContext } from "../../mcp/client.js";

export interface AgentToolCatalog {
  tools: ConversationTool[];
  /** 目录初始化时实际选中的角色资源，供发出请求前复核。 */
  resourceIds?: readonly string[];
  refreshEngineering?(taskId: string, preparation?: McpDiscoveryContext): Promise<void>;
  skillBriefs: SkillBrief[];
  warnings: string[];
  close(): Promise<void>;
}
