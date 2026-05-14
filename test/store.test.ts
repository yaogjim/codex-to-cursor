import assert from "node:assert/strict";
import test from "node:test";
import { MemoryResponseStateStore } from "../src/store";
import { StoredResponseRecord } from "../src/types";

function record(id: string, content: string = "ok"): StoredResponseRecord {
  return {
    id,
    createdAt: 1,
    expiresAt: Date.now() + 60_000,
    store: true,
    messages: [
      {
        role: "user",
        content,
      },
    ],
  };
}

test("MemoryResponseStateStore evicts least recently used records when max records is exceeded", () => {
  const store = new MemoryResponseStateStore({
    maxRecords: 2,
    maxBytes: 1024 * 1024,
    maxRecordBytes: 1024 * 1024,
  });

  assert.equal(store.set(record("a")), true);
  assert.equal(store.set(record("b")), true);
  assert.ok(store.get("a"));
  assert.equal(store.set(record("c")), true);

  assert.ok(store.get("a"));
  assert.equal(store.get("b"), undefined);
  assert.ok(store.get("c"));
});

test("MemoryResponseStateStore skips records larger than maxRecordBytes", () => {
  const store = new MemoryResponseStateStore({
    maxRecords: 10,
    maxBytes: 1024 * 1024,
    maxRecordBytes: 128,
  });

  assert.equal(store.set(record("too_large", "x".repeat(1024))), false);
  assert.equal(store.get("too_large"), undefined);
});

test("MemoryResponseStateStore evicts oldest records to stay under maxBytes", () => {
  const store = new MemoryResponseStateStore({
    maxRecords: 10,
    maxBytes: 900,
    maxRecordBytes: 1024,
  });

  assert.equal(store.set(record("a", "a".repeat(300))), true);
  assert.equal(store.set(record("b", "b".repeat(300))), true);
  assert.equal(store.set(record("c", "c".repeat(300))), true);

  assert.equal(store.get("a"), undefined);
  assert.ok(store.get("b"));
  assert.ok(store.get("c"));
});
