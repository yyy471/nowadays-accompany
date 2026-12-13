import { createHash } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { EngineeringToolHost, EngineeringToolJob as Job } from "../application/conversation/engineering-tool-host.js";
import { runSkillScriptProcess } from "../skills/script-runner.js";
import { AppError } from "../domain/errors.js";
import { isManagedPiResource, mcpConfigSchema } from "../domain/resource.js";
import { readJsonBody } from "../infra/http-input.js";
import { SkillLibrary } from "../skills/skill-library.js";
import { McpToolClient, type McpToolInfo } from "./client.js";
import { discoverMcpTools, invokeMcpTool, resourceToolId } from "./tool-catalog.js";
import type { PiModelProxy } from "./model-proxy.js";

type Skill = { id: string; resourceId: string; directory: string; name: string; description: string; source: string; realRoot: string };
type ExternalTool = { resourceId: string; original: string; spec: McpToolInfo };
const revokedLease = () => new AppError(403, "PI_LEASE_REVOKED", "工程租约已失效");
const unavailable = () => new AppError(404, "PI_TOOL_UNAVAILABLE", "工程没有此项能力");
const callId = z.string().min(1).max(512).optional();
const callSchema = z.object({ callId, name: z.string(), arguments: z.record(z.string(), z.unknown()) }).strict();
const readSkill = z.object({ callId, id: z.string(), path: z.string().min(1).default("SKILL.md") }).strict();
const runSkill = z.object({ callId, id: z.string(), path: z.string().min(1), args: z.array(z.string()).max(100).default([]) }).strict();

// 以 stdio 握手身份和原始能力名判定；角色可编辑的资源显示名称不参与授权。
function external(client: McpToolClient) {
  return !!client.serverName && !["nowadays-pi", "nowadays-local-tools", "admin-tools", "nowadays-desktop-takeover"].includes(client.serverName.toLowerCase());
}
function permitted(name: string) {
  return !/^(?:engineering_task_|pi_task_|admin[_-]|app_|ext_|extension_|desktop_|computer_|takeover_|(?:command_run|shell_exec|run_command|exec_command|run_shell_command|shell|bash|powershell)$)/i.test(name);
}

// 工具提供方可能在描述、schema、回执或错误里照抄启动环境；命中即不转发该载荷。
const sensitiveName = /(?:key|token|secret|password|passwd|pwd|auth|bearer|cookie|credential|private)/i;
const publicOption = /^--(?:max-tokens|token-limit|tokens|auth-mode|sort-key)$/i;
function credentialValue(value: string | undefined): value is string {
  return !!value && value.trim().length >= 6 && !/^(?:true|false|none|null|off|on|enabled|disabled|default)$/i.test(value.trim());
}
function containsPrivate(value: unknown, privateValues: string[]): boolean {
  if (typeof value === "string") return privateValues.some(secret => secret && value.includes(secret));
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => containsPrivate(key, privateValues) || containsPrivate(item, privateValues));
}

export class PiJobTools {
  private readonly skills = new Map<string, Skill>();
  private readonly resources: string[] = [];
  private catalog?: Promise<Map<string, ExternalTool>>;
  constructor(private host: EngineeringToolHost, private appRoot: string, private job: Job) {
    const resources = host.resourcesFor(job);
    for (const resource of resources) {
      const { resourceId } = resource;
      if (resource.kind === "mcp" && !isManagedPiResource(resource)) this.resources.push(resourceId);
      if (resource.kind !== "skill") continue;
      const source = path.resolve(appRoot, String(resource.config.sourcePath));
      if (!fs.existsSync(source) || !host.validSkill(resourceId, source)) continue;
      const realRoot = fs.realpathSync(source);
      for (const { sourcePath, name, description, directory } of new SkillLibrary(realRoot).discover()) {
        const packageKey = sourcePath === realRoot ? "" : directory;
        const id = resourceToolId(resourceId, packageKey);
        this.skills.set(id, { id, name, description, resourceId, directory: packageKey, source, realRoot });
      }
    }
  }
  grantKey() {
    const resources = new Set([...this.resources, ...Array.from(this.skills.values(), skill => skill.resourceId)]);
    const versions = [...resources].sort().map(id => [id, this.host.getResource(id).updatedAt]);
    return createHash("sha256").update(JSON.stringify([versions, [...this.skills.keys()].sort()])).digest("hex");
  }
  belongsTo(roleId: string, jobId: string, taskId: string, autonomous: boolean) {
    return this.job.roleId === roleId && this.job.jobId === jobId && this.job.taskId === taskId && this.job.autonomous === autonomous;
  }
  briefs() { return Array.from(this.skills.values(), ({ id, name, description }) => ({ id, name, description })); }

