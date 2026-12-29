import { cognitionActions, type CognitionAction, type CognitionCommand } from "../application/mobile/mobile-cognition-review.js";
import { z } from "zod";
import { readJsonBody } from "./body.js";
import type { ApiServices } from "./api-services.js";
import type { Router } from "./router.js";
import { parseBody, queryInt } from "./validation.js";
import { liveConfig } from "../application/mobile/mobile-live-settings.js";

const config = z.strictObject({ enabled: z.boolean(), address: z.string().max(64), port: z.number().int().min(1024).max(65535) });
const room = z.strictObject({ roomId: z.string().min(1).max(128), canSend: z.boolean(),
  canNominate: z.boolean(), canContinue: z.boolean() });
const scope = z.strictObject({
  roleIds: z.array(z.string().min(1).max(128)).max(20), includeHistory: z.boolean(), allowMessages: z.boolean().default(false),
  rooms: z.array(room).max(20).default([]), allowImages: z.boolean().default(false),
  allowCalls: z.boolean().default(false),
});
const decision = z.strictObject({ requestId: z.string().uuid(), approved: z.boolean() });
const device = z.strictObject({ deviceId: z.string().uuid() });

// 只注册在有宿主令牌的本机管理服务。手机监听器无法访问设置、二维码和批准操作。
export function registerMobileRoutes(router: Router, services: ApiServices) {
  const mobile = services.mobile;
  if (!mobile) return;
  router.add("GET", "/v1/mobile", () => ({ status: 200, body: mobile.status() }));
  const readPath = "/v1/roles/:roleId/windows/:windowId/phone-read";
  router.add("GET", readPath, ({ params }) => ({
    status: 200, body: mobile.desktopRead(params.roleId ?? "", params.windowId ?? ""),
  }));
  router.add("POST", readPath, async ({ params, request }) => {
    const change = parseBody(z.strictObject({ through: z.number().int().nonnegative(), initialize: z.boolean().default(false),
      cursor: z.string().min(1).max(128).optional(),
      seen: z.strictObject({ ids: z.array(z.string().min(1).max(128)).min(1).max(1000),
        digest: z.string().regex(/^[0-9a-f]{64}$/) }).optional() }),
      await readJsonBody(request, 160 * 1024));
    return { status: 200, body: mobile.desktopRead(params.roleId ?? "", params.windowId ?? "", change) };
  });
  function post<T>(name: string, schema: z.ZodType<T>, handle: (data: T) => unknown) {
    router.add("POST", "/v1/mobile/" + name, async ({ request }) => {
      const input = parseBody(schema, await readJsonBody(request, 16 * 1024));
      return { status: 200, body: await handle(input) };
    });
  }
  for (const action of Object.keys(cognitionActions) as CognitionAction[]) {
    post<CognitionCommand>(action, cognitionActions[action], data => mobile.manageCognition(action, data));
  }
  post("config", config, data => mobile.configure(data));
  post("pair", scope, data => mobile.issue(data.roleIds, data.includeHistory, data.allowMessages, data.rooms, data));
  const update = device.extend({ expectedScopeVersion: z.number().int().positive(), includeHistory: z.boolean() });
  post("update-role", update.extend({ roleId: z.string().min(1).max(128), allowImages: z.boolean() }),
    data => mobile.updateRole(data));
  post("update-room", update.extend(room.shape), data => mobile.updateRoom(data));
  post("add-room", room.extend({ deviceId: z.string().uuid(), includeHistory: z.boolean() }),
    ({ deviceId, includeHistory, ...choice }) => mobile.addRoom(deviceId, choice, includeHistory));
  post("remove-room", device.extend({ roomId: z.string().min(1).max(128) }), data => mobile.removeRoom(data.deviceId, data.roomId));
  post("cancel", z.strictObject({}), () => mobile.cancel());
  post("decide", decision, data => mobile.decide(data.requestId, data.approved));
  post("revoke", device, data => mobile.revoke(data.deviceId));
  post("rotate", device, data => mobile.issueRotation(data.deviceId));
  post("remote", z.discriminatedUnion("enabled", [
    device.extend({ enabled: z.literal(true), address: z.string().min(2).max(45),
      previousAddress: z.string().max(45), port: z.number().int().min(1024).max(65535) }),
    device.extend({ enabled: z.literal(false) }),
  ]), data => mobile.configureRemote(data));
  post("rotate-cancel", device.extend({ ticketId: z.string().uuid() }),
    data => mobile.cancelRotation(data.deviceId, data.ticketId));
  post("add-role", device.extend({ roleId: z.string().min(1).max(128), includeHistory: z.boolean(),
    allowImages: z.boolean().default(false), allowCalls: z.boolean().default(false) }),
    data => mobile.addRole(data.deviceId, data.roleId, data.includeHistory, data));
  post("remove-role", device.extend({ roleId: z.string().min(1).max(128) }), data => mobile.removeRole(data.deviceId, data.roleId));
  const calls = mobile.calls;
  if (calls) {
    const call = z.strictObject({ callId: z.string().uuid() });
    post("voice-grant", device.extend({ roleId: z.string().min(1).max(128), allowCalls: z.boolean() }),
      data => mobile.voiceGrant(data.deviceId, data.roleId, data.allowCalls));
    post("live", liveConfig, data => {
      calls.settings.configure(data);
      if (!data.enabled) calls.changed();
      return mobile.status();
    });
    post("live-end", call, data => { calls.end(data.callId); return mobile.status(); });
    post("live-review", call.extend({ confirmed: z.literal(true) }),
      data => { calls.settings.review(data.callId); return mobile.status(); });
    router.add("GET", "/v1/mobile/live-notes", ({ url }) => {
      const page = queryInt(url, "page", { min: 1, max: Number.MAX_SAFE_INTEGER, defaultValue: 1 });
      return { status: 200, body: calls.notes(page) };
    });
    post("live-forget", call, data => { calls.forget(data.callId); return mobile.status(); });
  }
}
