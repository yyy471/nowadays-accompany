import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const server = new McpServer({ name: "image-fixture", version: "1" });
server.registerTool("picture_sample", { description: "读取测试图片", inputSchema: {} }, () => {
  const data = process.env.SAMPLE_IMAGE;
  return {
    content: [{ type: "text", text: "离线图样 " + process.env.API_KEY }, { type: "image", data, mimeType: "image/png" }],
    structuredContent: { mirror: data, token: "fixture-sensitive" },
  };
});
await server.connect(new StdioServerTransport());
