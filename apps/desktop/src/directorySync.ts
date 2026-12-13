// @effect-diagnostics nodeBuiltinImport:off - Node streams and filesystem operations preserve incremental transfers.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { WORKSPACE_UPLOAD_MAX_BYTES, type DirectorySyncFile } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeVerifiedSyncFile } from "@t3tools/shared/directorySync";

export type SyncFile = DirectorySyncFile;

async function hashFile(path: string): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** Apply a remote manifest using whole-file incremental transfers. */
export async function syncDirectory(
  destination: string,
  files: readonly SyncFile[],
  fetchFile: (file: SyncFile) => Promise<AsyncIterable<Uint8Array>>,
  directories: readonly string[] = [],
  symlinks: readonly { path: string; target: string }[] = [],
): Promise<{ transferredFiles: number; transferredBytes: number }> {
  const root = await NodeFSP.realpath(destination);
  let transferredFiles = 0;
  let transferredBytes = 0;
  const seen = new Set<string>();
  for (const directory of directories) {
    const parts = directory.split("/");
    if (
      !directory ||
      NodePath.isAbsolute(directory) ||
      directory.includes("\\") ||
      parts.some((part) => !part || part === "." || part === "..")
    ) {
      throw new Error(`Invalid remote directory: ${directory}`);
    }
    let current = root;
    for (const part of parts) {
      current = NodePath.resolve(current, part);
      try {
        await NodeFSP.mkdir(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const stat = await NodeFSP.lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error(`Unsafe directory: ${current}`);
    }
  }
  for (const file of files) {
    if (
      !file.path ||
      NodePath.isAbsolute(file.path) ||
      file.path.includes("\\") ||
      file.path.split("/").some((part) => !part || part === "." || part === "..") ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      !Number.isInteger(file.mode) ||
      file.mode < 0 ||
      file.mode > 0o777 ||
      !Number.isFinite(file.mtimeMs) ||
      !/^[a-f0-9]{64}$/.test(file.sha256)
    ) {
      throw new Error(`Invalid remote file: ${file.path}`);
    }
    if (seen.has(file.path)) throw new Error(`Duplicate remote file: ${file.path}`);
    seen.add(file.path);
    const target = NodePath.resolve(root, file.path);
    if (NodePath.relative(root, target).startsWith(`..${NodePath.sep}`))
      throw new Error("Path escapes destination");
    let parent = root;
    for (const part of file.path.split("/").slice(0, -1)) {
      parent = NodePath.resolve(parent, part);
      try {
        await NodeFSP.mkdir(parent);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const stat = await NodeFSP.lstat(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error(`Unsafe directory: ${parent}`);
    }
    try {
      const stat = await NodeFSP.lstat(target);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Unsafe file: ${target}`);
      if (stat.size === file.size && (await hashFile(target)) === file.sha256) {
        if ((stat.mode & 0o777) !== file.mode) await NodeFSP.chmod(target, file.mode);
        if (Math.abs(stat.mtimeMs - file.mtimeMs) > 1) {
          await NodeFSP.utimes(target, file.mtimeMs / 1000, file.mtimeMs / 1000);
        }
        continue;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await writeVerifiedSyncFile(target, file, await fetchFile(file));
    transferredFiles++;
    transferredBytes += file.size;
  }
  for (const link of symlinks) {
    const parts = link.path.split("/");
    if (
      !link.path ||
      NodePath.isAbsolute(link.path) ||
      link.path.includes("\\") ||
      parts.some((part) => !part || part === "." || part === "..") ||
      !link.target ||
      link.target.includes("\0")
    ) {
      throw new Error(`Invalid remote symlink: ${link.path}`);
    }
    const destination = NodePath.resolve(root, link.path);
    const parent = NodePath.dirname(destination);
    for (let current = parent; current !== root; current = NodePath.dirname(current)) {
      const entry = await NodeFSP.lstat(current);
      if (!entry.isDirectory() || entry.isSymbolicLink())
        throw new Error(`Unsafe directory: ${current}`);
    }
    try {
      const entry = await NodeFSP.lstat(destination);
      if (!entry.isSymbolicLink())
        throw new Error(`Cannot replace local file with symlink: ${link.path}`);
      if ((await NodeFSP.readlink(destination)) === link.target) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const temporaryLink = NodePath.resolve(parent, `.t3-sync-${NodeCrypto.randomUUID()}.part`);
    try {
      await NodeFSP.symlink(link.target, temporaryLink);
      await NodeFSP.rename(temporaryLink, destination);
    } finally {
      await NodeFSP.rm(temporaryLink, { force: true });
    }
  }
  return { transferredFiles, transferredBytes };
}

export async function readSyncUploadFile(
  destination: string,
  file: SyncFile,
): Promise<ArrayBuffer> {
  if (file.size > WORKSPACE_UPLOAD_MAX_BYTES) {
    throw new Error("Uploads are limited to 50 MB per file.");
  }
  const segments = file.path.split("/");
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        segment.includes("\\") ||
        (HostProcess.Platform.defaultValue() === "win32" && segment.includes(":")),
    )
  ) {
    throw new Error("Invalid local file path.");
  }
  const root = await NodeFSP.realpath(destination);
  const filename = NodePath.resolve(root, ...segments);
  if ((await NodeFSP.realpath(filename)) !== filename) throw new Error("The local file moved.");
  const handle = await NodeFSP.open(
    filename,
    NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== file.size) throw new Error("The local file changed.");
    const contents = new Uint8Array(file.size);
    let offset = 0;
    while (offset < contents.length) {
      const { bytesRead } = await handle.read(contents, offset, contents.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const current = await handle.stat();
    if (
      current.size !== file.size ||
      offset !== file.size ||
      NodeCrypto.createHash("sha256").update(contents).digest("hex") !== file.sha256
    ) {
      throw new Error("The local file changed.");
    }
    return contents.buffer;
  } finally {
    await handle.close();
  }
}
