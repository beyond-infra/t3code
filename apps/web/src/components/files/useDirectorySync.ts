import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemReadScope, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { resolveAssetUrl } from "~/assets/assetUrls";
import { m } from "~/i18n/messages";
import { assetEnvironment } from "~/state/assets";
import { projectEnvironment } from "~/state/projects";
import { readPreparedConnection, useEnvironmentScope } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { toastManager } from "../ui/toast";

export function useDirectorySync(environmentId: EnvironmentId) {
  const gt = useGT();
  const allowed = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const manifest = useAtomQueryRunner(projectEnvironment.directorySyncManifest, {
    reportFailure: false,
    refresh: true,
  });
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  if (!allowed || !window.desktopBridge?.syncDirectory) return null;
  return (cwd: string, directoryPath: string) =>
    void (async () => {
      const httpBaseUrl = readPreparedConnection(environmentId)?.httpBaseUrl;
      if (!httpBaseUrl) throw new Error("Reconnect to the environment and try again.");
      const bridge = window.desktopBridge!;
      const started = await bridge.syncDirectory({ files: [], directories: [], symlinks: [] });
      if (!started) return;
      let transferredFiles = 0;
      const progress = toastManager.add({ type: "loading", title: gt`Preparing directory sync` });
      try {
        const result = await manifest({ environmentId, input: { cwd, directoryPath } });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        const initialized = await bridge.syncDirectory({
          sessionId: started.sessionId,
          files: [],
          directories: result.value.directories,
          symlinks: result.value.symlinks,
        });
        if (!initialized) throw new Error("Sync session ended.");
        toastManager.update(progress, {
          title: gt`Syncing directory`,
          description: `0 / ${result.value.files.length}`,
        });
        for (let offset = 0; offset < result.value.files.length; offset += 1) {
          const files = [];
          for (const file of result.value.files.slice(offset, offset + 1)) {
            const checked = await bridge.syncDirectory({
              sessionId: started.sessionId,
              checkOnly: true,
              files: [{ ...file, url: "" }],
              directories: [],
              symlinks: [],
            });
            if (!checked) throw new Error("Sync session ended.");
            if (!checked.needsTransfer) continue;
            const resourcePath = `${directoryPath.replace(/\/$/, "")}/${file.path}`;
            const issued = await createUrl({
              environmentId,
              input: {
                resource: {
                  _tag: "draft-workspace-file",
                  cwd,
                  path: resourcePath,
                  disposition: "attachment",
                },
              },
            });
            if (issued._tag === "Failure") throw squashAtomCommandFailure(issued);
            const url = resolveAssetUrl(httpBaseUrl, issued.value.relativeUrl);
            if (!url) throw new Error("The file could not be loaded.");
            files.push({ ...file, url });
          }
          const done = await bridge.syncDirectory({
            sessionId: started.sessionId,
            files,
            directories: [],
            symlinks: [],
          });
          if (!done) throw new Error("Sync session ended.");
          transferredFiles += done.transferredFiles;
          toastManager.update(progress, {
            description: `${offset + 1} / ${result.value.files.length}`,
          });
        }
      } finally {
        toastManager.close(progress);
        await bridge
          .syncDirectory({
            sessionId: started.sessionId,
            finish: true,
            files: [],
            directories: [],
            symlinks: [],
          })
          .catch(() => {});
      }
      toastManager.add({
        type: "success",
        title: gt`Directory synchronized`,
        description: `${transferredFiles} files`,
      });
    })().catch((cause: unknown) =>
      toastManager.add({
        type: "error",
        title: gt`Could not synchronize directory`,
        description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
      }),
    );
}
