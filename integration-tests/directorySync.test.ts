import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { createDirectorySyncManifest } from "../packages/shared/src/directorySync.ts";
import { syncDirectory } from "../apps/desktop/src/directorySync.ts";

NodeTest.test(
  "only changed files transfer and a failed download preserves the existing file",
  async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-directory-sync-"));
    try {
      const source = NodePath.join(root, "source");
      const destination = NodePath.join(root, "destination");
      await NodeFSP.mkdir(source);
      await NodeFSP.mkdir(destination);
      await NodeFSP.writeFile(NodePath.join(source, "file"), "first");
      const manifest = await createDirectorySyncManifest(source, ".");
      let count = 0;
      const fetch = async () =>
        (async function* () {
          count++;
          yield Buffer.from("first");
        })();
      NodeAssert.equal(
        (await syncDirectory(destination, manifest.files, fetch)).transferredFiles,
        1,
      );
      NodeAssert.equal(
        (await syncDirectory(destination, manifest.files, fetch)).transferredFiles,
        0,
      );
      NodeAssert.equal(count, 1);
      await NodeFSP.writeFile(NodePath.join(source, "file"), "second");
      const updated = await createDirectorySyncManifest(source, ".");
      await NodeAssert.rejects(
        syncDirectory(destination, updated.files, async () =>
          (async function* () {
            yield Buffer.from("bad");
          })(),
        ),
      );
      NodeAssert.equal(await NodeFSP.readFile(NodePath.join(destination, "file"), "utf8"), "first");
      NodeAssert.deepEqual(await NodeFSP.readdir(destination), ["file"]);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "nested directories, binary files, Unicode names, permissions and links are preserved",
  async () => {
    const { chmod, readlink, stat, symlink } = await import("node:fs/promises");
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-directory-sync-"));
    try {
      const source = NodePath.join(root, "source");
      const destination = NodePath.join(root, "destination");
      await NodeFSP.mkdir(NodePath.join(source, "空 目录"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(source, "empty"));
      await NodeFSP.mkdir(destination);
      const name = "空 目录/测试 #.bin";
      const bytes = Buffer.from([0, 255, 1, 128]);
      await NodeFSP.writeFile(NodePath.join(source, name), bytes);
      await chmod(NodePath.join(source, name), 0o751);
      await symlink("空 目录/测试 #.bin", NodePath.join(source, "link"));
      let manifest = await createDirectorySyncManifest(source, ".");
      const fetch = async (file: { path: string }) =>
        (async function* () {
          yield await NodeFSP.readFile(NodePath.join(source, file.path));
        })();
      const initial = await syncDirectory(
        destination,
        manifest.files,
        fetch,
        manifest.directories,
        manifest.symlinks,
      );
      NodeAssert.equal(initial.transferredFiles, 1);
      NodeAssert.deepEqual(await NodeFSP.readFile(NodePath.join(destination, name)), bytes);
      NodeAssert.equal((await stat(NodePath.join(destination, name))).mode & 0o777, 0o751);
      NodeAssert.ok((await stat(NodePath.join(destination, "empty"))).isDirectory());
      NodeAssert.equal(await readlink(NodePath.join(destination, "link")), "空 目录/测试 #.bin");
      await NodeFSP.rm(NodePath.join(source, "link"));
      await symlink("empty", NodePath.join(source, "link"));
      manifest = await createDirectorySyncManifest(source, ".");
      const repeated = await syncDirectory(
        destination,
        manifest.files,
        fetch,
        manifest.directories,
        manifest.symlinks,
      );
      NodeAssert.equal(repeated.transferredFiles, 0);
      NodeAssert.equal(await readlink(NodePath.join(destination, "link")), "empty");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "handles filenames near the filesystem limit without exceeding temporary name limits",
  async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-long-name-"));
    try {
      const source = NodePath.join(root, "source");
      const destination = NodePath.join(root, "destination");
      await NodeFSP.mkdir(source);
      await NodeFSP.mkdir(destination);
      const name = "a".repeat(240);
      await NodeFSP.writeFile(NodePath.join(source, name), "long name");
      const manifest = await createDirectorySyncManifest(source, ".");
      const result = await syncDirectory(destination, manifest.files, async (file) =>
        (async function* () {
          yield await NodeFSP.readFile(NodePath.join(source, file.path));
        })(),
      );
      NodeAssert.equal(result.transferredFiles, 1);
      NodeAssert.equal(
        await NodeFSP.readFile(NodePath.join(destination, name), "utf8"),
        "long name",
      );
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);
