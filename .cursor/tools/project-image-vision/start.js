#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const toolDir = __dirname;
const workspaceRoot = process.env.WORKSPACE_ROOT || path.resolve(toolDir, "../../..");

function log(message) {
  process.stderr.write(`${message}\n`);
}

function stripWrappingQuotes(value) {
  if (!value) {
    return value;
  }

  const first = value[0];
  const last = value[value.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    return value.slice(1, -1);
  }

  return value;
}

function parseDotEnv(contents) {
  const parsed = {};

  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const normalized = line.replace(/^export\s+/, "");
    const separatorIndex = normalized.indexOf("=");
    if (separatorIndex <= 0) {
      continue;
    }

    const key = normalized.slice(0, separatorIndex).trim();
    const value = stripWrappingQuotes(normalized.slice(separatorIndex + 1).trim());
    parsed[key] = value;
  }

  return parsed;
}

function loadWorkspaceEnv(rootDir) {
  const envPath = path.join(rootDir, ".env");
  if (!fs.existsSync(envPath)) {
    return;
  }

  const envFile = fs.readFileSync(envPath, "utf8");
  const values = parseDotEnv(envFile);

  for (const [key, value] of Object.entries(values)) {
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

function resolveFromToolDir(specifier) {
  return require.resolve(specifier, { paths: [toolDir] });
}

function ensureDependenciesInstalled() {
  const requiredSpecifiers = [
    "@modelcontextprotocol/sdk/server/mcp.js",
    "@modelcontextprotocol/sdk/server/stdio.js",
    "zod",
  ];

  const missing = requiredSpecifiers.filter((specifier) => {
    try {
      resolveFromToolDir(specifier);
      return false;
    } catch {
      return true;
    }
  });

  if (!missing.length) {
    return;
  }

  const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
  log(`Installing MCP dependencies: ${missing.join(", ")}`);

  const install = spawnSync(npmCommand, ["ci"], {
    cwd: toolDir,
    env: process.env,
    stdio: "inherit",
  });

  if (install.error) {
    throw install.error;
  }
  if (install.status !== 0) {
    throw new Error(`npm ci failed with exit code ${install.status}`);
  }

  for (const specifier of requiredSpecifiers) {
    resolveFromToolDir(specifier);
  }
}

function main() {
  loadWorkspaceEnv(workspaceRoot);
  ensureDependenciesInstalled();
  process.chdir(toolDir);
  process.env.WORKSPACE_ROOT = workspaceRoot;
  require(path.join(toolDir, "server.js"));
}

main();
