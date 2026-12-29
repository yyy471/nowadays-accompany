import { z } from "zod";
import { pcPermissionChange } from "../domain/pc-permission.js";
import type { ApiServices } from "./api-services.js";
import { readJsonBody } from "./body.js";
import type { Router } from "./router.js";
import { parseBody } from "./validation.js";

/** 仅在持有宿主令牌的桌面后端装配。与普通 MCP 绑定、手机和扩展路由隔离。 */
export function registerPcRoutes(router: Router, services: ApiServices) {
  const pc = services.pc;
  if (!pc) return;
  const role = "/v1/pc/roles/:roleId";
  router.add("GET", role, ({ params }) => ({ status: 200, body: pc.view(params.roleId ?? "") }));
  router.add("PUT", role, async ({ params, request }) => {
    const change = parseBody(pcPermissionChange, await readJsonBody(request, 16 * 1024));
    return { status: 200, body: pc.configure(params.roleId ?? "", change) };
  });
  router.add("GET", "/v1/pc/status", () => ({ status: 200, body: pc.status() }));
  function post<T>(path: string, schema: z.ZodType<T>, handle: (body: T) => unknown) {
    router.add("POST", "/v1/pc/" + path, async ({ request }) => ({
      status: 200, body: handle(parseBody(schema, await readJsonBody(request, 1024))),
    }));
  }
  post("hold", z.strictObject({}), () => pc.hold());
  post("release", z.strictObject({ holdId: z.uuid() }), ({ holdId }) => pc.release(holdId));
  post("decision", z.strictObject({ requestId: z.uuid(), approved: z.boolean() }),
    ({ requestId, approved }) => pc.decide(requestId, approved));
  post("stop", z.strictObject({}), () => pc.stop());
}
