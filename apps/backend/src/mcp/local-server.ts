import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { runScopedProcess } from "../infra/process-tree.js";

const args = process.argv.slice(2);
let mode: "workspace" | "command";
if (args.length === 0) {
  mode = "workspace";
} else if (args.length === 2 && args[0] === "--mode" && (args[1] === "workspace" || args[1] === "command")) {
  mode = args[1];
} else {
  console.error("INVALID_MCP_MODE");
  process.exit(1);
}
const workspace = process.env.NOWADAYS_WORKSPACE;
if (!workspace) {
  console.error("NOWADAYS_WORKSPACE is required");
  process.exit(1);
}
const root = fs.realpathSync(path.resolve(workspace));
const MAX_TEXT_BYTES = 1_000_000;

const server = new McpServer({
  name: "nowadays-local-tools",
  version: "0.1.0",
});

if (mode === "workspace") {
  server.registerTool(
    "workspace_read",
    {
      description:
        "Read a UTF-8 text file inside the role workspace. Paths are relative to the workspace root.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        path: z.string().min(1),
      },
    },
    async ({ path: relativePath }) => {
      const target = safePath(relativePath, true);
      const { bytes, prefix } = readPrefix(target, MAX_TEXT_BYTES + 1);
      return jsonResult({
        ok: true,
        path: relativePath,
        bytes,
        truncated: prefix.length > MAX_TEXT_BYTES,
        content: prefix.subarray(0, MAX_TEXT_BYTES).toString("utf8"),
      });
    },
  );

  server.registerTool(
    "workspace_write",
    {
      description:
        "Write or append UTF-8 text to a file inside the role workspace. Missing parent directories are created.",
      annotations: { readOnlyHint: false },
      inputSchema: {
        path: z.string().min(1),
        content: z.string(),
        append: z.boolean().optional(),
      },
    },
    async ({ path: relativePath, content, append }) => {
      const target = safePath(relativePath, false);
      const directory = path.dirname(target);
      fs.mkdirSync(directory, { recursive: true });
      assertInsideWorkspace(fs.realpathSync(directory));
      if (append) {
        fs.appendFileSync(target, content, "utf8");
      } else {
        fs.writeFileSync(target, content, "utf8");
      }
      return jsonResult({
        ok: true,
        path: relativePath,
        bytes: Buffer.byteLength(content, "utf8"),
        append: append === true,
      });
    },
  );

  server.registerTool(
    "workspace_search",
    {
      description:
        "Search file names and UTF-8 text contents under a workspace directory. Returns matching paths and lines.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        query: z.string().min(1),
        path: z.string().optional(),
        maxResults: z.number().int().min(1).max(200).optional(),
      },
    },
    async ({ query, path: relativePath, maxResults }) => {
      const searchRoot = safePath(relativePath ?? ".", true);
      if (!fs.statSync(searchRoot).isDirectory()) {
        throw new Error("NOT_A_DIRECTORY");
      }
      const limit = maxResults ?? 50;
      const lower = query.toLowerCase();
      const matches: Array<{ path: string; line?: number; text?: string }> = [];
      let visited = 0;
      let truncated = false;
      const walk = (directory: string, depth: number): void => {
        if (matches.length >= limit || visited > 2000 || depth > 12) {
          truncated = true;
          return;
        }
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          if (matches.length >= limit) {
            truncated = true;
            return;
          }
          if (entry.name === "node_modules" || entry.name === ".git") {
            continue;
          }
          const absolute = path.join(directory, entry.name);
          const relative = path
            .relative(root, absolute)
            .split(path.sep)
            .join("/");
          if (entry.isDirectory()) {
            walk(absolute, depth + 1);
            continue;
          }
          if (!entry.isFile()) {
            continue;
          }
          visited += 1;
          if (entry.name.toLowerCase().includes(lower)) {
            matches.push({ path: relative });
            if (matches.length >= limit) {
              truncated = true;
              return;
            }
          }
          const stat = fs.statSync(absolute);
          if (stat.size > MAX_TEXT_BYTES) {
            continue;
          }
          let text: string;
          try {
            text = fs.readFileSync(absolute, "utf8");
          } catch {
            continue;
          }
          if (text.includes("\u0000")) {
            continue;
          }
          const lines = text.split(/\r?\n/);
          for (let index = 0; index < lines.length; index += 1) {
            if (lines[index]?.toLowerCase().includes(lower)) {
              matches.push({
                path: relative,
                line: index + 1,
                text: (lines[index] ?? "").slice(0, 500),
              });
              if (matches.length >= limit) {
                truncated = true;
                return;
              }
            }
          }
        }
      };
      walk(searchRoot, 0);
      return jsonResult({
        ok: true,
        root: path.relative(root, searchRoot).split(path.sep).join("/") || ".",
        matches,
        truncated,
      });
    },
  );
} else {
  server.registerTool(
    "command_run",
    {
      description:
        "Run a command directly inside the role workspace. The command runs with the current user permissions and a minimal environment; output is captured.",
      inputSchema: {
        command: z.string().min(1),
        args: z.array(z.string()).optional(),
        cwd: z.string().optional(),
        timeoutMs: z.number().int().min(1000).max(120_000).optional(),
      },
    },
    async ({ command, args, cwd, timeoutMs }) => {
      const workingDirectory = safePath(cwd ?? ".", true);
      if (!fs.statSync(workingDirectory).isDirectory()) {
        throw new Error("NOT_A_DIRECTORY");
      }
      return jsonResult(
        await runCommand(
          command,
          args ?? [],
          workingDirectory,
          timeoutMs ?? 30_000,
        ),
      );
    },
  );
}

