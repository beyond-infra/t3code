import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type {
  EnvironmentId,
  ProjectDirectorySyncManifestResult,
  ProjectId,
} from "@t3tools/contracts";
import { WORKSPACE_UPLOAD_MAX_BYTES } from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { T, useGT } from "gt-react";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileIcon,
  FolderIcon,
  LaptopIcon,
  ServerIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { Alert, AlertDescription } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { joinHostPath } from "./filePath";
import { useDirectorySync } from "./useDirectorySync";
import { projectEnvironment } from "~/state/projects";

import {
  comparisonRows,
  fileDifference,
  runTransferBatch,
  setTransferSelection,
  transferSelection,
  transferTargets,
  type Entry,
  type TransferProgress,
  type TransferSide,
} from "./directorySyncFlow";

type Manifest = ProjectDirectorySyncManifestResult;
const sides = ["server", "local"] as const;

function SyncFileCell(props: {
  entry: Entry | undefined;
  peer: Entry | undefined;
  compared: boolean;
  path: string;
  depth: number;
  side: TransferSide;
  disabled: boolean;
  checked: boolean;
  indeterminate: boolean;
  expanded: boolean;
  onCheck: (checked: boolean) => void;
  onExpand: () => void;
}) {
  const gt = useGT();
  const { entry, peer, path } = props;
  const name = path.split("/").at(-1) ?? path;
  if (!entry) return <td className="px-4 py-2 text-muted-foreground">–</td>;
  const difference = props.compared ? fileDifference(entry, peer) : "same";
  const highlighted = difference === "newer" || difference === "only";
  const mark =
    difference === "newer"
      ? gt`Newer`
      : difference === "older"
        ? gt`Older`
        : difference === "only"
          ? gt`Only here`
          : difference === "different"
            ? gt`Different`
            : null;
  return (
    <td
      className={cn(
        "px-3 py-1.5",
        highlighted && (props.side === "server" ? "bg-info/8" : "bg-success/8"),
        props.checked && "ring-1 ring-inset ring-primary",
      )}
    >
      <div
        className="flex min-w-0 items-center gap-2"
        style={{ paddingInlineStart: Math.min(props.depth, 8) * 14 }}
      >
        {entry.kind !== "link" ? (
          <Checkbox
            aria-label={props.side === "server" ? gt`Download ${{ name }}` : gt`Upload ${{ name }}`}
            checked={props.checked}
            indeterminate={props.indeterminate}
            disabled={props.disabled}
            onCheckedChange={props.onCheck}
          />
        ) : null}
        {entry.kind === "folder" ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-expanded={props.expanded}
            onClick={props.onExpand}
          >
            {props.expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
            <FolderIcon />
            <span className="truncate">{name}</span>
          </Button>
        ) : (
          <>
            <FileIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate text-sm">{name}</span>
          </>
        )}
        {mark ? (
          <Badge size="sm" variant={highlighted ? "info" : "secondary"}>
            {mark}
          </Badge>
        ) : null}
        {entry.kind === "link" ? (
          <Badge size="sm" variant="secondary">
            <T>Symbolic link</T>
          </Badge>
        ) : null}
        {entry.kind === "file" ? (
          <span className="ms-auto hidden shrink-0 whitespace-nowrap text-end text-xs text-muted-foreground lg:block">
            {formatBytes(entry.file.size)}
            <br />
            {new Date(entry.file.mtimeMs).toLocaleString()}
          </span>
        ) : null}
      </div>
    </td>
  );
}

