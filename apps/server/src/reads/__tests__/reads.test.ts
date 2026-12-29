import { describe, expect, test } from "bun:test";
import { createReadTracker, ReadAbortedError } from "../reads.ts";

const memoryTracker = () => {
  const saved: Record<string, Record<string, unknown>> = {};
  let clock = 1_000;
  const tracker = createReadTracker({
    load: async () => ({}),
    save: async (kind, state) => {
      saved[kind] = state;
    },
    now: () => (clock += 500),
  });
  return { tracker, saved };
};

// A read that runs until the test lets it finish, or until it is stopped
const pending = <T>() => {
  let finish!: (value: T) => void;
  let seen: AbortSignal | null = null;
  const run = (signal: AbortSignal) => {
    seen = signal;
    return new Promise<T>((resolve, reject) => {
      finish = resolve;
      signal.addEventListener("abort", () => reject(signal.reason));
    });
  };
  return { run, finish: (value: T) => finish(value), signal: () => seen };
};

describe("read tracker", () => {
  test("a running read is listed, and kept with its duration once done", async () => {
    const { tracker, saved } = memoryTracker();
    const read = pending<{ timestamp: string }>();
    const result = tracker.track("diff", "/cfg/a.conf", read.run);

    expect(tracker.running()).toHaveLength(1);
    expect(tracker.runningFor("diff", "/cfg/a.conf")?.kind).toBe("diff");
    expect(tracker.runningFor("dup", "/cfg/a.conf")).toBeNull();

    read.finish({ timestamp: "2026-12-29T10:00:00.000Z" });
    await result;
    expect(tracker.running()).toHaveLength(0);
    const last = await tracker.last("diff", "/cfg/a.conf");
    expect(last?.result).toEqual({ timestamp: "2026-12-29T10:00:00.000Z" } as never);
    expect(last?.durationMs).toBe(500);
    expect(Object.keys(saved.diff ?? {})).toEqual(["/cfg/a.conf"]);
  });

  test("the same read for the same array runs once, others join it", async () => {
    const { tracker } = memoryTracker();
    const read = pending<string>();
    let runs = 0;
    const run = (signal: AbortSignal) => {
      runs += 1;
      return read.run(signal);
    };
    const first = tracker.track("dup", "/cfg/a.conf", run);
    const second = tracker.track("dup", "/cfg/a.conf", run);
    read.finish("done");
    expect(await first).toBe("done");
    expect(await second).toBe("done");
    expect(runs).toBe(1);
  });

  test("stopping a read rejects everyone waiting and keeps the previous result", async () => {
    const { tracker } = memoryTracker();
    const done = pending<{ timestamp: string }>();
    const earlier = tracker.track("diff", "/cfg/a.conf", done.run);
    done.finish({ timestamp: "old" });
    await earlier;

    const read = pending<{ timestamp: string }>();
    const result = tracker.track("diff", "/cfg/a.conf", read.run);
    const id = tracker.running()[0]!.id;
    expect(tracker.abort(id)).toBe(true);
    expect(tracker.runningFor("diff", "/cfg/a.conf")?.aborting).toBe(true);
    expect(read.signal()?.aborted).toBe(true);
    await expect(result).rejects.toBeInstanceOf(ReadAbortedError);
    expect((await tracker.last("diff", "/cfg/a.conf"))?.result).toEqual({ timestamp: "old" } as never);
    expect(tracker.abort(id)).toBe(false);
  });

  test("a read that finishes although it was stopped still counts as stopped", async () => {
    const { tracker } = memoryTracker();
    // Ignores the signal, like a program that ends on its own just then
    let finish!: (value: { timestamp: string }) => void;
    const result = tracker.track("diff", "/cfg/a.conf", () => new Promise((resolve) => (finish = resolve)));
    tracker.abort(tracker.running()[0]!.id);
    finish({ timestamp: "late" });
    await expect(result).rejects.toBeInstanceOf(ReadAbortedError);
    expect(await tracker.last("diff", "/cfg/a.conf")).toBeNull();
  });

  test("a failed read keeps its error and keeps nothing", async () => {
    const { tracker } = memoryTracker();
    await expect(tracker.track("dup", "/cfg/a.conf", () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await tracker.last("dup", "/cfg/a.conf")).toBeNull();
    expect(tracker.running()).toHaveLength(0);
  });

  test("a file list is kept like the others", async () => {
    const { tracker, saved } = memoryTracker();
    await tracker.track("list", "/cfg/a.conf", async () => ({ timestamp: "t", files: [] }));
    expect(Object.keys(saved.list ?? {})).toEqual(["/cfg/a.conf"]);
    expect((await tracker.last("list", "/cfg/a.conf"))?.result).toEqual({ timestamp: "t", files: [] });
  });
});
