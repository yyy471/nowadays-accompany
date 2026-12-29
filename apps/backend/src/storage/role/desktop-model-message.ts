import { MOBILE_SUBMISSION_PREFIX } from "../../domain/mobile.js";

// 桌面模型可能有工具。统一排除手机原话和对应回答，避免经历史、摘要或检索重新带入。
// 只应用于带权限的模型上下文，两个界面仍展示同一份正式消息。外层消息表别名为 m。
export const DESKTOP_MODEL_MESSAGE_SQL = `(
  COALESCE(m.submission_id, '') NOT GLOB '${MOBILE_SUBMISSION_PREFIX}*'
  AND NOT EXISTS(SELECT 1 FROM mobile_submissions s WHERE s.message_id=m.message_id)
  AND (m.sender <> 'assistant' OR NOT EXISTS(
    SELECT 1 FROM mobile_cognition_deliveries d WHERE d.execution_id=m.execution_id))
  AND (m.sender <> 'assistant' OR NOT EXISTS(
    SELECT 1 FROM executions ex JOIN messages rawInput ON rawInput.message_id=ex.trigger_message_id
    LEFT JOIN mobile_submissions submitted ON submitted.message_id=rawInput.message_id
    WHERE ex.execution_id=m.execution_id AND (rawInput.submission_id GLOB '${MOBILE_SUBMISSION_PREFIX}*'
      OR submitted.message_id IS NOT NULL)))
)`;
