// Reports SnapRAID reads (diff, dup, list): they are no jobs, but each loads the whole content
// file and can take minutes. Here they are followed while they run, so the dashboard shows them
// and they can be stopped; the same read for the same array runs once, later callers share it.
// The last diff, dup and list are kept (also on disk), so their pages show them until the next one.
import type { DiffReport, DupReport, ProtectedFileList, ReadKind, RunningRead } from "@shared/types.ts";
import type { SnapRaidEngine } from "../engine/engine.ts";
import { wrapJobs } from "../engine/engine.ts";
import { resolveFromBase, toStoredPath } from "../config/config.ts";
import { writeTextFileAtomic } from "../system/atomic-write.ts";
import { existsSync } from "../system/fs.ts";
import { readFile } from "node:fs/promises";
import { withSizes } from "../snapraid/diff-sizes.ts";
import { pruneApprovals } from "../snapraid/sync-approvals.ts";

/** The reason a stopped read rejects with */
export class ReadAbortedError extends Error {
  constructor() {
    super("Stopped");
    this.name = "ReadAbortedError";
  }
}

interface StoredRead<T> {
  result: T;
  durationMs: number;
}

interface KeptResults {
  diff: DiffReport;
  dup: DupReport;
  list: ProtectedFileList;
}
type KeptKind = keyof KeptResults;

const STATE_FILES: Record<KeptKind, string> = { diff: "last-diff.json", dup: "last-dup.json", list: "last-list.json" };

interface Entry {
  read: RunningRead;
  controller: AbortController;
  promise: Promise<unknown>;
}

export interface ReadTracker {
  /** Run the read, or join the same one already running for the array */
  track<T>(kind: ReadKind, configPath: string, run: (signal: AbortSignal) => Promise<T>): Promise<T>;
  running(): RunningRead[];
  runningFor(kind: ReadKind, configPath: string): RunningRead | null;
  /** Ask a running read to stop; false when there is no such read */
  abort(id: string): boolean;
  last<K extends KeptKind>(kind: K, configPath: string): Promise<StoredRead<KeptResults[K]> | null>;
}

export const createReadTracker = (options: {
  load?: (kind: KeptKind) => Promise<Record<string, StoredRead<unknown>>>;
  save?: (kind: KeptKind, state: Record<string, StoredRead<unknown>>) => Promise<void>;
  now?: () => number;
} = {}): ReadTracker => {
  const now = options.now ?? Date.now;
  const load = options.load ?? loadState;
  const save = options.save ?? saveState;
  const entries = new Map<string, Entry>();
  const kept = new Map<KeptKind, Promise<Record<string, StoredRead<unknown>>>>();
  let counter = 0;

  const keyOf = (kind: ReadKind, configPath: string) => `${kind}|${toStoredPath(configPath)}`;
  const keptState = (kind: KeptKind) => {
    let state = kept.get(kind);
    if (!state) {
      state = load(kind).catch(() => ({}));
      kept.set(kind, state);
    }
    return state;
  };

  const keep = async (kind: KeptKind, configPath: string, stored: StoredRead<unknown>) => {
    try {
      const state = { ...(await keptState(kind)), [toStoredPath(configPath)]: stored };
      kept.set(kind, Promise.resolve(state));
      await save(kind, state);
    } catch (error) {
      console.error(`Failed to keep the last ${kind}:`, error);
    }
  };

  return {
    track: <T>(kind: ReadKind, configPath: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      const key = keyOf(kind, configPath);
      const existing = entries.get(key);
      if (existing) return existing.promise as Promise<T>;

      const controller = new AbortController();
      const started = now();
      const read: RunningRead = {
        id: `${kind}-${++counter}`,
        kind,
        configPath: toStoredPath(configPath),
        startedAt: new Date(started).toISOString(),
        aborting: false,
      };
      const promise = (async () => {
        try {
          const result = await run(controller.signal);
          if (controller.signal.aborted) throw new ReadAbortedError();
          await keep(kind, configPath, { result, durationMs: now() - started });
          return result;
        } catch (error) {
          throw controller.signal.aborted ? new ReadAbortedError() : error;
        } finally {
          entries.delete(key);
        }
      })();
      entries.set(key, { read, controller, promise });
      return promise;
    },

    running: () => [...entries.values()].map((entry) => entry.read),

    runningFor: (kind, configPath) => entries.get(keyOf(kind, configPath))?.read ?? null,

    abort: (id) => {
      const entry = [...entries.values()].find((candidate) => candidate.read.id === id);
      if (!entry) return false;
      entry.read.aborting = true;
      entry.controller.abort(new ReadAbortedError());
      return true;
    },

    last: async (kind, configPath) =>
      ((await keptState(kind))[toStoredPath(configPath)] as StoredRead<KeptResults[typeof kind]> | undefined) ?? null,
  };
};

const loadState = async (kind: KeptKind): Promise<Record<string, StoredRead<unknown>>> => {
  const path = resolveFromBase(STATE_FILES[kind]);
  if (!existsSync(path)) return {};
  return JSON.parse(await readFile(path, "utf8"));
};

const saveState = (kind: KeptKind, state: Record<string, StoredRead<unknown>>) =>
  writeTextFileAtomic(resolveFromBase(STATE_FILES[kind]), JSON.stringify(state));

export const reads = createReadTracker();

/**
 * The engine with every diff followed and kept, whoever runs it (Changes page, scheduler, MCP); a finished
 * diff also drops sync approvals of files it no longer lists
 */
export const withTrackedReads = (engine: SnapRaidEngine, tracker: ReadTracker = reads): SnapRaidEngine => ({
  ...wrapJobs(engine, (request, run) => run(request)),
  // With the sizes of new and changed files: part of the diff's time, and showing it later touches no disk
  readDiff: (configPath) =>
    tracker.track("diff", configPath, async (signal) => {
      const startedAt = new Date().toISOString();
      const diff = await withSizes(configPath, await engine.readDiff(configPath, signal));
      // Approvals for files this diff doesn't list anymore would wait unseen for a later change
      if (!signal.aborted) await pruneApprovals(configPath, diff, startedAt).catch((error) => console.error("Failed to drop stale sync approvals:", error));
      return diff;
    }),
});
