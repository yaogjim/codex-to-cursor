const fs = require("fs");
const path = require("path");

const DEFAULT_BASE_URL = (process.env.OPENAI_BASE_URL || "").replace(/\/$/, "");
const DEFAULT_MODEL = process.env.OPENAI_MODEL || "gpt5.4-xhigh";
const DEFAULT_PROMPT =
  process.env.OPENAI_PROMPT || "请识别这张图片，并用中文描述主要内容。";
const DEFAULT_API_KEY = process.env.OPENAI_API_KEY || "";
const DEFAULT_TEMPERATURE = Number(process.env.OPENAI_TEMPERATURE || 0.2);
const DEFAULT_MAX_TOKENS = Number(process.env.OPENAI_MAX_TOKENS || 1024);
const DEFAULT_MAX_IMAGE_BYTES = parsePositiveInteger(
  process.env.MAX_IMAGE_BYTES,
  10 * 1024 * 1024
);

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

function detectMimeType(buffer) {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buffer.length >= 12 &&
    buffer.slice(0, 4).toString("ascii") === "RIFF" &&
    buffer.slice(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (
    buffer.length >= 6 &&
    (buffer.slice(0, 6).toString("ascii") === "GIF87a" ||
      buffer.slice(0, 6).toString("ascii") === "GIF89a")
  ) {
    return "image/gif";
  }
  if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) {
    return "image/bmp";
  }
  return null;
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

function parsePositiveInteger(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error("MAX_IMAGE_BYTES must be a positive integer");
  }
  return parsed;
}

function assertInsideWorkspace(resolvedPath, workspaceRoot) {
  if (resolvedPath !== workspaceRoot && !resolvedPath.startsWith(workspaceRoot + path.sep)) {
    throw new Error(`Image path is outside WORKSPACE_ROOT: ${resolvedPath}`);
  }
}

function resolveImagePath(imagePath, cwd = process.cwd(), options = {}) {
  const workspaceRoot = fs.realpathSync(options.workspaceRoot || cwd);
  const candidatePath = path.isAbsolute(imagePath)
    ? imagePath
    : path.resolve(workspaceRoot, imagePath);

  if (!fs.existsSync(candidatePath)) {
    throw new Error(`Image not found: ${candidatePath}`);
  }

  const resolvedPath = fs.realpathSync(candidatePath);
  assertInsideWorkspace(resolvedPath, workspaceRoot);

  const stat = fs.statSync(resolvedPath);
  if (!stat.isFile()) {
    throw new Error(`Image path is not a file: ${resolvedPath}`);
  }

  const maxBytes = options.maxBytes || DEFAULT_MAX_IMAGE_BYTES;
  if (stat.size > maxBytes) {
    throw new Error(`Image exceeds maximum size: ${stat.size} bytes > ${maxBytes} bytes`);
  }

  const header = fs.readFileSync(resolvedPath, { flag: "r" }).subarray(0, 32);
  const mimeType = detectMimeType(header);
  if (!mimeType) {
    throw new Error(`File is not a supported image: ${resolvedPath}`);
  }

  const extensionMimeType = getMimeType(resolvedPath);
  if (extensionMimeType !== "application/octet-stream" && extensionMimeType !== mimeType) {
    throw new Error(
      `Image extension does not match file contents: ${extensionMimeType} vs ${mimeType}`
    );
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
  const { resolvedPath, mimeType } = resolveImagePath(imagePath, cwd, {
    workspaceRoot: cwd,
    maxBytes: DEFAULT_MAX_IMAGE_BYTES,
  });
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
  detectMimeType,
  DEFAULT_MODEL,
  DEFAULT_PROMPT,
  extractText,
  getMimeType,
  resolveImagePath,
};
