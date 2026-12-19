import type { IncomingMessage } from "node:http";
import { probeMcp } from "../application/resources/mcp-probe.js";
import { z } from "zod";
import type { ApiServices } from "./api-services.js";
import { mcpConfigSchema } from "../domain/resource.js";
import { readJsonBody } from "./body.js";
import { HttpError } from "./errors.js";
import type { Router } from "./router.js";
import { parseBody } from "./validation.js";

const folder = z.object({ sourcePath: z.string().trim().min(1).max(2000) });


// 草稿探测会启动本机进程。只接收桌面代理或本机同源请求。
function assertLocal(request: IncomingMessage) {
  const { host, origin } = request.headers;
  if (!host || !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host)
    || (origin && origin !== "desk://bundle" && origin !== `http://${host}`)) {
    throw new HttpError(403, "LOCAL_IMPORT_ONLY", "请从本机设置页操作");
  }
}

function localRequest(request: IncomingMessage) {
  assertLocal(request);
  return readJsonBody(request);
}

export function registerExtensionImportRoutes(
  router: Router,
  { resources, browser, networkProxySettings }: Pick<ApiServices, "resources" | "browser" | "networkProxySettings">,
) {
  const endpoint = "/v1/resources/mcp/browser";
  router.add("GET", endpoint, ({ request, url }) => {
    assertLocal(request);
    return { status: 200, body: browser.status(url.searchParams.get("roleId") ?? undefined) };
  });
  router.add("PATCH", endpoint, async ({ request }) => {
    const input = parseBody(z.object({ resourceId: z.string().min(1), customPath: z.string().trim().max(4096).nullable() }).strict(),
      await localRequest(request));
    return { status: 200, body: browser.savePath(input.resourceId, input.customPath) };
  });
  router.add("POST", endpoint + "/login", async ({ request }) => {
    const { roleId } = parseBody(z.object({ roleId: z.uuid() }).strict(), await localRequest(request));
    return { status: 200, body: await browser.login(roleId) };
  });

  router.add("POST", "/v1/resources/skills/discover", async ({ request }) => {
    const { sourcePath } = parseBody(folder, await localRequest(request));
    return { status: 200, body: { items: resources.discoverSkills(sourcePath) } };
  });
  router.add("POST", "/v1/resources/skills/import", async ({ request }) => {
    const body = parseBody(folder.extend({ directories: z.array(z.string().min(1)).min(1).max(500) }), await localRequest(request));
    return { status: 201, body: { items: resources.importSkills(body.sourcePath, body.directories) } };
  });
  router.add("POST", "/v1/resources/mcp/probe", async ({ request }) => {
    const input = parseBody(z.union([mcpConfigSchema, z.object({ resourceId: z.string().min(1) }).strict()]), await localRequest(request));
    let draft;
    if ("resourceId" in input) {
      const saved = resources.get(input.resourceId);
      if (saved.kind !== "mcp" || !saved.enabled) throw new HttpError(409, "MCP_UNAVAILABLE", "请选择已启用的 MCP 工具服务");
      draft = parseBody(mcpConfigSchema, saved.config);
    } else {
      draft = input;
    }
    return { status: 200, body: await probeMcp(draft, networkProxySettings.outbound) };
  });
}
