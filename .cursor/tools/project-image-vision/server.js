#!/usr/bin/env node

const path = require("path");
const { z } = require("zod");
const { analyzeImage, DEFAULT_MODEL, DEFAULT_PROMPT } = require(path.resolve(__dirname, "vision.js"));

async function start() {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");

  const server = new McpServer({
    name: "project-image-vision",
    version: "1.0.0",
  });

  server.tool(
    "analyze_image",
    "识别本地图片内容。遇到任何图片、截图、设计稿、图表或照片时，都应先调用此工具，不要直接读图。",
    {
      imagePath: z.string().describe("要识别的本地图片路径。支持绝对路径，或相对于当前项目根目录的路径。"),
      prompt: z.string().optional().describe("给视觉模型的提示词。默认会要求用中文描述图片。"),
      model: z.string().optional().describe("可选模型名。默认使用 OPENAI_MODEL。"),
    },
    async ({ imagePath, prompt, model }) => {
      try {
        const workspaceRoot = process.env.WORKSPACE_ROOT || process.cwd();
        const resolvedImagePath = path.isAbsolute(imagePath)
          ? imagePath
          : path.resolve(workspaceRoot, imagePath);

        const { result, resolvedPath, requestUrl } = await analyzeImage({
          imagePath: resolvedImagePath,
          prompt: prompt || DEFAULT_PROMPT,
          model: model || DEFAULT_MODEL,
          cwd: workspaceRoot,
        });

        return {
          content: [
            {
              type: "text",
              text: [
                `imagePath: ${resolvedPath}`,
                `model: ${model || DEFAULT_MODEL}`,
                `endpoint: ${requestUrl}`,
                "",
                result,
              ].join("\n"),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `图片识别失败: ${error?.message || error}`,
            },
          ],
        };
      }
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

start().catch((error) => {
  console.error("Failed to start MCP server:", error?.message || error);
  process.exit(1);
});
