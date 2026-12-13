import type { ConversationTool, SkillBrief } from "../../domain/conversation.js";

export interface AgentToolCatalog {
  tools: ConversationTool[];
  refreshEngineering?(taskId: string): Promise<void>;
  skillBriefs: SkillBrief[];
  warnings: string[];
  close(): Promise<void>;
}
