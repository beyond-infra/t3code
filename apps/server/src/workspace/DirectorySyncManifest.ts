// @effect-diagnostics nodeBuiltinImport:off - File descriptor checks and streaming hashes require Node filesystem APIs.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

export interface DirectorySyncFile {
  path: string;
  size: number;
  sha256: string;
  mode: number;
  mtimeMs: number;
}

/** Build a content manifest for regular files beneath a workspace directory. */
export async function createDirectorySyncManifest(
  workspace: string,
  requestedDirectory: string,
): Promise<{
  files: DirectorySyncFile[];
  directories: string[];
  symlinks: { path: string; target: string }[];
}> {
  const root = await realpath(workspace);
  const requested = resolve(root, requestedDirectory);
  const pathFromRoot = relative(root, requested);
  if (isAbsolute(pathFromRoot) || pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`)) {
    throw new Error("Directory is outside the workspace");
  }
  let cursor = root;
  for (const part of pathFromRoot.split(sep).filter(Boolean)) {
    cursor = resolve(cursor, part);
    const entry = await lstat(cursor);
    if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error("Invalid directory");
  }
  const files: DirectorySyncFile[] = [];
  const directories: string[] = [];
  const symlinks: { path: string; target: string }[] = [];
  async function scan(directory: string, prefix: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        directories.push(path);
        await scan(absolute, path);
      } else if (entry.isFile()) {
        const before = await lstat(absolute);
        if (!before.isFile() || before.isSymbolicLink()) throw new Error(`File changed: ${path}`);
        const hash = createHash("sha256");
        const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const opened = await handle.stat();
          if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev) {
            throw new Error(`File changed: ${path}`);
          }
          for await (const chunk of handle.createReadStream({ autoClose: false }))
            hash.update(chunk);
        } finally {
          await handle.close();
        }
        const after = await lstat(absolute);
        if (
          !after.isFile() ||
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs ||
          before.ino !== after.ino
        ) {
          throw new Error(`File changed: ${path}`);
        }
        files.push({
          path,
          size: after.size,
          sha256: hash.digest("hex"),
          mode: after.mode & 0o777,
          mtimeMs: after.mtimeMs,
        });
      } else if (entry.isSymbolicLink()) {
        symlinks.push({ path, target: await readlink(absolute) });
      } else {
        throw new Error(`Unsupported filesystem entry: ${path}`);
      }
    }
  }
  await scan(requested, "");
  return { files, directories, symlinks };
}
