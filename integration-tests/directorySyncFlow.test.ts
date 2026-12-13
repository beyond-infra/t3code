import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import {
  comparisonRows,
  fileDifference,
  runTransferBatch,
  setTransferSelection,
  transferSelection,
  transferTargets,
  type TransferProgress,
  type TransferSide,
} from "../apps/web/src/components/files/directorySyncFlow.ts";

const file = (path: string, sha256: string, mtimeMs: number) => ({
  path,
  sha256,
  mtimeMs,
  size: 1,
  mode: 0o644,
});

NodeTest.test(
  "runs up to four transfers and fills an available slot after an item fails",
  async () => {
    const items = Array.from({ length: 6 }, (_, index) => ({
      path: `file-${index}`,
      kind: "folder" as const,
    }));
    const started = items.map(() => Promise.withResolvers<void>());
    const pending = items.map(() => Promise.withResolvers<void>());
    const progress: TransferProgress[] = [];
    const batch = runTransferBatch(
      items,
      async ({ path }) => {
        const index = items.findIndex((item) => item.path === path);
        started[index]!.resolve();
        await pending[index]!.promise;
      },
      (update) => progress.push(update),
    );

    await started[3]!.promise;
    NodeAssert.deepEqual(
      progress.at(-1)?.activePaths,
      items.slice(0, 4).map(({ path }) => path),
    );
    pending[1]!.reject(new Error("File disappeared"));
    await started[4]!.promise;
    NodeAssert.equal(progress.at(-1)?.processed, 1);
    NodeAssert.deepEqual(progress.at(-1)?.activePaths, ["file-0", "file-2", "file-3", "file-4"]);

    for (const gate of pending) gate.resolve();
    const results = await batch;
    NodeAssert.deepEqual(
      results.map(({ status }) => status),
      ["fulfilled", "rejected", "fulfilled", "fulfilled", "fulfilled", "fulfilled"],
    );
    NodeAssert.ok(progress.every(({ activePaths }) => activePaths.length <= 4));
    NodeAssert.deepEqual(progress.at(-1), { processed: 6, total: 6, activePaths: [] });
  },
);

NodeTest.test("preserves transfer order when destination paths may overlap", async () => {
  for (const paths of [
    ["Set.txt", "set.txt"],
    ["Répertoire", "re\u0301pertoire/child"],
  ]) {
    const items = paths.map((path) => ({ path, kind: "folder" as const }));
    const transferred: string[] = [];
    const activeCounts: number[] = [];
    await runTransferBatch(
      items,
      async ({ path }) => {
        await Promise.resolve();
        transferred.push(path);
      },
      ({ activePaths }) => activeCounts.push(activePaths.length),
    );
    NodeAssert.deepEqual(transferred, paths);
    NodeAssert.deepEqual(activeCounts, [1, 0, 1, 0]);
  }
});

NodeTest.test("aligns entries by relative path and retains one-sided files", () => {
  const result = comparisonRows(
    {
      directories: ["folder"],
      symlinks: [],
      files: [file("folder/report.txt", "new", 2), file("server.txt", "server", 2)],
    },
    {
      directories: ["folder"],
      symlinks: [],
      files: [file("folder/report.txt", "old", 1), file("local.txt", "local", 2)],
    },
  );
  NodeAssert.deepEqual(
    result.groups.get("")?.map((row) => row.path),
    ["folder", "local.txt", "server.txt"],
  );
  NodeAssert.equal(result.changedFolders.has("folder"), true);
  const report = result.groups.get("folder")?.[0];
  NodeAssert.ok(report?.server && report.local);
  NodeAssert.equal(fileDifference(report.server, report.local), "newer");
  NodeAssert.equal(fileDifference(report.local, report.server), "older");
  NodeAssert.equal(
    result.groups.get("")?.find((row) => row.path === "local.txt")?.server,
    undefined,
  );
});

