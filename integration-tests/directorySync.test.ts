import { strict as assert } from "node:assert";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDirectorySyncManifest } from "../apps/server/src/workspace/DirectorySyncManifest.ts";
import { syncDirectory } from "../apps/desktop/src/directorySync.ts";

test("only changed files transfer and a failed download preserves the existing file", async () => {
  const root = await mkdtemp(join(tmpdir(), "t3-directory-sync-"));
  try {
    const source = join(root, "source");
    const destination = join(root, "destination");
    await mkdir(source);
    await mkdir(destination);
    await writeFile(join(source, "file"), "first");
    const manifest = await createDirectorySyncManifest(source, ".");
    let count = 0;
    const fetch = async () =>
      (async function* () {
        count++;
        yield Buffer.from("first");
      })();
    assert.equal((await syncDirectory(destination, manifest.files, fetch)).transferredFiles, 1);
    assert.equal((await syncDirectory(destination, manifest.files, fetch)).transferredFiles, 0);
    assert.equal(count, 1);
    await writeFile(join(source, "file"), "second");
    const updated = await createDirectorySyncManifest(source, ".");
    await assert.rejects(
      syncDirectory(destination, updated.files, async () =>
        (async function* () {
          yield Buffer.from("bad");
        })(),
      ),
    );
    assert.equal(await readFile(join(destination, "file"), "utf8"), "first");
    assert.deepEqual(await readdir(destination), ["file"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("nested directories, binary files, Unicode names, permissions and links are preserved", async () => {
  const { chmod, readlink, stat, symlink } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "t3-directory-sync-"));
  try {
    const source = join(root, "source");
    const destination = join(root, "destination");
    await mkdir(join(source, "空 目录"), { recursive: true });
    await mkdir(join(source, "empty"));
    await mkdir(destination);
    const name = "空 目录/测试 #.bin";
    const bytes = Buffer.from([0, 255, 1, 128]);
    await writeFile(join(source, name), bytes);
    await chmod(join(source, name), 0o751);
    await symlink("空 目录/测试 #.bin", join(source, "link"));
    let manifest = await createDirectorySyncManifest(source, ".");
    const fetch = async (file: { path: string }) =>
      (async function* () {
        yield await readFile(join(source, file.path));
      })();
    const initial = await syncDirectory(
      destination,
      manifest.files,
      fetch,
      manifest.directories,
      manifest.symlinks,
    );
    assert.equal(initial.transferredFiles, 1);
    assert.deepEqual(await readFile(join(destination, name)), bytes);
    assert.equal((await stat(join(destination, name))).mode & 0o777, 0o751);
    assert.ok((await stat(join(destination, "empty"))).isDirectory());
    assert.equal(await readlink(join(destination, "link")), "空 目录/测试 #.bin");
    await rm(join(source, "link"));
    await symlink("empty", join(source, "link"));
    manifest = await createDirectorySyncManifest(source, ".");
    const repeated = await syncDirectory(
      destination,
      manifest.files,
      fetch,
      manifest.directories,
      manifest.symlinks,
    );
    assert.equal(repeated.transferredFiles, 0);
    assert.equal(await readlink(join(destination, "link")), "empty");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("handles filenames near the filesystem limit without exceeding temporary name limits", async () => {
  const root = await mkdtemp(join(tmpdir(), "t3-long-name-"));
  try {
    const source = join(root, "source");
    const destination = join(root, "destination");
    await mkdir(source);
    await mkdir(destination);
    const name = "a".repeat(240);
    await writeFile(join(source, name), "long name");
    const manifest = await createDirectorySyncManifest(source, ".");
    const result = await syncDirectory(destination, manifest.files, async (file) =>
      (async function* () {
        yield await readFile(join(source, file.path));
      })(),
    );
    assert.equal(result.transferredFiles, 1);
    assert.equal(await readFile(join(destination, name), "utf8"), "long name");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
