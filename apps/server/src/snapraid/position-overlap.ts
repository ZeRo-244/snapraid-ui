// No parity position may lose the blocks of two disks before the next sync. SnapRAID rebuilds a
// block from the parity and the other disks' blocks at the same position as they were at the last
// sync; a file deleted or changed since then counts as missing there. With two parity levels, one
// disk with such blocks at a position leaves one level of redundancy (any disk may still fail, the
// deleted files can still be restored); two leave none; three can't even restore the deleted files.
// A duplicate cleanup therefore only deletes copies whose positions don't meet another disk's
// already affected positions.
import type { DiffReport, SyncApproval } from "@shared/types.ts";

export type PositionRun = [start: number, count: number];

export interface FileRef {
  disk: string;
  path: string;
}

export const positionKey = (disk: string, path: string) => `${disk}\u0000${path.replace(/^\/+/, "")}`;

/**
 * Files whose blocks parity has to stand in for until the next sync: removed or changed in the last
 * diff (only when it ran after the last sync) and the approved deletions and changes
 */
export const filesChangedSinceSync = (
  diff: DiffReport | undefined,
  lastSync: string | undefined,
  approvals: ReadonlyArray<SyncApproval>,
): { files: FileRef[]; diffAt: string | null } => {
  const current = !!diff?.timestamp &&
    (!lastSync || new Date(diff.timestamp).getTime() >= new Date(lastSync).getTime());
  const files = new Map<string, FileRef>();
  const add = (disk: string, path: string) => {
    const ref = { disk, path: path.replace(/^\/+/, "") };
    files.set(positionKey(ref.disk, ref.path), ref);
  };
  if (current && diff) {
    for (const file of diff.files) {
      if ((file.status === "removed" || file.status === "updated") && file.disk) add(file.disk, file.name);
    }
  }
  for (const approval of approvals) add(approval.disk, approval.path);
  return { files: [...files.values()], diffAt: current && diff ? diff.timestamp : null };
};

// Taken position ranges of one disk: sorted, merged, [start, end)
type Ranges = Array<[number, number]>;

const overlaps = (ranges: Ranges, start: number, end: number): boolean => {
  // First range ending after start
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (ranges[mid][1] <= start) low = mid + 1;
    else high = mid;
  }
  return low < ranges.length && ranges[low][0] < end;
};

const insert = (ranges: Ranges, start: number, end: number) => {
  let index = 0;
  while (index < ranges.length && ranges[index][1] < start) index++;
  let from = start;
  let to = end;
  let remove = 0;
  while (index + remove < ranges.length && ranges[index + remove][0] <= to) {
    from = Math.min(from, ranges[index + remove][0]);
    to = Math.max(to, ranges[index + remove][1]);
    remove++;
  }
  ranges.splice(index, remove, [from, to]);
};

/**
 * Split the candidates (in their order) into the ones that can go and the ones that would put a
 * second disk's affected blocks at some position. `affected` are taken first, each candidate that
 * goes takes its positions for the ones after it. A file without known positions (none in parity)
 * takes nothing.
 */
export const withoutOverlap = <T extends FileRef>(
  affected: ReadonlyArray<FileRef>,
  candidates: ReadonlyArray<T>,
  positions: ReadonlyMap<string, PositionRun[]>,
): { allowed: T[]; overlapping: T[] } => {
  const taken = new Map<string, Ranges>();
  const take = (file: FileRef) => {
    const ranges = taken.get(file.disk) ?? [];
    taken.set(file.disk, ranges);
    for (const [start, count] of positions.get(positionKey(file.disk, file.path)) ?? []) {
      insert(ranges, start, start + count);
    }
  };
  for (const file of affected) take(file);

  const allowed: T[] = [];
  const overlapping: T[] = [];
  for (const file of candidates) {
    const runs = positions.get(positionKey(file.disk, file.path)) ?? [];
    const clash = runs.some(([start, count]) =>
      [...taken].some(([disk, ranges]) => disk !== file.disk && overlaps(ranges, start, start + count))
    );
    if (clash) {
      overlapping.push(file);
    } else {
      allowed.push(file);
      take(file);
    }
  }
  return { allowed, overlapping };
};