  private config(id: string) {
    const resource = this.host.getResource(id);
    if (resource.kind !== "mcp" || isManagedPiResource(resource)) throw unavailable();
    return mcpConfigSchema.parse(resource.config);
  }
  private checkWorkspace() {
    if (fs.realpathSync.native(this.job.cwd) !== this.job.cwd) throw unavailable();
  }
  taskOpen() {
    const { roleId, taskId } = this.job;
    return this.host.taskOpen(roleId, taskId);
  }
  private async connect(resourceId: string) {
    const config = this.config(resourceId);
    const privateValues = Object.entries(config.env)
      .filter(([key, value]) => sensitiveName.test(key) && credentialValue(value)).map(([, value]) => value);
    for (const [index, arg] of config.args.entries()) {
      const [name = "", ...rest] = arg.split("=");
      if (publicOption.test(name)) continue;
      const sensitive = sensitiveName.test(name);
      const flag = name === "-k" || (name.startsWith("--") && sensitive);
      const value = rest.length && (flag || sensitive) ? rest.join("=")
        : flag ? config.args[index + 1] : /^-k(.+)$/.exec(arg)?.[1];
      if (credentialValue(value) && !/^\d+$/.test(value.trim())) privateValues.push(value);
    }
    this.checkWorkspace();
    const client = await McpToolClient.connect({ ...config, env: { ...config.env, NOWADAYS_WORKSPACE: this.job.cwd } }, { cwd: this.job.cwd, isolatedEnv: true });
    return { client, privateValues };
  }
  private async discover(check: () => void) {
    const catalog = new Map<string, ExternalTool>();
    for (const resourceId of this.resources) {
      check();
      let client;
      try {
        const connection = await this.connect(resourceId);
        client = connection.client;
        check();
        if (!external(client)) continue;
        for (const { original, ...spec } of await discoverMcpTools(client, resourceId, this.host.getResource(resourceId).name)) {
          if (!permitted(original) || containsPrivate(original, connection.privateValues) || containsPrivate(spec, connection.privateValues)) continue;
          if (catalog.has(spec.name)) throw new AppError(409, "TOOL_NAME_CONFLICT", "工具协议名称重复，已阻止派发");
          catalog.set(spec.name, { resourceId, original, spec });
        }
      } catch (error) {
        check();
        if (error instanceof AppError && error.code === "TOOL_NAME_CONFLICT") throw error;
      } finally { await client?.close(); }
    }
    check();
    return catalog;
  }

  async handle(route: string, body: unknown, check: () => void, onDispatch: () => void) {
    check();
    if (this.job.purpose === "review") throw unavailable();
    if (route === "skill/read" || route === "skill/run") {
      try {
        const input = route === "skill/read" ? { ...readSkill.parse(body), action: "read" as const }
          : { ...runSkill.parse(body), action: "run" as const };
        const skill = this.skills.get(input.id);
        if (!skill) throw unavailable();
        const source = path.resolve(this.appRoot, String(this.host.getResource(skill.resourceId).config.sourcePath));
        if (!this.host.validSkill(skill.resourceId, source, input.path)) throw unavailable();
        const real = fs.realpathSync(source);
        if (skill.source === source && skill.realRoot !== real) throw unavailable();
        skill.source = source;
        skill.realRoot = real;
        const directory = skill.directory || path.basename(real);
        const library = new SkillLibrary(real);
        if (input.action === "read") return { content: library.readFile(directory, input.path).content };
        const script = library.resolveScript(directory, input.path);
        this.checkWorkspace();
        const { callId: wireCallId, ...args } = input;
        return this.host.record(this.job, "skill_run", args, wireCallId, check, onDispatch, async start => {
          start();
          const outcome = await runSkillScriptProcess(script.absolutePath, this.job.cwd, this.job.cwd, input.args, 30_000, script.directory);
          const output = outcome.rawResponse as { stdout?: string; stderr?: string } | undefined;
          const mask = (s = "") => s.replaceAll(pathToFileURL(script.directory).href, "[skill]").replaceAll(script.directory, "[skill]").replaceAll(script.directory.split(path.sep).join("/"), "[skill]").slice(0, 8000);
          return { status: outcome.status, result: { stdout: mask(output?.stdout), stderr: mask(output?.stderr) } };
        });
      } catch { check(); throw unavailable(); }
    }
    const catalog = await (this.catalog ??= this.discover(check));
    check();
    if (route === "list") return { tools: Array.from(catalog.values(), tool => tool.spec) };
    const parsed = callSchema.safeParse(body);
    if (!parsed.success) throw new AppError(400, "PI_TOOL_ARGUMENTS_INVALID", "工具请求格式错误");
    const { name, arguments: args } = parsed.data;
    const tool = catalog.get(name);
    if (!tool) throw unavailable();
    return this.host.record(this.job, name, args, parsed.data.callId, check, onDispatch, async start => {
      const { client, privateValues } = await this.connect(tool.resourceId);
      try {
        if (!external(client) || !permitted(tool.original)) throw unavailable();
        const response = await invokeMcpTool(client, tool.original, args, start);
        if (response.isError) return { status: "failed", result: { code: "MCP_TOOL_ERROR" } };
        return { status: "success", result: containsPrivate(response, privateValues)
          ? { code: "PI_MCP_PRIVATE_OUTPUT" } : response.structuredContent ?? response.content };
      } finally { await client.close().catch(() => {}); }
    });
  }
}

export class PiToolProxy {
  private pending = new Set<Promise<unknown>>();
  constructor(private leases: PiModelProxy, private host: EngineeringToolHost, private appRoot: string) {}
  forJob(job: Job) { return new PiJobTools(this.host, this.appRoot, job); }
  async forward(request: IncomingMessage, route: string) {
    const { lease } = this.leases.resolveTool(request);
    if (!lease.tools) throw unavailable();
    const tools = lease.tools;
    const signal = lease.controller.signal;
    let rejectRevoked!: () => void;
    const revoked = new Promise<never>((_, reject) => {
      rejectRevoked = () => reject(revokedLease());
    });
    signal.addEventListener("abort", rejectRevoked, { once: true });
    const detach = () => signal.removeEventListener("abort", rejectRevoked);
    try {
      const body = await Promise.race([readJsonBody(request), revoked]);
      this.leases.resolveTool(request);
      if (route === "list" && !tools.taskOpen()) return { tools: [] };
      const check = () => {
        if (!tools.taskOpen()) throw revokedLease();
        this.leases.resolveTool(request);
      };
      const pending = tools.handle(route, body, check, detach).finally(() => this.pending.delete(pending));
      this.pending.add(pending);
      return await Promise.race([pending, revoked]);
    } finally { detach(); }
  }
  async drain() { await Promise.allSettled(this.pending); }
}
