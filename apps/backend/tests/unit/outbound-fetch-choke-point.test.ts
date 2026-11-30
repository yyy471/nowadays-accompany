import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * DL-209：出站请求只允许从 `src/model/outbound-fetch.ts` 发起。
 *
 * 酒馆那套之所以稳，一半在结构：替换 `http(s).globalAgent` 后不存在“漏传代理”。
 * 我们保留显式分派器，用这条静态检查补上同样的保障——新增调用点若直接写
 * `fetch(...)`，这里会失败并指出文件。
 */
const SRC = path.resolve(fileURLToPath(new URL("../../src", import.meta.url)));
const ALLOWED = path.join(SRC, "model", "outbound-fetch.ts");

function sourceFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(full);
  }
  return files;
}

/** 去掉注释后再找裸 `fetch(`，避免文档注释里的示例触发误报。 */
function bareFetchCalls(source: string): number {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  const matches = stripped.match(/(^|[^A-Za-z0-9_.$])fetch\s*\(/g);
  return matches === null ? 0 : matches.length;
}

test("全仓只有唯一出口调用 fetch，新增出站请求不会漏掉代理", () => {
  const offenders: string[] = [];
  let allowedCalls = 0;
  for (const file of sourceFiles(SRC)) {
    const calls = bareFetchCalls(fs.readFileSync(file, "utf8"));
    if (calls === 0) continue;
    if (file === ALLOWED) {
      allowedCalls += calls;
      continue;
    }
    offenders.push(`${path.relative(SRC, file)} (${calls})`);
  }
  assert.deepEqual(
    offenders,
    [],
    `以下文件绕过出站入口直接调用 fetch，请改用 outboundFetch：${offenders.join("、")}`,
  );
  assert.equal(allowedCalls, 1, "出站入口应只在 outbound-fetch.ts 出现一次 fetch 调用");
});
