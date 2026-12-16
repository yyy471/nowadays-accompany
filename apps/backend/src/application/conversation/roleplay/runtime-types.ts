import type { ConversationStore } from "../../../storage/conversation/conversation-store.js";
import type { StageCompileChannel } from "../../role/role-card-compiler.js";

export type RoleContext = Omit<ReturnType<ConversationStore["getRoleContext"]>, "definitionRevision">;
export type ChannelKind = StageCompileChannel | "group" | "admin";
