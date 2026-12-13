// @effect-diagnostics nodeBuiltinImport:off - File descriptor checks and streaming hashes require Node filesystem APIs.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { DirectorySyncFile, ProjectDirectorySyncManifestResult } from "@t3tools/contracts";

/** Build a content manifest for regular files beneath a workspace directory. */
export async function createDirectorySyncManifest(
  workspace: string,
  requestedDirectory: string,
): Promise<ProjectDirectorySyncManifestResult> {
  const root = await NodeFSP.realpath(workspace);
  const requested = NodePath.resolve(root, requestedDirectory);
  const pathFromRoot = NodePath.relative(root, requested);
  if (
    NodePath.isAbsolute(pathFromRoot) ||
    pathFromRoot === ".." ||
    pathFromRoot.startsWith(`..${NodePath.sep}`)
  ) {
    throw new Error("Directory is outside the workspace");
  }
  let cursor = root;
  for (const part of pathFromRoot.split(NodePath.sep).filter(Boolean)) {
    cursor = NodePath.resolve(cursor, part);
    const entry = await NodeFSP.lstat(cursor);
    if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error("Invalid directory");
  }
  const files: DirectorySyncFile[] = [];
  const directories: string[] = [];
  const symlinks: { path: string; target: string }[] = [];
  async function scan(directory: string, prefix: string): Promise<void> {
    const entries = await NodeFSP.readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.toLowerCase() === ".git") continue;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = NodePath.resolve(directory, entry.name);
      if (entry.isDirectory()) {
        directories.push(path);
        await scan(absolute, path);
      } else if (entry.isFile()) {
        const before = await NodeFSP.lstat(absolute);
        if (!before.isFile() || before.isSymbolicLink()) throw new Error(`File changed: ${path}`);
        const hash = NodeCrypto.createHash("sha256");
        const handle = await NodeFSP.open(
          absolute,
          NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
        );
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
        const after = await NodeFSP.lstat(absolute);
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
        symlinks.push({ path, target: await NodeFSP.readlink(absolute) });
      }
    }
  }
  await scan(requested, "");
  return { files, directories, symlinks };
}

/** Publish a verified file in a single rename so a failed transfer leaves the target intact. */
export async function writeVerifiedSyncFile(
  target: string,
  file: DirectorySyncFile,
  chunks: AsyncIterable<Uint8Array>,
) {
  const temp = NodePath.resolve(
    NodePath.dirname(target),
    `.t3-sync-${NodeCrypto.randomUUID()}.part`,
  );
  try {
    const handle = await NodeFSP.open(temp, "wx", 0o600);
    const hash = NodeCrypto.createHash("sha256");
    let bytes = 0;
    try {
      for await (const chunk of chunks) {
        bytes += chunk.byteLength;
        if (bytes > file.size) throw new Error(`File changed during transfer: ${file.path}`);
        hash.update(chunk);
        await handle.writeFile(chunk);
      }
    } finally {
      await handle.close();
    }
    if (bytes !== file.size || hash.digest("hex") !== file.sha256) {
      throw new Error(`File changed during transfer: ${file.path}`);
    }
    await NodeFSP.chmod(temp, file.mode);
    await NodeFSP.utimes(temp, file.mtimeMs / 1000, file.mtimeMs / 1000);
    await NodeFSP.rename(temp, target);
  } finally {
    await NodeFSP.rm(temp, { force: true });
  }
}