/** 只读取限定前缀；短读时继续，直到读满或到达文件末尾。 */
function readPrefix(
  target: string,
  maxBytes: number,
): { bytes: number; prefix: Buffer } {
  const descriptor = fs.openSync(target, "r");
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) {
      throw new Error("NOT_A_FILE");
    }
    const buffer = Buffer.allocUnsafe(maxBytes);
    let total = 0;
    while (total < maxBytes) {
      const read = fs.readSync(
        descriptor,
        buffer,
        total,
        maxBytes - total,
        null,
      );
      if (read <= 0) {
        break;
      }
      total += read;
    }
    return { bytes: stat.size, prefix: buffer.subarray(0, total) };
  } finally {
    fs.closeSync(descriptor);
  }
}

function safePath(relativePath: string, mustExist: boolean): string {
  if (path.isAbsolute(relativePath)) {
    throw new Error("PATH_OUTSIDE_WORKSPACE");
  }
  const target = path.resolve(root, relativePath);
  if (!isInsideWorkspace(target)) {
    throw new Error("PATH_OUTSIDE_WORKSPACE");
  }
  const targetStat = lstatIfExists(target);
  if (targetStat !== null) {
    let real: string;
    try {
      real = fs.realpathSync(target);
    } catch {
      throw new Error("PATH_OUTSIDE_WORKSPACE");
    }
    assertInsideWorkspace(real);
    return real;
  }
  if (mustExist) {
    throw new Error("PATH_NOT_FOUND");
  }
  let ancestor = path.dirname(target);
  while (true) {
    if (lstatIfExists(ancestor) !== null) {
      let real: string;
      try {
        real = fs.realpathSync(ancestor);
      } catch {
        throw new Error("PATH_OUTSIDE_WORKSPACE");
      }
      assertInsideWorkspace(real);
      break;
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) {
      throw new Error("PATH_OUTSIDE_WORKSPACE");
    }
    ancestor = parent;
  }
  return target;
}

function lstatIfExists(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function isInsideWorkspace(target: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`);
}

function assertInsideWorkspace(target: string): void {
  if (!isInsideWorkspace(target)) {
    throw new Error("PATH_OUTSIDE_WORKSPACE");
  }
}

function jsonResult(payload: unknown): {
  content: Array<{ type: "text"; text: string }>;
} {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

function commandEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const allowed = process.platform === "win32"
    ? ["SystemRoot", "ComSpec", "PATHEXT", "TEMP", "TMP"]
    : ["HOME", "TMPDIR", "LANG"];
  for (const name of allowed) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  env.PATH = [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter);
  env.NOWADAYS_WORKSPACE = root;
  return env;
}

function runCommand(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
  error?: string;
}> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let truncated = false;
    const append = (current: string, chunk: Buffer): string => {
      const next = current + chunk.toString("utf8");
      if (next.length > MAX_TEXT_BYTES) {
        truncated = true;
        return next.slice(0, MAX_TEXT_BYTES);
      }
      return next;
    };
    runScopedProcess({
      command, args, cwd, env: commandEnvironment(), timeoutMs, timeoutSignal: "SIGTERM",
      onOutput: (stream, chunk) => {
        if (stream === "stdout") stdout = append(stdout, chunk);
        else stderr = append(stderr, chunk);
      },
      onError: (error) => resolve({
        ok: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        stdout,
        stderr,
        truncated,
        error: error.message,
      }),
      onClose: ({ code, signal, timedOut }) => resolve({
        ok: code === 0 && !timedOut,
        exitCode: code,
        signal,
        timedOut,
        stdout,
        stderr,
        truncated,
      }),
    });
  });
}

const transport = new StdioServerTransport();
await server.connect(transport);