export function DirectorySyncDialog(props: {
  environmentId: EnvironmentId;
  projectId?: ProjectId | undefined;
  cwd: string;
  directoryPath: string;
  onClose: () => void;
  onUpload: () => void;
}) {
  const gt = useGT();
  const sync = useDirectorySync(
    props.environmentId,
    props.projectId,
    props.cwd,
    props.directoryPath,
  );
  const remote = useAtomValue(
    projectEnvironment.directorySyncManifest({
      environmentId: props.environmentId,
      input: { cwd: props.cwd, directoryPath: props.directoryPath },
    }),
  );
  const server = AsyncResult.isSuccess(remote) ? remote.value : null;
  const [local, setLocal] = useState<{ path: string; manifest: Manifest } | null>(null);
  const [selected, setSelected] = useState<ReadonlyMap<string, TransferSide>>(new Map());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [differencesOnly, setDifferencesOnly] = useState(true);
  const [operation, setBusy] = useState<string | null>(null);
  const [restoringFolder, setRestoringFolder] = useState(true);
  const [transferProgress, setTransferProgress] = useState<TransferProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const session = useRef<string | null>(null);
  const active = useRef(false);
  const busy = operation ?? (restoringFolder ? gt`Comparing files…` : null);

  function errorText(cause: unknown) {
    return thrownErrorMessage(cause, m) ?? gt`File sync failed.`;
  }

  const restoreLocalFolder = useEffectEvent(async (signal: AbortSignal) => {
    try {
      const opened = await sync.openLocal(true);
      if (opened) {
        if (signal.aborted) {
          void sync.closeLocal(opened.sessionId).catch(() => {});
        } else {
          session.current = opened.sessionId;
          const local = await sync.loadLocal(opened.sessionId);
          if (!signal.aborted) setLocal(local);
        }
      }
    } catch (cause) {
      if (!signal.aborted) {
        if (session.current) void sync.closeLocal(session.current).catch(() => {});
        session.current = null;
        setError(errorText(cause));
      }
    }
    if (!signal.aborted) setRestoringFolder(false);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Restore the native folder grant on open and release it on close.
  useEffect(() => {
    const restore = new AbortController();
    void Promise.resolve().then(() => {
      if (!restore.signal.aborted) return restoreLocalFolder(restore.signal);
    });
    return () => {
      restore.abort();
      const id = session.current;
      session.current = null;
      if (id) {
        void window.desktopBridge
          ?.syncDirectory({
            sessionId: id,
            finish: true,
            files: [],
            directories: [],
            symlinks: [],
          })
          .catch(() => {});
      }
    };
  }, []);

  const remotePath =
    props.directoryPath === "." ? props.cwd : joinHostPath(props.cwd, props.directoryPath);
  const { groups, changedPaths, changedFolders } = comparisonRows(server, local?.manifest ?? null);
  const directoryTransfers = {
    server: transferTargets(groups, "server", Number.POSITIVE_INFINITY),
    local: transferTargets(groups, "local", WORKSPACE_UPLOAD_MAX_BYTES),
  };
  const selectionScope = differencesOnly ? changedPaths : undefined;
  const selections = {
    server: transferSelection(directoryTransfers.server.leaves, selected, "server", selectionScope),
    local: transferSelection(directoryTransfers.local.leaves, selected, "local", selectionScope),
  };

  async function chooseFolder() {
    if (active.current || restoringFolder) return;
    active.current = true;
    setBusy(gt`Choose a local folder`);
    setError(null);
    setNotice(null);
    try {
      const opened = await sync.openLocal();
      if (opened) {
        const previous = session.current;
        session.current = opened.sessionId;
        if (previous) void sync.closeLocal(previous).catch(() => {});
        setLocal(null);
        setSelected(new Map());
        setBusy(gt`Comparing files…`);
        const [local] = await Promise.all([sync.loadLocal(opened.sessionId), sync.loadRemote()]);
        setLocal(local);
      }
    } catch (cause) {
      setError(errorText(cause));
    }
    active.current = false;
    setBusy(null);
  }

  async function transfer(side: TransferSide) {
    const id = session.current;
    const { picked } = selections[side];
    if (!id || !local || !server || active.current || !picked.length) return;
    active.current = true;
    setError(null);
    setNotice(null);
    setBusy(side === "server" ? gt`Downloading…` : gt`Uploading…`);
    const completed = new Set<string>();
    const failures = [];
    try {
      const results = await runTransferBatch(
        picked,
        async (item) => {
          if (item.kind === "folder") {
            if (side === "server") await sync.downloadDirectory(id, item.path);
            else await sync.uploadDirectory(item.path);
          } else if (side === "server") {
            await sync.download(id, item.file);
          } else {
            await sync.upload(id, item.file);
          }
        },
        setTransferProgress,
      );
      for (const [index, item] of picked.entries()) {
        const result = results[index]!;
        if (result.status === "fulfilled") completed.add(item.path);
        else failures.push(`${item.path}: ${errorText(result.reason)}`);
      }
      setBusy(gt`Comparing files…`);
      setSelected((current) => new Map([...current].filter(([path]) => !completed.has(path))));
      if (side === "local" && completed.size) props.onUpload();
      setNotice(
        side === "server"
          ? gt`Downloaded ${{ count: completed.size }} items`
          : gt`Uploaded ${{ count: completed.size }} items`,
      );
      const [local] = await Promise.all([sync.loadLocal(id), sync.loadRemote()]);
      setLocal(local);
    } catch (cause) {
      failures.push(errorText(cause));
    }
    if (failures.length) setError(failures.join("\n"));
    active.current = false;
    setTransferProgress(null);
    setBusy(null);
  }

  function setChecked(path: string, side: TransferSide, checked: boolean) {
    const targets = directoryTransfers[side].targets.get(path) ?? [];
    setSelected((current) =>
      setTransferSelection(
        current,
        targets.map((item) => item.path),
        side,
        checked,
      ),
    );
  }

  function renderSelectAll(side: TransferSide) {
    const { paths, checkedCount } = selections[side];
    return (
      <label className="flex shrink-0 items-center gap-1.5 text-xs">
        <Checkbox
          aria-label={side === "server" ? gt`Select all downloads` : gt`Select all uploads`}
          checked={checkedCount > 0 && checkedCount === paths.length}
          indeterminate={checkedCount > 0 && checkedCount < paths.length}
          disabled={
            !server ||
            !local ||
            !!busy ||
            paths.length === 0 ||
            (side === "local" && !sync.canWrite)
          }
          onCheckedChange={(checked) =>
            setSelected((current) => setTransferSelection(current, paths, side, checked, true))
          }
        />
        <T>Select all</T>
      </label>
    );
  }

  function renderHiddenCount(side: TransferSide) {
    const count = selections[side].hiddenCount;
    return count > 0 ? (
      <span className="shrink-0 text-xs text-muted-foreground">
        {gt`Includes ${{ count }} hidden by filter`}
      </span>
    ) : null;
  }

  function renderRows(parent: string, depth: number): React.ReactNode[] {
    const rows: React.ReactNode[] = [];
    for (const row of groups.get(parent) ?? []) {
      if (differencesOnly && !row.changed && !changedFolders.has(row.path)) continue;
      const isOpen = expanded.has(row.path);
      rows.push(
        <tr key={row.path} className="divide-x border-b">
          {sides.map((side) => {
            const entry = row[side];
            const peer = side === "server" ? row.local : row.server;
            const targets = directoryTransfers[side].targets.get(row.path) ?? [];
            const count = targets.filter(({ path }) => selected.get(path) === side).length;
            const disabled =
              !server ||
              !local ||
              busy !== null ||
              !targets.length ||
              (side === "local" && !sync.canWrite);
            return (
              <SyncFileCell
                key={side}
                entry={entry}
                peer={peer}
                compared={!!local && !!server}
                path={row.path}
                depth={depth}
                side={side}
                disabled={disabled}
                checked={count > 0 && count === targets.length}
                indeterminate={count > 0 && count < targets.length}
                expanded={isOpen}
                onCheck={(checked) => setChecked(row.path, side, checked)}
                onExpand={() =>
                  setExpanded((current) => {
                    const next = new Set(current);
                    if (next.has(row.path)) next.delete(row.path);
                    else next.add(row.path);
                    return next;
                  })
                }
              />
            );
          })}
        </tr>,
      );
      if (isOpen) rows.push(...renderRows(row.path, depth + 1));
    }
    return rows;
  }

  const rows = renderRows("", 0);
  const remoteError = AsyncResult.isFailure(remote) ? errorText(Cause.squash(remote.cause)) : null;
  const visibleError = error ?? remoteError;
  const status = busy ?? (remote.waiting && !server ? gt`Reading server files…` : null);
  const processedLabel = transferProgress
    ? gt`${{ processed: transferProgress.processed }} / ${{ total: transferProgress.total }} items processed`
    : undefined;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !active.current) props.onClose();
      }}
    >
      <DialogPopup
        className="flex h-[min(42rem,calc(100dvh-2rem))] w-[min(95vw,64rem)] max-w-5xl flex-col overflow-hidden"
        bottomStickOnMobile={false}
        showCloseButton={!operation}
      >
        <div className="shrink-0 border-b pe-9">
          <DialogHeader className="flex-row items-center justify-between">
            <DialogTitle>
              <T>File sync</T>
            </DialogTitle>
            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={differencesOnly}
                disabled={!local}
                onCheckedChange={setDifferencesOnly}
              />
              <T>Differences only</T>
            </label>
          </DialogHeader>
        </div>
        <div className="grid shrink-0 grid-cols-2 divide-x border-b">
          <div className="flex min-w-0 flex-col gap-1 px-3 py-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="flex items-center gap-2 font-medium">
                  <ServerIcon className="size-4" />
                  <T>Server</T>
                </span>
                {renderSelectAll("server")}
              </div>
              <Button
                size="sm"
                disabled={!selections.server.picked.length || !!busy}
                onClick={() => void transfer("server")}
              >
                {selections.server.picked.length
                  ? gt`Download ${{ count: selections.server.picked.length }}`
                  : gt`Download`}
                <ArrowRightIcon data-icon="inline-end" />
              </Button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-x-2">
              <code className="truncate text-xs text-muted-foreground">{remotePath}</code>
              {renderHiddenCount("server")}
            </div>
          </div>
          <div className="flex min-w-0 flex-col gap-1 px-3 py-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="flex items-center gap-2 font-medium">
                  <LaptopIcon className="size-4" />
                  <T>This computer</T>
                </span>
                {renderSelectAll("local")}
              </div>
              <div className="flex flex-wrap gap-1">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!!busy}
                  onClick={() => void chooseFolder()}
                >
                  {local ? gt`Change folder` : gt`Choose folder`}
                </Button>
                <Button
                  size="sm"
                  disabled={!selections.local.picked.length || !!busy || !sync.canWrite}
                  onClick={() => void transfer("local")}
                >
                  <ArrowLeftIcon data-icon="inline-start" />
                  {selections.local.picked.length
                    ? gt`Upload ${{ count: selections.local.picked.length }}`
                    : gt`Upload`}
                </Button>
              </div>
            </div>
            {local ? (
              <div className="flex flex-wrap items-center justify-between gap-x-2">
                <code className="truncate text-xs text-muted-foreground">{local.path}</code>
                {renderHiddenCount("local")}
              </div>
            ) : null}
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          <table className="w-full table-fixed">
            <thead className="sr-only">
              <tr>
                <th scope="col">
                  <T>Server files</T>
                </th>
                <th scope="col">
                  <T>Local files</T>
                </th>
              </tr>
            </thead>
            <tbody>{rows}</tbody>
          </table>
          {!rows.length && local && !busy ? (
            <p className="p-4 text-center text-sm text-muted-foreground">
              {differencesOnly ? gt`No differences` : gt`No files`}
            </p>
          ) : null}
        </div>
        {visibleError ? (
          <div className="max-h-[25%] shrink-0 overflow-auto">
            <Alert variant="error">
              <AlertDescription className="whitespace-pre-line">{visibleError}</AlertDescription>
            </Alert>
          </div>
        ) : null}
        {status || notice || local ? (
          <div className="shrink-0 border-t px-3 py-2 text-xs text-muted-foreground">
            <div className="flex items-baseline justify-between gap-3">
              <p role="status">
                {status ??
                  notice ??
                  (!sync.canWrite
                    ? gt`This connection allows downloads only.`
                    : gt`Files with the same name are replaced. Uploads are limited to 50 MB per file.`)}
              </p>
              {transferProgress ? (
                <span className="shrink-0 tabular-nums">{processedLabel}</span>
              ) : null}
            </div>
            {transferProgress ? (
              <>
                <progress
                  aria-label={status ?? undefined}
                  aria-valuetext={processedLabel}
                  className="mt-1.5 block h-1.5 w-full appearance-none overflow-hidden rounded-full bg-muted forced-colors:border [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-primary forced-colors:[&::-moz-progress-bar]:bg-[Highlight] [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary forced-colors:[&::-webkit-progress-value]:bg-[Highlight]"
                  value={transferProgress.processed}
                  max={transferProgress.total}
                />
                {transferProgress.activePaths.length ? (
                  <p className="mt-1 truncate">{transferProgress.activePaths.join(" · ")}</p>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
