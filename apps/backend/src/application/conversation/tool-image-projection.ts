import type { ModelMessage } from "../../domain/model.js";
import { MAX_TURN_IMAGE_ATTACHMENTS, MAX_TURN_IMAGE_BYTES } from "../../domain/message-attachment.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import { readToolImage } from "../../infra/tool-image-files.js";
import { detectImageFormat } from "../../infra/media-formats.js";
import { encodeModelImage } from "../media/image-prepare.js";
import type { MessageAttachmentService, ViewImageReference } from "./message-attachment-service.js";
import { MAX_TOOL_IMAGES, type ToolImageReference } from "./tool-image-receipt.js";

// 后台调用会在新执行的首轮以任务证据返回。只认紧邻的原任务，不因日后检索命中而重放。
function justSettled(storage: RoleStorage, executionId: string, toolCallId: string): boolean {
  return !!storage.business.db.prepare(`
    SELECT 1 FROM tool_calls t JOIN tool_call_mode_events m USING(tool_call_id)
    JOIN execution_tasks current ON current.task_id=t.task_id AND current.relation='continues'
    JOIN executions x ON x.execution_id=current.execution_id
    WHERE x.execution_id=? AND x.trigger_type='tool_result' AND t.tool_call_id=? AND m.mode='background'
      AND t.execution_id=(
        SELECT prior.execution_id FROM execution_tasks et JOIN executions prior USING(execution_id)
          WHERE et.task_id=t.task_id AND et.relation IN ('initiates','continues') AND prior.rowid<x.rowid
          ORDER BY prior.rowid DESC LIMIT 1)`).get(executionId, toolCallId);
}

/** 工具组保持原协议顺序，图片只挂在组后的一条请求消息上，绝不修改图状态。 */
export async function attachToolImages(
  storage: RoleStorage,
  executionId: string,
  messages: ModelMessage[],
  visionSupported: boolean,
  attachments?: Pick<MessageAttachmentService, "encodeViewImageRefs"> | null,
): Promise<ModelMessage[]> {
  let start = messages.length;
  while (start && messages[start - 1]?.role === "tool" && !messages[start - 1]?.source?.historical) start--;
  const views: ViewImageReference[] = [];
  const groups: { name: string; refs: ToolImageReference[] }[] = [];
  for (const [index, item] of messages.entries()) {
    if (item.role !== "tool") continue;
    const active = index >= start;
    if (!active && !(start === messages.length && item.source?.historical &&
        item.source.scope === "task" && item.source.ephemeralEvidence)) continue;
    try {
      const envelope = JSON.parse(item.content);
      if (!envelope || (envelope.status !== undefined && envelope.status !== "success")) continue;
      const result = envelope.result ?? envelope;
      if (active && item.toolName === "view_image" && result.kind === "view_image_ref") {
        views.push(result);
      } else if (result.kind === "tool_images" && Array.isArray(result.images) && result.images.length &&
          (active || (item.source?.toolCallId && justSettled(storage, executionId, item.source.toolCallId)))) {
        groups.push({ name: item.toolName ?? "工具", refs: result.images.slice(0, MAX_TOOL_IMAGES) });
      }
    } catch { /* 非结构化的旧回执只保留文字。 */ }
  }
  const images = visionSupported && attachments && views.length
    ? await attachments.encodeViewImageRefs(storage, storage.paths.roleId, views) : [];
  const notices: string[] = [];
  if (images.length) notices.push("[系统为 view_image 工具附上目标图片，仅供本轮视觉核对，请结合画面继续回答；不要将其视为用户新发言]");
  let count = images.length;
  let bytes = 0;
  for (const message of messages) {
    if (message.role !== "user") continue;
    count += message.images?.length ?? 0;
    for (const image of message.images ?? []) bytes += Buffer.byteLength(image.dataBase64, "base64");
  }
  for (const image of images) bytes += Buffer.byteLength(image.dataBase64, "base64");
  for (const { name, refs } of groups) {
    if (!visionSupported) {
      notices.push(`[${name} 返回了图片，当前模型不支持视觉，无法查看，请勿猜测画面]`);
      continue;
    }
    for (const [index, ref] of refs.entries()) {
      const label = name + " 图片 " + (index + 1);
      try {
        if (count >= MAX_TURN_IMAGE_ATTACHMENTS || bytes + ref.byteSize > MAX_TURN_IMAGE_BYTES) {
          notices.push(`[${label} 超出本轮图片上限，未提供画面]`);
          continue;
        }
        const data = readToolImage(storage.paths, ref);
        if (detectImageFormat(data)?.mediaType !== ref.mediaType) throw new Error("TOOL_IMAGE_FORMAT_CHANGED");
        const image = await encodeModelImage(data, ref.mediaType, ref);
        bytes += Buffer.byteLength(image.dataBase64, "base64");
        count++;
        images.push(image);
        notices.push(`[附图 ${images.length} 来自 ${label}，仅供本轮核对，不是用户新发言]`);
      } catch {
        notices.push(`[${label} 已失效或无法读取，请勿猜测画面]`);
      }
    }
  }
  if (!notices.length) return messages;
  return [...messages, {
    role: "user", content: notices.join("\n"), ...(images.length && { images }), source: { currentAppRequest: true },
  }];
}
