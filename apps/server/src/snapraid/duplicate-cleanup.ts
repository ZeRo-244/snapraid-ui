// Deleting duplicates in the background: a fresh duplicate search, then the parity positions (no copy
// may leave a position with affected blocks on two disks before the next sync, see position-overlap.ts),
// then SnapRAID's audit (check -a) of every copy involved, then deleting what passed. One cleanup at a time; its progress and the last
// result are kept in memory. Cancelling stops the search or the audit (nothing deleted then), or stops
// before the next copy while deleting (what was deleted stays deleted, and approved for the next sync).
import type { DuplicateCleanupStatus, DuplicateDeletion, DuplicateSkip, DupReport, JobProgress } from "@shared/types.ts";
import type { AuditResult } from "./audit-files.ts";
import { deleteAudited, dupGroups } from "./duplicates.ts";
import { type FileRef, type PositionRun, withoutOverlap } from "./position-overlap.ts";

export interface CleanupDeps {
  dataDisks: () => Promise<Record<string, string>>;
  readDup: () => Promise<DupReport>;
  abortDup: () => void; // Stop the duplicate search this cleanup waits for
  audit: (
    files: Array<{ disk: string; path: string }>,
    signal: AbortSignal,
    onProgress: (progress: JobProgress) => void,
  ) => Promise<AuditResult>;
  approve: (files: Array<{ disk: string; path: string }>) => Promise<void>;
  // Files deleted or changed since the last sync (last diff after it, approvals), diffAt = that diff
  affected: () => Promise<{ files: FileRef[]; diffAt: string | null }>;
  // Parity position runs of files (positionKey); a file without any has no block in parity
  positions: (files: FileRef[], signal: AbortSignal) => Promise<Map<string, PositionRun[]>>;
  remove?: (path: string) => Promise<void>;
  now?: () => number;
}

export class CleanupRunningError extends Error {}

/** Every file the audit reads: the copies to delete and the ones that stay, each once */
export const auditTargets = (files: DuplicateDeletion[]): Array<{ disk: string; path: string; size: number }> => {
  const targets = new Map<string, { disk: string; path: string; size: number }>();
  for (const file of files) {
    targets.set(`${file.disk}\u0000${file.path}`, { disk: file.disk, path: file.path, size: file.size });
    if (file.keepDisk !== "" || file.keepPath !== "") {
      targets.set(`${file.keepDisk}\u0000${file.keepPath}`, { disk: file.keepDisk, path: file.keepPath, size: file.size });
    }
  }
  return [...targets.values()];
};

export const createCleanupRunner = (clock = () => new Date()) => {
  let status: DuplicateCleanupStatus | null = null;
  let controller: AbortController | null = null;
  let abortDup: (() => void) | null = null;
  let counter = 0;

  const update = (patch: Partial<DuplicateCleanupStatus>) => {
    if (status) status = { ...status, ...patch };
  };
  const finish = (patch: Partial<DuplicateCleanupStatus>) => {
    update({ ...patch, phase: "done", current: undefined, currentBytes: 0, finishedAt: clock().toISOString() });
    controller = null;
    abortDup = null;
  };

  const run = async (files: DuplicateDeletion[], deps: CleanupDeps, signal: AbortSignal) => {
    const now = deps.now ?? Date.now;
    try {
      const [dataDisks, dup] = await Promise.all([deps.dataDisks(), deps.readDup()]);
      if (signal.aborted) return finish({ cancelled: true });

      update({ phase: "positions" });
      const affected = await deps.affected();
      const positions = await deps.positions([...affected.files, ...files], signal);
      if (signal.aborted) return finish({ cancelled: true });
      const { allowed, overlapping } = withoutOverlap(affected.files, files, positions);
      const overlapSkips: DuplicateSkip[] = overlapping.map((file) => ({
        disk: file.disk,
        path: file.path,
        reason: "parity_overlap",
      }));
      update({ skipped: overlapSkips, affectedFiles: affected.files.length, affectedDiffAt: affected.diffAt });
      if (allowed.length === 0) return finish({ index: files.length, doneBytes: files.reduce((sum, file) => sum + file.size, 0) });

      update({ phase: "audit", auditBytes: auditTargets(allowed).reduce((sum, file) => sum + file.size, 0) });
      const auditedSince = now();
      const audit = await deps.audit(auditTargets(allowed), signal, (progress) => update({ audit: progress }));
      if (signal.aborted || !audit.completed) {
        return signal.aborted ? finish({ cancelled: true }) : finish({ error: "SnapRAID stopped before it had checked the copies" });
      }

      update({ phase: "deleting" });
      // Skipped for the positions count as handled first
      const sizes = [...overlapping, ...allowed].map((file) => file.size);
      const before = overlapping.length;
      const result = await deleteAudited(allowed, {
        dataDisks,
        groupOf: dupGroups(dup),
        failed: audit.failed,
        // A second of slack: some file systems keep coarser times than the clock
        auditedSince: auditedSince + 1000,
        remove: deps.remove,
        signal,
        onProgress: (index, file) =>
          update({
            index: before + index,
            doneBytes: sizes.slice(0, before + index).reduce((sum, size) => sum + size, 0),
            current: file,
          }),
      });
      update({ deleted: result.deleted, skipped: [...overlapSkips, ...result.skipped] });
      let approved = 0;
      if (result.deleted.length > 0) {
        try {
          // Deleted on purpose, verified: the next guarded sync shouldn't stop at them
          await deps.approve(result.deleted.map((file) => ({ disk: file.disk, path: file.path.replace(/^\/+/, "") })));
          approved = result.deleted.length;
        } catch (error) {
          console.error("Failed to approve the deleted duplicates for the next sync:", error);
        }
      }
      const handled = before + result.deleted.length + result.skipped.length;
      finish({
        approved,
        cancelled: result.cancelled,
        index: handled,
        doneBytes: sizes.slice(0, handled).reduce((sum, size) => sum + size, 0),
      });
    } catch (error) {
      if (signal.aborted) return finish({ cancelled: true });
      finish({ error: error instanceof Error ? error.message : String(error) });
    }
  };

  return {
    /** Start a cleanup; throws CleanupRunningError while one runs */
    start: (configPath: string, files: DuplicateDeletion[], deps: CleanupDeps): DuplicateCleanupStatus => {
      if (status && status.phase !== "done") throw new CleanupRunningError();
      controller = new AbortController();
      abortDup = deps.abortDup;
      status = {
        id: ++counter,
        configPath,
        phase: "dup",
        auditBytes: auditTargets(files).reduce((sum, file) => sum + file.size, 0),
        total: files.length,
        totalBytes: files.reduce((sum, file) => sum + file.size, 0),
        index: 0,
        doneBytes: 0,
        currentBytes: 0,
        deleted: [],
        skipped: [],
        approved: 0,
        cancelled: false,
        startedAt: clock().toISOString(),
      };
      const started = status;
      void run(files, deps, controller.signal);
      return started;
    },
    status: (): DuplicateCleanupStatus | null => status,
    /** Cancel the running cleanup; false when none runs */
    cancel: (): boolean => {
      if (!status || status.phase === "done" || !controller) return false;
      controller.abort();
      if (status.phase === "dup") abortDup?.();
      return true;
    },
  };
};

export const cleanups = createCleanupRunner();
