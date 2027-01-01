// Cleaning up duplicates: SnapRAID's `dup` lists files with the same content, from the hashes
// of the last sync. Before a copy is deleted, a fresh dup confirms it is still grouped with the copy
// that stays, SnapRAID's audit (`check -a`, audit-files.ts) confirms both are exactly as synced, and
// a stat right before the delete confirms neither changed since. Until the next sync, parity still
// holds every deleted copy and Recover files brings it back.
import { join, normalize, sep } from "node:path";
import type { DiffReport, DuplicateDeletion, DuplicateSkip, DupReport } from "@shared/types.ts";
import { lstat } from "node:fs/promises";
import { remove as removeFile } from "../system/fs.ts";
import { type AuditFailure, auditKey } from "./audit-files.ts";

// One request cleans up this many copies at most
export const MAX_DUPLICATE_DELETIONS = 5000;

/**
 * A path on a data disk; null when it would leave the disk
 */
export const insideDisk = (root: string, path: string): string | null => {
  const base = normalize(root).replace(/[\\/]+$/, "");
  const full = normalize(join(base, path));
  return full.startsWith(base + sep) ? full : null;
};

const fileStat = async (path: string): Promise<{ size: number; mtimeMs: number } | null> => {
  try {
    const info = await lstat(path);
    return info.isFile() ? { size: info.size, mtimeMs: info.mtimeMs } : null;
  } catch {
    return null;
  }
};

/**
 * Mark copies deleted since the last sync: dup reads the content file, which lists them until the next
 * sync. `deleted` holds "<disk>\0<path>" of the files known to be gone (deletions approved for the next
 * sync, files the last diff lists as removed); nothing is read from the disks.
 */
export const markDeleted = (report: DupReport, deleted: Set<string>): DupReport => {
  const gone = (disk: string, path: string) => deleted.has(`${disk}\u0000${path.replace(/^\/+/, "")}`);
  return {
    ...report,
    duplicates: report.duplicates.map(({ gone: _, originalGone: __, ...file }) => ({
      ...file,
      ...(gone(file.disk, file.name) ? { gone: true } : {}),
      ...(gone(file.originalDisk, file.originalName) ? { originalGone: true } : {}),
    })),
  };
};

/**
 * The files known to be deleted since the last sync, as markDeleted wants them
 */
export const deletedFiles = (
  approvals: Array<{ kind: string; disk: string; path: string }>,
  diff: DiffReport | null | undefined,
): Set<string> => {
  const key = (disk: string | undefined, path: string) => `${disk ?? ""}\u0000${path.replace(/^\/+/, "")}`;
  return new Set([
    ...approvals.filter((approval) => approval.kind === "deleted").map((approval) => key(approval.disk, approval.path)),
    ...(diff?.files ?? []).filter((file) => file.status === "removed").map((file) => key(file.disk, file.name)),
  ]);
};

/**
 * Which group of a duplicate search a file is in (the first file found of its content), or undefined
 * when the search doesn't list it
 */
export const dupGroups = (report: DupReport): ((disk: string, path: string) => string | undefined) => {
  const key = (disk: string, path: string) => auditKey(disk, path);
  const parent = new Map<string, string>();
  for (const file of report.duplicates) {
    const copy = key(file.disk, file.name);
    const original = key(file.originalDisk, file.originalName);
    if (copy !== original) parent.set(copy, original);
    if (!parent.has(original)) parent.set(original, original);
  }
  const root = (start: string) => {
    const seen = new Set<string>();
    let current = start;
    while (parent.get(current) !== current && parent.has(current) && !seen.has(current)) {
      seen.add(current);
      current = parent.get(current) as string;
    }
    return current;
  };
  return (disk, path) => {
    const start = key(disk, path);
    return parent.has(start) ? root(start) : undefined;
  };
};

export interface AuditedDeleteOptions {
  dataDisks: Record<string, string>; // Name -> mount path
  groupOf: (disk: string, path: string) => string | undefined; // From a dup run for this cleanup
  failed: Map<string, AuditFailure>; // From the audit, by auditKey
  auditedSince: number; // When the audit started (ms): a file written after it changed since
  remove?: (path: string) => Promise<void>;
  signal?: AbortSignal; // Stops before the next copy
  onProgress?: (index: number, file: DuplicateDeletion) => void;
}

/**
 * Delete the copies the audit vouched for; each one that is not safe to delete is skipped with the reason.
 * With a copy that stays, both must still be grouped together, both must have passed the audit, and
 * neither may have changed since; with none staying (keepDisk and keepPath ""), the copy alone.
 */
export const deleteAudited = async (
  files: DuplicateDeletion[],
  { dataDisks, groupOf, failed, auditedSince, remove = removeFile, signal, onProgress }: AuditedDeleteOptions,
): Promise<{ deleted: DuplicateDeletion[]; skipped: DuplicateSkip[]; cancelled: boolean }> => {
  const deleted: DuplicateDeletion[] = [];
  const skipped: DuplicateSkip[] = [];
  const targets = new Set(files.map((file) => auditKey(file.disk, file.path)));

  for (const [index, file] of files.entries()) {
    if (signal?.aborted) return { deleted, skipped, cancelled: true };
    onProgress?.(index, file);
    const skip = (reason: DuplicateSkip["reason"], error?: string) =>
      skipped.push({ disk: file.disk, path: file.path, reason, ...(error ? { error } : {}) });

    const noneStays = file.keepDisk === "" && file.keepPath === "";
    const root = dataDisks[file.disk];
    const keepRoot = noneStays ? undefined : dataDisks[file.keepDisk];
    if (!root || (!noneStays && !keepRoot)) {
      skip("unknown_disk");
      continue;
    }
    const target = insideDisk(root, file.path);
    const keep = keepRoot ? insideDisk(keepRoot, file.keepPath) : null;
    if (!target || (!noneStays && (!keep || target === keep))) {
      skip("outside_disk");
      continue;
    }
    // The copy that stays must not go in the same run
    if (!noneStays && targets.has(auditKey(file.keepDisk, file.keepPath))) {
      skip("kept_copy_deleted");
      continue;
    }
    // Still duplicates by the fresh search: a sync since the page's search can have replaced a file
    const group = groupOf(file.disk, file.path);
    if (!group || (!noneStays && groupOf(file.keepDisk, file.keepPath) !== group)) {
      skip("not_duplicate");
      continue;
    }
    // SnapRAID's verdict: exactly as synced, or why not
    const reason = failed.get(auditKey(file.disk, file.path)) ??
      (noneStays ? undefined : failed.get(auditKey(file.keepDisk, file.keepPath)));
    if (reason) {
      skip(reason);
      continue;
    }
    // Unchanged since the audit read them
    const [targetStat, keepStat] = await Promise.all([fileStat(target), keep ? fileStat(keep) : undefined]);
    if (!targetStat || (keep && !keepStat)) {
      skip("missing");
      continue;
    }
    if (targetStat.size !== file.size || (keepStat && keepStat.size !== file.size)) {
      skip("size_differs");
      continue;
    }
    if (targetStat.mtimeMs > auditedSince || (keepStat && keepStat.mtimeMs > auditedSince)) {
      skip("changed_since_sync");
      continue;
    }
    try {
      await remove(target);
      deleted.push(file);
    } catch (error) {
      skip("failed", error instanceof Error ? error.message : String(error));
    }
  }
  return { deleted, skipped, cancelled: false };
};
