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
import { runDirectorySync } from "./directorySyncFlow";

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
      let progress: string | undefined;
      try {
        const transferredFiles = await runDirectorySync({
          sync: window.desktopBridge!.syncDirectory,
          loadManifest: async () => {
            progress = toastManager.add({ type: "loading", title: gt`Preparing directory sync` });
            const result = await manifest({ environmentId, input: { cwd, directoryPath } });
            if (result._tag === "Failure") throw squashAtomCommandFailure(result);
            return result.value;
          },
          createUrl: async (path) => {
            const resourcePath = `${directoryPath.replace(/\/$/, "")}/${path}`;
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
            return url;
          },
          onProgress: (done, total) => {
            if (progress)
              toastManager.update(progress, {
                title: gt`Syncing directory`,
                description: `${done} / ${total}`,
              });
          },
        });
        if (transferredFiles !== null)
          toastManager.add({
            type: "success",
            title: gt`Directory synchronized`,
            description: `${transferredFiles} files`,
          });
      } finally {
        if (progress) toastManager.close(progress);
      }
    })().catch((cause: unknown) =>
      toastManager.add({
        type: "error",
        title: gt`Could not synchronize directory`,
        description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
      }),
    );
}
