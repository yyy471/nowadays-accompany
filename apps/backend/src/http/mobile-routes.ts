import { z } from "zod";
import { readJsonBody } from "./body.js";
import type { ApiServices } from "./api-services.js";
import type { Router } from "./router.js";
import { parseBody } from "./validation.js";

const config = z.strictObject({ enabled: z.boolean(), address: z.string().max(64), port: z.number().int().min(1024).max(65535) });
const scope = z.strictObject({
  roleIds: z.array(z.string().min(1).max(128)).length(1), includeHistory: z.boolean(), allowMessages: z.boolean().default(false),
});
const decision = z.strictObject({ requestId: z.string().uuid(), approved: z.boolean() });
const device = z.strictObject({ deviceId: z.string().uuid() });

// 只注册在有宿主令牌的本机管理服务。手机监听器无法访问设置、二维码和批准操作。
export function registerMobileRoutes(router: Router, services: ApiServices) {
  const mobile = services.mobile;
  if (!mobile) return;
  router.add("GET", "/v1/mobile", () => ({ status: 200, body: mobile.status() }));
  function post<T>(name: string, schema: z.ZodType<T>, handle: (data: T) => unknown) {
    router.add("POST", "/v1/mobile/" + name, async ({ request }) => {
      const input = parseBody(schema, await readJsonBody(request, 16 * 1024));
      return { status: 200, body: await handle(input) };
    });
  }
  post("config", config, data => mobile.configure(data));
  post("pair", scope, data => mobile.issue(data.roleIds, data.includeHistory, data.allowMessages));
  post("cancel", z.strictObject({}), () => mobile.cancel());
  post("decide", decision, data => mobile.decide(data.requestId, data.approved));
  post("revoke", device, data => mobile.revoke(data.deviceId));
}
