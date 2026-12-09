// @effect-diagnostics nodeBuiltinImport:off - Node streams and filesystem operations preserve incremental transfers.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";

export type SyncFile = {
  path: string;
  size: number;
  sha256: string;
  mode: number;
  mtimeMs: number;
};

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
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
  const root = await realpath(destination);
  let transferredFiles = 0;
  let transferredBytes = 0;
  const seen = new Set<string>();
  for (const directory of directories) {
    const parts = directory.split("/");
    if (
      !directory ||
      isAbsolute(directory) ||
      directory.includes("\\") ||
      parts.some((part) => !part || part === "." || part === "..")
    ) {
      throw new Error(`Invalid remote directory: ${directory}`);
    }
    let current = root;
    for (const part of parts) {
      current = resolve(current, part);
      try {
        await mkdir(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const stat = await lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error(`Unsafe directory: ${current}`);
    }
  }
  for (const file of files) {
    if (
      !file.path ||
      isAbsolute(file.path) ||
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
    const target = resolve(root, file.path);
    if (relative(root, target).startsWith(`..${sep}`)) throw new Error("Path escapes destination");
    let parent = root;
    for (const part of file.path.split("/").slice(0, -1)) {
      parent = resolve(parent, part);
      try {
        await mkdir(parent);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const stat = await lstat(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error(`Unsafe directory: ${parent}`);
    }
    try {
      const stat = await lstat(target);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Unsafe file: ${target}`);
      if (stat.size === file.size && (await hashFile(target)) === file.sha256) {
        if ((stat.mode & 0o777) !== file.mode) await chmod(target, file.mode);
        if (Math.abs(stat.mtimeMs - file.mtimeMs) > 1) {
          await utimes(target, file.mtimeMs / 1000, file.mtimeMs / 1000);
        }
        continue;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const temp = resolve(dirname(target), `.${basename(target)}.${randomUUID()}.part`);
    try {
      const handle = await open(temp, "wx", 0o600);
      const hash = createHash("sha256");
      let bytes = 0;
      try {
        for await (const chunk of await fetchFile(file)) {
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
      await chmod(temp, file.mode);
      await utimes(temp, file.mtimeMs / 1000, file.mtimeMs / 1000);
      await rename(temp, target);
      transferredFiles++;
      transferredBytes += bytes;
    } finally {
      await rm(temp, { force: true });
    }
  }
  for (const link of symlinks) {
    const parts = link.path.split("/");
    if (
      !link.path ||
      isAbsolute(link.path) ||
      link.path.includes("\\") ||
      parts.some((part) => !part || part === "." || part === "..") ||
      !link.target ||
      link.target.includes("\0")
    ) {
      throw new Error(`Invalid remote symlink: ${link.path}`);
    }
    const destination = resolve(root, link.path);
    const parent = dirname(destination);
    for (let current = parent; current !== root; current = dirname(current)) {
      const entry = await lstat(current);
      if (!entry.isDirectory() || entry.isSymbolicLink())
        throw new Error(`Unsafe directory: ${current}`);
    }
    try {
      const entry = await lstat(destination);
      if (!entry.isSymbolicLink())
        throw new Error(`Cannot replace local file with symlink: ${link.path}`);
      if ((await readlink(destination)) === link.target) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const temporaryLink = resolve(parent, `.${basename(destination)}.${randomUUID()}.part`);
    try {
      await symlink(link.target, temporaryLink);
      await rename(temporaryLink, destination);
    } finally {
      await rm(temporaryLink, { force: true });
    }
  }
  return { transferredFiles, transferredBytes };
}
