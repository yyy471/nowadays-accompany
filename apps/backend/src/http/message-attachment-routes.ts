import type { Router } from "./router.js";
import type { ApiServices } from "./api-services.js";
import type { UploadedAttachment } from "../domain/message-attachment.js";
import { readMultipartForm } from "./body.js";
import { HttpError, type RouteResponse } from "./errors.js";

/**
 * 对话附件接口（DL-232）。
 *
 * 上传与消息提交分离：这里只把文件写入受管目录并返回暂存标识，
 * 正式发送由消息接口携带 `attachmentIds` 完成，失败可重试或单独移除。
 */
export function registerMessageAttachmentRoutes(
  router: Router,
  services: Pick<ApiServices, "attachments">,
): void {
  router.add(
    "POST",
    "/v1/roles/:roleId/attachments",
    async ({ request, params }): Promise<RouteResponse> => {
      const form = await readMultipartForm(request);
      const files = form.files.get("files") ?? [];
      if (files.length === 0) {
        throw new HttpError(400, "ATTACHMENTS_REQUIRED", "表单缺少 files 字段");
      }
      const items = await services.attachments.upload(
        params.roleId ?? "",
        files.map(toUploadedAttachment),
      );
      return { status: 201, body: { items } };
    },
  );

  router.add("GET", "/v1/roles/:roleId/attachments/:attachmentId", ({ params, url }): RouteResponse => {
    const file = services.attachments.read(
      params.roleId ?? "",
      params.attachmentId ?? "",
    );
    const asciiName = file.fileName.replace(/[^\x20-\x7e]/gu, "_").replace(/["\\]/gu, "_");
    const encodedName = encodeURIComponent(file.fileName).replace(
      /[!'()*]/gu,
      (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    const disposition = url.searchParams.get("download") === "1" ? "attachment" : "inline";
    return {
      status: 200,
      contentType: file.mediaType,
      body: file.data,
      cacheControl: "private, max-age=31536000, immutable",
      // 文件名只用于另存提示；提供 ASCII 回退与 UTF-8 filename* 避免中文文件名乱码。
      contentDisposition: `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
    };
  });

  router.add("GET", "/v1/roles/:roleId/attachments/:attachmentId/content", ({ params, url }): RouteResponse => {
    const intParam = (name: string): number | undefined => {
      const raw = url.searchParams.get(name);
      if (raw === null || raw === "") return undefined;
      const num = Number(raw);
      if (!Number.isSafeInteger(num) || num < 1) {
        throw new HttpError(400, "INVALID_QUERY", `查询参数 ${name} 必须是正整数`);
      }
      return num;
    };
    const query = url.searchParams.get("query") ?? undefined;
    const page = intParam("page");
    const startLine = intParam("startLine");
    const endLine = intParam("endLine");
    const startRow = intParam("startRow");
    const endRow = intParam("endRow");
    const offset = intParam("offset");
    return {
      status: 200,
      body: services.attachments.readDocumentContent(
        params.roleId ?? "",
        params.attachmentId ?? "",
        {
          ...(query === undefined ? {} : { query }),
          ...(page === undefined ? {} : { page }),
          ...(startLine === undefined ? {} : { startLine }),
          ...(endLine === undefined ? {} : { endLine }),
          ...(startRow === undefined ? {} : { startRow }),
          ...(offset === undefined ? {} : { offset }),
          ...(endRow === undefined ? {} : { endRow }),
        },
      ),
    };
  });

  router.add(
    "DELETE",
    "/v1/roles/:roleId/attachments/:attachmentId",
    ({ params }): RouteResponse => ({
      status: 200,
      body: services.attachments.remove(
        params.roleId ?? "",
        params.attachmentId ?? "",
      ),
    }),
  );
}

function toUploadedAttachment(file: { fileName: string; data: Buffer }): UploadedAttachment {
  return { fileName: file.fileName, data: file.data };
}
