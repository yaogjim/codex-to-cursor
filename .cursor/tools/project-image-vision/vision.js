const fs = require("fs");
const path = require("path");

const DEFAULT_BASE_URL = (process.env.OPENAI_BASE_URL || "").replace(/\/$/, "");
const DEFAULT_MODEL = process.env.OPENAI_MODEL || "gpt5.4-xhigh";
const DEFAULT_PROMPT =
  process.env.OPENAI_PROMPT || "请识别这张图片，并用中文描述主要内容。";
const DEFAULT_API_KEY = process.env.OPENAI_API_KEY || "";
const DEFAULT_TEMPERATURE = Number(process.env.OPENAI_TEMPERATURE || 0.2);
const DEFAULT_MAX_TOKENS = Number(process.env.OPENAI_MAX_TOKENS || 1024);

function printUsage() {
  console.log("Usage: node vision.js <image-path> [prompt]");
  console.log("Example: node vision.js ./1.png");
  console.log("Example: node vision.js ./1.png \"请描述图片内容\"");
  console.log("");
  console.log("Required env vars:");
  console.log("  OPENAI_BASE_URL=https://your-api.example.com");
  console.log("  OPENAI_API_KEY=your_api_key");
  console.log("Optional env vars:");
  console.log("  OPENAI_MODEL=gpt5.4-xhigh");
  console.log("  OPENAI_PROMPT=请识别这张图片，并用中文描述主要内容。");
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const mimeTypes = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
  };

  return mimeTypes[ext] || "application/octet-stream";
}

function extractText(data, fallbackText) {
  const content = data?.choices?.[0]?.message?.content;

  if (typeof content === "string" && content.trim()) {
    return content.trim();
  }

  if (Array.isArray(content)) {
    const text = content
      .map((item) => {
        if (typeof item === "string") return item;
        if (item?.type === "text") return item.text || "";
        return "";
      })
      .join("\n")
      .trim();

    if (text) {
      return text;
    }
  }

  if (typeof data?.output_text === "string" && data.output_text.trim()) {
    return data.output_text.trim();
  }

  return fallbackText;
}

function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || "").trim().replace(/\/$/, "");
}

function buildRequestUrl(baseUrl) {
  const normalized = normalizeBaseUrl(baseUrl);

  if (!normalized) {
    throw new Error("Missing OPENAI_BASE_URL. Please set it in your shell environment or workspace .env file.");
  }

  if (normalized.endsWith("/chat/completions")) {
    return normalized;
  }

  if (normalized.endsWith("/v1")) {
    return normalized + "/chat/completions";
  }

  return normalized + "/v1/chat/completions";
}

function validateApiKey(apiKey) {
  if (!apiKey || String(apiKey).startsWith("__FILL_")) {
    throw new Error("Missing OPENAI_API_KEY. Please set it in your shell environment or workspace .env file.");
  }
}

function resolveImagePath(imagePath, cwd = process.cwd()) {
  const resolvedPath = path.resolve(cwd, imagePath);

  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Image not found: ${resolvedPath}`);
  }

  const mimeType = getMimeType(resolvedPath);
  if (!mimeType.startsWith("image/")) {
    throw new Error(`Unsupported image type: ${path.extname(resolvedPath) || "unknown"}`);
  }

  return { resolvedPath, mimeType };
}

async function analyzeImage({
  imagePath,
  prompt = DEFAULT_PROMPT,
  baseUrl = DEFAULT_BASE_URL,
  apiKey = DEFAULT_API_KEY,
  model = DEFAULT_MODEL,
  temperature = DEFAULT_TEMPERATURE,
  max_tokens = DEFAULT_MAX_TOKENS,
  cwd = process.cwd(),
} = {}) {
  if (!imagePath) {
    throw new Error("imagePath is required");
  }

  validateApiKey(apiKey);

  const requestUrl = buildRequestUrl(baseUrl);
  const { resolvedPath, mimeType } = resolveImagePath(imagePath, cwd);
  const imageBase64 = fs.readFileSync(resolvedPath).toString("base64");
  const imageDataUrl = `data:${mimeType};base64,${imageBase64}`;

  const response = await fetch(requestUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: prompt,
            },
            {
              type: "image_url",
              image_url: {
                url: imageDataUrl,
              },
            },
          ],
        },
      ],
      temperature,
      max_tokens,
    }),
  });

  const rawText = await response.text();
  let data = null;

  try {
    data = rawText ? JSON.parse(rawText) : null;
  } catch {
    data = null;
  }

  if (!response.ok) {
    const detail = data ? JSON.stringify(data, null, 2) : rawText;
    throw new Error(`Request failed: ${response.status} ${response.statusText}\n${detail}`);
  }

  const result = extractText(data, rawText);
  if (!result) {
    const detail = data ? JSON.stringify(data, null, 2) : rawText;
    throw new Error(`The API returned no readable text.\n${detail}`);
  }

  return {
    result,
    raw: data,
    requestUrl,
    resolvedPath,
    model,
  };
}

async function main() {
  const [, , imagePath, ...promptParts] = process.argv;

  if (!imagePath) {
    printUsage();
    process.exit(1);
  }

  const prompt = promptParts.join(" ").trim() || DEFAULT_PROMPT;
  const { result } = await analyzeImage({ imagePath, prompt });
  console.log(result);
}

if (require.main === module) {
  main().catch((error) => {
    console.error("Request error:", error?.message || error);
    process.exit(1);
  });
}

module.exports = {
  analyzeImage,
  buildRequestUrl,
  DEFAULT_MODEL,
  DEFAULT_PROMPT,
  extractText,
  getMimeType,
  resolveImagePath,
};
