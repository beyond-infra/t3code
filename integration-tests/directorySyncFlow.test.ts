import { strict as assert } from "node:assert";
import { test } from "node:test";
import { runDirectorySync } from "../apps/web/src/components/files/directorySyncFlow.ts";

test("signs and transfers only changed files and closes the session", async () => {
  const calls: string[] = [];
  const file = (path: string) => ({
    path,
    size: 1,
    sha256: "a".repeat(64),
    mode: 0o644,
    mtimeMs: 1,
  });
  const result = await runDirectorySync({
    sync: async (input) => {
      if (input.finish) {
        calls.push("finish");
        return { sessionId: "s", transferredFiles: 0, transferredBytes: 0 };
      }
      if (!input.sessionId) {
        calls.push("choose");
        return { sessionId: "s", transferredFiles: 0, transferredBytes: 0 };
      }
      if (input.checkOnly) {
        calls.push(`check:${input.files[0]!.path}`);
        return {
          sessionId: "s",
          transferredFiles: 0,
          transferredBytes: 0,
          needsTransfer: input.files[0]!.path === "changed",
        };
      }
      if (input.files.length) {
        calls.push(`transfer:${input.files[0]!.path}`);
        return { sessionId: "s", transferredFiles: 1, transferredBytes: 1 };
      }
      calls.push("initialize");
      return { sessionId: "s", transferredFiles: 0, transferredBytes: 0 };
    },
    loadManifest: async () => ({
      files: [file("unchanged"), file("changed")],
      directories: [],
      symlinks: [],
    }),
    createUrl: async (path) => {
      calls.push(`sign:${path}`);
      return "http://example/api/assets/token/file";
    },
    onProgress: () => {},
  });
  assert.equal(result, 1);
  assert.deepEqual(calls, [
    "choose",
    "initialize",
    "check:unchanged",
    "check:changed",
    "sign:changed",
    "transfer:changed",
    "finish",
  ]);
});

test("closes the session when requesting a signed URL fails", async () => {
  let closed = false;
  await assert.rejects(
    runDirectorySync({
      sync: async (input) => {
        if (input.finish) closed = true;
        return {
          sessionId: "s",
          transferredFiles: 0,
          transferredBytes: 0,
          needsTransfer: input.checkOnly,
        };
      },
      loadManifest: async () => ({
        files: [{ path: "x", size: 0, sha256: "a".repeat(64), mode: 0o644, mtimeMs: 1 }],
        directories: [],
        symlinks: [],
      }),
      createUrl: async () => {
        throw new Error("offline");
      },
      onProgress: () => {},
    }),
    /offline/,
  );
  assert.equal(closed, true);
});
