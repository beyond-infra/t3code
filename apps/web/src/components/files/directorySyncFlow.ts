import type { DirectorySyncFile, ProjectDirectorySyncManifestResult } from "@t3tools/contracts";
import pLimit from "p-limit";

type Manifest = ProjectDirectorySyncManifestResult;
export type Entry =
  | { kind: "folder" }
  | { kind: "link"; target: string }
  | { kind: "file"; file: DirectorySyncFile };
type Row = { path: string; server?: Entry; local?: Entry; changed: boolean };

function indexManifest(manifest: Manifest | null) {
  const entries = new Map<string, Entry>();
  for (const path of manifest?.directories ?? []) entries.set(path, { kind: "folder" });
  for (const { path, target } of manifest?.symlinks ?? [])
    entries.set(path, { kind: "link", target });
  for (const file of manifest?.files ?? []) entries.set(file.path, { kind: "file", file });
  return entries;
}

export function fileDifference(entry: Entry, peer: Entry | undefined) {
  if (!peer) return "only";
  if (entry.kind !== peer.kind) return "different";
  if (entry.kind === "link" && peer.kind === "link") {
    return entry.target === peer.target ? "same" : "different";
  }
  if (entry.kind !== "file" || peer.kind !== "file" || entry.file.sha256 === peer.file.sha256) {
    return "same";
  }
  if (Math.abs(entry.file.mtimeMs - peer.file.mtimeMs) < 1) return "different";
  return entry.file.mtimeMs > peer.file.mtimeMs ? "newer" : "older";
}

export function comparisonRows(server: Manifest | null, local: Manifest | null) {
  const left = indexManifest(server);
  const right = indexManifest(local);
  const groups = new Map<string, Row[]>();
  const changedPaths = new Set<string>();
  const changedFolders = new Set<string>();
  for (const path of new Set([...left.keys(), ...right.keys()])) {
    const server = left.get(path);
    const local = right.get(path);
    const changed = !server || fileDifference(server, local) !== "same";
    const parent = path.split("/").slice(0, -1).join("/");
    const siblings = groups.get(parent) ?? [];
    siblings.push({ path, ...(server ? { server } : {}), ...(local ? { local } : {}), changed });
    groups.set(parent, siblings);
    if (changed) {
      changedPaths.add(path);
      for (let folder = parent; folder; folder = folder.split("/").slice(0, -1).join("/")) {
        changedFolders.add(folder);
      }
    }
  }
  for (const siblings of groups.values()) {
    siblings.sort((a, b) => {
      const aFolder = a.server?.kind === "folder" || a.local?.kind === "folder";
      const bFolder = b.server?.kind === "folder" || b.local?.kind === "folder";
      return Number(bFolder) - Number(aFolder) || a.path.localeCompare(b.path);
    });
  }
  return { groups, changedPaths, changedFolders };
}

export type TransferSide = "server" | "local";
type TransferItem =
  | { path: string; kind: "folder" }
  | { path: string; kind: "file"; file: DirectorySyncFile };

export type TransferProgress = {
  processed: number;
  total: number;
  activePaths: readonly string[];
};

function hasOverlappingTransferPaths(items: readonly TransferItem[]) {
  // Distinct source paths can refer to the same destination on case-insensitive filesystems.
  const paths = items.map(({ path }) => path.toUpperCase().normalize("NFC"));
  const seen = new Set(paths);
  return (
    seen.size !== paths.length ||
    paths.some((path) => {
      for (let offset = path.indexOf("/"); offset !== -1; offset = path.indexOf("/", offset + 1)) {
        if (seen.has(path.slice(0, offset))) return true;
      }
      return false;
    })
  );
}

export function runTransferBatch(
  items: readonly TransferItem[],
  transfer: (item: TransferItem) => Promise<void>,
  onProgress: (progress: TransferProgress) => void,
) {
  const limit = pLimit(hasOverlappingTransferPaths(items) ? 1 : 4);
  const activePaths = new Set<string>();
  let processed = 0;
  const updateProgress = () =>
    onProgress({ processed, total: items.length, activePaths: [...activePaths] });

  return Promise.allSettled(
    items.map((item) =>
      limit(async () => {
        activePaths.add(item.path);
        try {
          updateProgress();
          await transfer(item);
        } finally {
          activePaths.delete(item.path);
          processed++;
          updateProgress();
        }
      }),
    ),
  );
}

export function transferTargets(
  groups: ReadonlyMap<string, readonly Row[]>,
  side: TransferSide,
  maxFileSize: number,
) {
  const targets = new Map<string, readonly TransferItem[]>();
  const peerSide = side === "server" ? "local" : "server";

  function visit(parent: string): TransferItem[] {
    const items: TransferItem[] = [];
    const children = (groups.get(parent) ?? []).filter((row) => row[side] !== undefined);
    if (parent && children.length === 0) {
      return [{ path: parent, kind: "folder" }];
    }
    for (const row of children) {
      const entry = row[side];
      const peer = row[peerSide];
      if (!entry || (peer && peer.kind !== entry.kind)) continue;
      const selection =
        entry.kind === "folder"
          ? visit(row.path)
          : entry.kind === "file" && entry.file.size <= maxFileSize
            ? [{ path: row.path, kind: "file" as const, file: entry.file }]
            : [];
      if (!selection.length) continue;
      targets.set(row.path, selection);
      for (const item of selection) items.push(item);
    }
    return items;
  }

  const leaves = visit("");
  return { targets, leaves };
}

export function transferSelection(
  items: readonly TransferItem[],
  selected: ReadonlyMap<string, TransferSide>,
  side: TransferSide,
  changedPaths?: ReadonlySet<string>,
) {
  const paths: string[] = [];
  const picked: TransferItem[] = [];
  let checkedCount = 0;
  let hiddenCount = 0;
  for (const item of items) {
    const direction = selected.get(item.path);
    const checked = direction === side;
    const inScope = !changedPaths || changedPaths.has(item.path);
    if (checked) {
      picked.push(item);
      if (inScope) checkedCount++;
      else hiddenCount++;
    }
    if (inScope && (!direction || checked)) paths.push(item.path);
  }
  return { paths, picked, checkedCount, hiddenCount };
}

export function setTransferSelection(
  current: ReadonlyMap<string, TransferSide>,
  paths: Iterable<string>,
  side: TransferSide,
  checked: boolean,
  preserveOpposite = false,
) {
  const next = new Map(current);
  for (const path of paths) {
    const direction = next.get(path);
    if (checked && (!preserveOpposite || !direction || direction === side)) next.set(path, side);
    else if (!checked && direction === side) next.delete(path);
  }
  return next;
}
