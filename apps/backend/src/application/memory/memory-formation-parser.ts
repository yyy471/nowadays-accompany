import { memoryFormationResponseSchema, type MemoryFormationResponse } from "../../domain/memory.js";
import { MemoryOperationInvalidError } from "../../domain/errors.js";

export type FormationDomain = keyof MemoryFormationResponse;
export type FormationIssue = { path: string; code: string };
const shape = memoryFormationResponseSchema.shape;
const limits = { operations: 100, decisions: 50, characterThreads: 8, threadChanges: 8, learnedPreferences: 8, peerUpdates: 8 };
const domains = Object.keys(limits) as FormationDomain[];

/** 信封按整次调用校验。域内只留下通过原契约的条目，保留原数组下标用于定位。 */
export function parseFormationResponse(raw: unknown, capacity?: number) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !domains.some(d => Object.hasOwn(raw, d)) ||
    Object.keys(raw).some(key => !Object.hasOwn(limits, key)))
    throw new MemoryOperationInvalidError("整理模型信封无效");
  if (JSON.stringify(raw).length > (capacity ?? 1_000_000)) throw new MemoryOperationInvalidError("整理输出超出容量");
  const input = raw as Record<string, unknown>;
  const issues: FormationIssue[] = [];
  const groups: { path: string; value: MemoryFormationResponse }[] = [];
  const valid: MemoryFormationResponse = { operations: [] };
  for (const domain of domains) {
    const array = input[domain];
    if (array === undefined && domain !== "operations") continue;
    if (!Array.isArray(array)) { issues.push({ path: domain, code: "MEMORY_DOMAIN_INVALID" }); continue; }
    if (array.length > limits[domain]) throw new MemoryOperationInvalidError("整理输出条目超限", { domain });
    const schema = domain === "operations" ? shape.operations.element : shape[domain].unwrap().element;
    const accepted: unknown[] = [];
    const peers = new Map<string, MemoryFormationResponse>();
    for (const [index, item] of array.entries()) {
      const path = domain + "." + index;
      const parsed = schema.safeParse(item);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) issues.push({ path: [path, ...issue.path].join("."), code: issue.code });
        continue;
      }
      accepted.push(parsed.data);
      const value = { operations: [], [domain]: [parsed.data] } as MemoryFormationResponse;
      // 同一轮互聊的提议与认领可以使用局部编号，不能拆成两个互不可见的提交。
      const peer = value.peerUpdates?.[0];
      const parent = peer?.previousId && peers.get(peer.previousId);
      if (parent && peer) parent.peerUpdates!.push(peer);
      else groups.push({ path, value });
      if (peer?.localKey) peers.set(peer.localKey, parent || value);
    }
    Object.assign(valid, { [domain]: accepted });
  }
  if (!groups.length && issues.length && !Array.isArray(input.operations))
    throw new MemoryOperationInvalidError("整理模型没有合法条目", issues);
  return { valid, issues, groups };
}
