import { loadConfig, loadEnvFile } from "./config";
import { buildApp } from "./server";
import { MemoryResponseStateStore } from "./store";

async function main(): Promise<void> {
  loadEnvFile();
  const config = loadConfig();
  const store = new MemoryResponseStateStore({
    maxRecords: config.stateMaxRecords,
    maxBytes: config.stateMaxBytes,
    maxRecordBytes: config.stateMaxRecordBytes,
  });
  const app = buildApp({
    config,
    store,
  });

  const gcInterval = setInterval(() => {
    store.gc();
  }, 60_000);
  gcInterval.unref();

  await app.listen({
    port: config.port,
    host: "0.0.0.0",
  });

  app.log.info(
    {
      port: config.port,
      hasConfiguredApiKey: Boolean(config.openAiApiKey),
      bodyLimitBytes: config.bodyLimitBytes,
    },
    "responses proxy listening",
  );
}

void main();
