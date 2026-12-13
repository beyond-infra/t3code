import {
  AuthFilesystemWriteScope,
  type DesktopDirectorySyncInput,
  type DirectorySyncFile,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";

import { resolveAssetUrl } from "~/assets/assetUrls";
import { assetEnvironment } from "~/state/assets";
import { projectEnvironment } from "~/state/projects";
import { readPreparedConnection, useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

const emptyTransfer = { files: [], directories: [], symlinks: [] };

export function useDirectorySync(
  environmentId: EnvironmentId,
  projectId: ProjectId | undefined,
  cwd: string,
  directoryPath: string,
) {
  const gt = useGT();
  const canWrite = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const loadManifest = useAtomQueryRunner(projectEnvironment.directorySyncManifest, {
    reportFailure: false,
    refresh: true,
  });
  const createDownloadUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const createSyncDirectory = useAtomCommand(projectEnvironment.createSyncDirectory, {
    reportFailure: false,
  });
  const createUpload = useAtomCommand(projectEnvironment.createWorkspaceUpload, {
    reportFailure: false,
  });

  function baseUrl() {
    const url = readPreparedConnection(environmentId)?.httpBaseUrl;
    if (!url) throw new Error(gt`Reconnect to the environment and try again.`);
    return url;
  }

  async function desktop(input: Partial<DesktopDirectorySyncInput>) {
    const bridge = window.desktopBridge;
    if (!bridge?.syncDirectory) throw new Error(gt`File sync requires the desktop app.`);
    return bridge.syncDirectory({ ...emptyTransfer, ...input });
  }

  function workspacePath(path: string) {
    return directoryPath === "." ? path : `${directoryPath.replace(/\/$/, "")}/${path}`;
  }

  return {
    canWrite,
    async loadRemote() {
      const result = await loadManifest({ environmentId, input: { cwd, directoryPath } });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      return result.value;
    },
    openLocal: (restoreFolder = false) =>
      desktop({
        remoteBaseUrl: baseUrl(),
        folderScope: { environmentId, projectKey: projectId ?? cwd, directoryPath },
        restoreFolder,
      }),
    async loadLocal(sessionId: string) {
      const result = await desktop({ sessionId, inspect: true });
      if (!result?.manifest || !result.localPath) {
        throw new Error(gt`The local folder could not be read.`);
      }
      return { path: result.localPath, manifest: result.manifest };
    },
    closeLocal: (sessionId: string) => desktop({ sessionId, finish: true }),
    async downloadDirectory(sessionId: string, path: string) {
      if (!(await desktop({ sessionId, directories: [path] })))
        throw new Error(gt`File sync failed.`);
    },
    async uploadDirectory(path: string) {
      const result = await createSyncDirectory({
        environmentId,
        input: { cwd, relativePath: workspacePath(path) },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    },
    async download(sessionId: string, file: DirectorySyncFile) {
      const address = baseUrl();
      const issued = await createDownloadUrl({
        environmentId,
        input: {
          resource: {
            _tag: "draft-workspace-file",
            cwd,
            path: workspacePath(file.path),
            disposition: "attachment",
          },
        },
      });
      if (issued._tag === "Failure") throw squashAtomCommandFailure(issued);
      const url = resolveAssetUrl(address, issued.value.relativeUrl);
      if (!url) throw new Error(gt`The file could not be loaded.`);
      const result = await desktop({ sessionId, files: [{ ...file, url }] });
      if (!result) throw new Error(gt`The file could not be loaded.`);
    },
    async upload(sessionId: string, file: DirectorySyncFile) {
      const issued = await createUpload({
        environmentId,
        input: { cwd, relativePath: workspacePath(file.path), file },
      });
      if (issued._tag === "Failure") throw squashAtomCommandFailure(issued);
      const result = await desktop({
        sessionId,
        upload: { file, relativeUrl: issued.value.relativeUrl },
      });
      if (!result) throw new Error(gt`File sync failed.`);
    },
  };
}
