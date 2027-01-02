// Files approved on the Changes page for the next sync: a guarded sync (scheduled, or started from
// Home Assistant / MCP) doesn't count them toward its deleted / changed limits. Exact files, unlike the
// array's allow lists; spent by the next successful sync of the array. Kept in sync-approvals.json.
import type { DiffReport, SyncApproval, SyncApprovalKind } from "@shared/types.ts";
import { readFile } from "node:fs/promises";
import { resolveFromBase } from "../config/config.ts";
import { writeTextFileAtomic } from "../system/atomic-write.ts";
import { existsSync } from "../system/fs.ts";

const STATE_FILE = "sync-approvals.json";
// As many as snapraid-daemon's diff lists at most: more could never all be seen. Lookups go through
// sets, so the count costs little; the file is rewritten whole on each change (~150 bytes an entry).
export const MAX_APPROVALS = 100_000;

type State = Record<string, SyncApproval[]>;

// One queue at a time, so two quick clicks don't lose each other's change
let pending: Promise<unknown> = Promise.resolve();
const serialized = <T>(work: () => Promise<T>): Promise<T> => {
  const next = pending.then(work, work);
  pending = next.catch(() => undefined);
  return next;
};

const load = async (): Promise<State> => {
  const path = resolveFromBase(STATE_FILE);
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return {};
  }
};

const save = (state: State) => writeTextFileAtomic(resolveFromBase(STATE_FILE), JSON.stringify(state, null, 2));

const keyOf = (configPath: string) => resolveFromBase(configPath);
const approvalKey = (kind: SyncApprovalKind, disk: string | undefined, path: string) =>
  `${kind}\u0000${disk ?? ""}\u0000${path}`;

/** Whether a file of a diff is approved, looked up in a set built once from the approvals */
export const approvalLookup = (approvals: readonly SyncApproval[]) => {
  const keys = new Set(approvals.map((entry) => approvalKey(entry.kind, entry.disk, entry.path)));
  return (status: "removed" | "updated", disk: string | undefined, path: string): boolean =>
    keys.has(approvalKey(status === "removed" ? "deleted" : "changed", disk, path));
};

/** How many of the files would be new approvals of that kind (the others are approved already) */
export const newApprovalCount = (
  approvals: readonly SyncApproval[],
  kind: SyncApprovalKind,
  files: ReadonlyArray<{ disk: string; path: string }>,
): number => {
  const keys = new Set(approvals.map((entry) => approvalKey(entry.kind, entry.disk, entry.path)));
  return new Set(files.map((file) => approvalKey(kind, file.disk, file.path)).filter((key) => !keys.has(key))).size;
};

export const getApprovals = async (configPath: string): Promise<SyncApproval[]> =>
  (await load())[keyOf(configPath)] ?? [];

/**
 * Approve files of one kind for the next sync, or withdraw their approval; returns the array's approvals
 */
export const setApprovals = (
  configPath: string,
  kind: SyncApprovalKind,
  files: Array<{ disk: string; path: string }>,
  approve: boolean,
  now = new Date(),
): Promise<SyncApproval[]> =>
  serialized(async () => {
    const state = await load();
    const key = keyOf(configPath);
    const given = new Set(files.map((file) => approvalKey(kind, file.disk, file.path)));
    let list = (state[key] ?? []).filter((entry) => !given.has(approvalKey(entry.kind, entry.disk, entry.path)));
    if (approve) {
      list = [...list, ...files.map((file) => ({ kind, disk: file.disk, path: file.path, approvedAt: now.toISOString() }))];
    }
    if (list.length > MAX_APPROVALS) throw new RangeError(`More than ${MAX_APPROVALS} approved files`);
    if (list.length > 0) state[key] = list;
    else delete state[key];
    await save(state);
    return list;
  });

/**
 * A sync of the array that started at `startedAt` succeeded: what was approved before it is synced now.
 * Approvals made while it ran stay, it had looked at the files already.
 */
export const spendApprovals = (configPath: string, startedAt: string): Promise<void> =>
  serialized(async () => {
    const state = await load();
    const key = keyOf(configPath);
    const list = state[key];
    if (!list) return;
    const left = list.filter((entry) => entry.approvedAt > startedAt);
    if (left.length === list.length) return;
    if (left.length > 0) state[key] = left;
    else delete state[key];
    await save(state);
  });

/** Whether a file of the diff is approved */
export const isApproved = (
  approvals: readonly SyncApproval[],
  status: "removed" | "updated",
  disk: string | undefined,
  path: string,
): boolean => {
  return approvalLookup(approvals)(status, disk, path);
};

/**
 * A diff of the array finished: an approval whose file it doesn't list as removed / changed anymore
 * (changed back, excluded, synced elsewhere) is dropped, so no approval waits unseen for a later change
 * of that file. Approvals made after the diff started stay. Only a complete diff decides: not when
 * SnapRAID stopped early or the file list is shorter than its counts.
 */
export const pruneApprovals = (configPath: string, diff: DiffReport, startedAt: string): Promise<void> =>
  serialized(async () => {
    if (diff.failed) return;
    const removed = diff.files.filter((file) => file.status === "removed");
    const updated = diff.files.filter((file) => file.status === "updated");
    if (removed.length < diff.deletedFiles || updated.length < diff.modifiedFiles) return;
    const state = await load();
    const key = keyOf(configPath);
    const list = state[key];
    if (!list) return;
    const listed = new Set([
      ...removed.map((file) => `deleted|${file.disk}|${file.name}`),
      ...updated.map((file) => `changed|${file.disk}|${file.name}`),
    ]);
    const left = list.filter((entry) => entry.approvedAt > startedAt || listed.has(`${entry.kind}|${entry.disk}|${entry.path}`));
    if (left.length === list.length) return;
    if (left.length > 0) state[key] = left;
    else delete state[key];
    await save(state);
  });
