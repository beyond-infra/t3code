import type { DesktopBridge } from "@t3tools/contracts";

type SyncFile = Parameters<DesktopBridge["syncDirectory"]>[0]["files"][number];
type SyncManifest = {
  files: readonly Omit<SyncFile, "url">[];
  directories: readonly string[];
  symlinks: readonly { path: string; target: string }[];
};

type SyncDependencies = {
  sync: DesktopBridge["syncDirectory"];
  loadManifest: () => Promise<SyncManifest>;
  createUrl: (path: string) => Promise<string>;
  onProgress: (done: number, total: number) => void;
};

/** Orchestrates a single pull, requesting a signed URL only for each changed file. */
export async function runDirectorySync(deps: SyncDependencies): Promise<number | null> {
  const started = await deps.sync({ files: [], directories: [], symlinks: [] });
  if (!started) return null;
  let transferredFiles = 0;
  try {
    const manifest = await deps.loadManifest();
    const initialized = await deps.sync({
      sessionId: started.sessionId,
      files: [],
      directories: manifest.directories,
      symlinks: manifest.symlinks,
    });
    if (!initialized) throw new Error("Sync session ended.");
    deps.onProgress(0, manifest.files.length);
    for (const [index, file] of manifest.files.entries()) {
      const checked = await deps.sync({
        sessionId: started.sessionId,
        checkOnly: true,
        files: [{ ...file, url: "" }],
        directories: [],
        symlinks: [],
      });
      if (!checked) throw new Error("Sync session ended.");
      if (checked.needsTransfer) {
        const url = await deps.createUrl(file.path);
        const done = await deps.sync({
          sessionId: started.sessionId,
          files: [{ ...file, url }],
          directories: [],
          symlinks: [],
        });
        if (!done) throw new Error("Sync session ended.");
        transferredFiles += done.transferredFiles;
      }
      deps.onProgress(index + 1, manifest.files.length);
    }
    return transferredFiles;
  } finally {
    await deps
      .sync({
        sessionId: started.sessionId,
        finish: true,
        files: [],
        directories: [],
        symlinks: [],
      })
      .catch(() => {});
  }
}