NodeTest.test(
  "uses content equality before timestamps and labels equal-time changes without choosing a winner",
  () => {
    const current = { kind: "file" as const, file: file("report.txt", "same", 100) };
    NodeAssert.equal(
      fileDifference(current, { kind: "file", file: file("report.txt", "same", 200) }),
      "same",
    );
    NodeAssert.equal(
      fileDifference(current, { kind: "file", file: file("report.txt", "other", 100) }),
      "different",
    );
  },
);

NodeTest.test(
  "bulk selection follows the filter and preserves hidden and opposite selections",
  () => {
    const common = file("unchanged.txt", "same", 1);
    const { groups, changedPaths } = comparisonRows(
      {
        directories: ["nested", "empty-server"],
        symlinks: [],
        files: [
          common,
          file("nested/shared.txt", "new", 2),
          file("nested/server.txt", "server", 2),
        ],
      },
      {
        directories: ["nested", "empty-local"],
        symlinks: [],
        files: [common, file("nested/shared.txt", "old", 1), file("nested/local.txt", "local", 2)],
      },
    );
    const server = transferTargets(groups, "server", Infinity).leaves;
    const local = transferTargets(groups, "local", 10).leaves;
    const initial = new Map<string, TransferSide>([
      ["nested/shared.txt", "local"],
      ["unchanged.txt", "server"],
    ]);

    const serverScope = transferSelection(server, initial, "server", changedPaths);
    NodeAssert.deepEqual(serverScope.paths, ["empty-server", "nested/server.txt"]);
    NodeAssert.equal(serverScope.hiddenCount, 1);
    NodeAssert.equal(serverScope.checkedCount, 0);

    const selected = setTransferSelection(initial, serverScope.paths, "server", true, true);
    const serverSelected = transferSelection(server, selected, "server", changedPaths);
    NodeAssert.deepEqual(
      serverSelected.picked.map(({ path }) => path),
      ["empty-server", "nested/server.txt", "unchanged.txt"],
    );
    NodeAssert.equal(serverSelected.checkedCount, 2);
    const localScope = transferSelection(local, selected, "local", changedPaths);
    NodeAssert.deepEqual(localScope.paths, [
      "empty-local",
      "nested/local.txt",
      "nested/shared.txt",
    ]);
    NodeAssert.equal(localScope.checkedCount, 1);

    const cleared = setTransferSelection(selected, serverSelected.paths, "server", false, true);
    NodeAssert.deepEqual(cleared, initial);
    const unfiltered = transferSelection(server, cleared, "server");
    NodeAssert.ok(unfiltered.paths.includes("unchanged.txt"));
    NodeAssert.equal(unfiltered.hiddenCount, 0);
    NodeAssert.deepEqual(
      setTransferSelection(initial, ["nested/shared.txt"], "server", true, true),
      initial,
    );
  },
);

NodeTest.test(
  "selects nested files and empty folders without crossing a file and folder mismatch",
  () => {
    const source = {
      directories: ["docs", "docs/empty", "docs/nested", "docs/blocked"],
      symlinks: [{ path: "docs/link", target: "readme.txt" }],
      files: [
        file("docs/readme.txt", "readme", 2),
        file("docs/nested/changes.txt", "changes", 2),
        file("docs/blocked/hidden.txt", "hidden", 2),
        { ...file("docs/large.bin", "large", 2), size: 100 },
      ],
    };
    const destination = {
      directories: ["docs"],
      symlinks: [],
      files: [file("docs/blocked", "regular-file", 2)],
    };
    const { groups } = comparisonRows(destination, source);
    const upload = transferTargets(groups, "local", 10);
    NodeAssert.deepEqual(
      upload.targets.get("docs")?.map(({ path, kind }) => [path, kind]),
      [
        ["docs/empty", "folder"],
        ["docs/nested/changes.txt", "file"],
        ["docs/readme.txt", "file"],
      ],
    );
    NodeAssert.deepEqual(upload.targets.get("docs/empty"), [
      { path: "docs/empty", kind: "folder" },
    ]);
    NodeAssert.equal(upload.targets.has("docs/blocked/hidden.txt"), false);
    NodeAssert.equal(
      transferTargets(groups, "server", Infinity).targets.has("docs/blocked"),
      false,
    );
  },
);
