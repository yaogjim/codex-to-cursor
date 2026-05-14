import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { resolveImagePath } = require("../.cursor/tools/project-image-vision/vision.js");

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d,
]);

function withWorkspace(fn: (paths: { root: string; workspace: string; outside: string }) => void) {
  const root = mkdtempSync(join(tmpdir(), "project-image-vision-"));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside.png");
  writeFileSync(outside, PNG_BYTES);
  writeFileSync(join(root, "workspace-marker"), "");
  try {
    require("node:fs").mkdirSync(workspace);
    fn({ root, workspace, outside });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("resolveImagePath rejects absolute paths outside the workspace root", () => {
  withWorkspace(({ workspace, outside }) => {
    assert.throws(
      () => resolveImagePath(outside, workspace, { workspaceRoot: workspace }),
      /outside WORKSPACE_ROOT/,
    );
  });
});

test("resolveImagePath rejects symlinks that resolve outside the workspace root", () => {
  withWorkspace(({ workspace, outside }) => {
    const link = join(workspace, "linked.png");
    symlinkSync(outside, link);

    assert.throws(
      () => resolveImagePath("linked.png", workspace, { workspaceRoot: workspace }),
      /outside WORKSPACE_ROOT/,
    );
  });
});

test("resolveImagePath rejects files whose bytes are not a supported image", () => {
  withWorkspace(({ workspace }) => {
    writeFileSync(join(workspace, "fake.png"), Buffer.from("not really an image"));

    assert.throws(
      () => resolveImagePath("fake.png", workspace, { workspaceRoot: workspace }),
      /not a supported image/,
    );
  });
});

test("resolveImagePath rejects images larger than maxBytes", () => {
  withWorkspace(({ workspace }) => {
    writeFileSync(join(workspace, "large.png"), Buffer.concat([PNG_BYTES, Buffer.alloc(128)]));

    assert.throws(
      () => resolveImagePath("large.png", workspace, { workspaceRoot: workspace, maxBytes: 16 }),
      /exceeds maximum size/,
    );
  });
});

test("resolveImagePath accepts valid images inside the workspace root", () => {
  withWorkspace(({ workspace }) => {
    writeFileSync(join(workspace, "ok.png"), PNG_BYTES);

    const resolved = resolveImagePath("ok.png", workspace, { workspaceRoot: workspace });

    assert.equal(resolved.mimeType, "image/png");
    assert.match(resolved.resolvedPath, /ok\.png$/);
  });
});
