import { McpToolClient, type McpServerConfig, type McpToolInfo } from "./client.js";
import { maskMcpPrivateText, mcpPrivateValues } from "./tool-catalog.js";
import { resolveLink } from "./story-pages.js";
import type { OutboundNetwork } from "../model/outbound-network.js";

export function webSearchTool(tools: McpToolInfo[]) {
  for (const tool of tools) {
    if (tool.readOnlyHint === false || !/^(?:(?:web|internet|bing|brave|google|duckduckgo|tavily|exa|online|search)[_-])?(?:web[_-])?search(?:[_-](?:web|exa))?$/iu.test(tool.name)) continue;
    const schema = tool.inputSchema as { properties?: Record<string, { type?: string }>; required?: string[] };
    const key = ["query", "q", "search_query"].find(k => schema?.properties?.[k]?.type === "string");
    if (key && (schema.required ?? []).every(k => key === k)) return { name: tool.name, key };
  }
  return undefined;
}

/** 明确指定的检索服务只收到作品名与固定检索词。返回值提取链接，不采用摘要或远端工具指令。 */
export async function searchLinks(config: McpServerConfig, query: string, network: OutboundNetwork, signal: AbortSignal) {
  const client = await McpToolClient.connect(config, { signal, outbound: network, isolatedEnv: true, timeoutMs: 5000 });
  try {
    const tool = webSearchTool(await client.listTools({ signal }));
    signal.throwIfAborted();
    if (!tool) return [];
    const result = await client.callTool(tool.name, { [tool.key]: query }, { signal, timeoutMs: 7000 });
    if (result.isError) return [];
    const text = maskMcpPrivateText(JSON.stringify(result.structuredContent ?? result.content ?? "").slice(0, 120000), mcpPrivateValues(config));
    return (text.match(/https?:\/\/[^\s<>"'\\)\]]+/giu) ?? []).flatMap(s => {
      const link = resolveLink(s);
      return link && !s.includes("[redacted") ? [link] : [];
    });
  } finally { await client.close().catch(() => {}); }
}
