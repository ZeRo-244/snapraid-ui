import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuplicateDeletion, DupReport } from "@shared/types.ts";
import { auditKey, type AuditResult } from "../audit-files.ts";
import { auditTargets, CleanupRunningError, createCleanupRunner } from "../duplicate-cleanup.ts";
import { positionKey } from "../position-overlap.ts";

const until = async (check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
};

const setup = async () => {
  const base = await mkdtemp(join(tmpdir(), "snapraid-test-"));
  await mkdir(join(base, "d1"));
  await mkdir(join(base, "d2"));
  const files: DuplicateDeletion[] = [];
  const dup: DupReport = { duplicates: [], totalDuplicates: 0, totalSize: 0, timestamp: "", rawOutput: "" };
  for (const name of ["a", "b", "c"]) {
    await writeFile(join(base, "d1", name), "same");
    await writeFile(join(base, "d2", name), "same");
    files.push({ disk: "d2", path: name, keepDisk: "d1", keepPath: name, size: 4 });
    dup.duplicates.push({ disk: "d2", name, originalDisk: "d1", originalName: name, size: 4 });
  }
  return { base, files, dup, dataDisks: { d1: join(base, "d1"), d2: join(base, "d2") } };
};

test("auditTargets - every copy involved once, also the ones that stay", () => {
  expect(auditTargets([
    { disk: "d2", path: "a", keepDisk: "d1", keepPath: "a", size: 4 },
    { disk: "d3", path: "a", keepDisk: "d1", keepPath: "a", size: 4 },
    { disk: "d4", path: "x", keepDisk: "", keepPath: "", size: 7 },
  ]).map((file) => `${file.disk}/${file.path}`)).toEqual(["d2/a", "d1/a", "d3/a", "d4/x"]);
});

test("cleanup runner - search, audit, delete what passed, approve it", async () => {
  const { base, files, dup, dataDisks } = await setup();
  try {
    const runner = createCleanupRunner();
    const approved: string[] = [];
    let audited: string[] = [];
    const started = runner.start("/x/snapraid.conf", files, {
      dataDisks: async () => dataDisks,
      readDup: async () => dup,
      abortDup: () => {},
      affected: async () => ({ files: [], diffAt: null }),
      positions: async () => new Map(),
      audit: async (targets, _signal, onProgress): Promise<AuditResult> => {
        audited = targets.map((file) => `${file.disk}/${file.path}`);
        onProgress({ percent: 50, processedMB: 0 });
        return { failed: new Map([[auditKey("d2", "b"), "content_differs"]]), completed: true };
      },
      approve: async (deleted) => { approved.push(...deleted.map((file) => file.path)); },
      now: () => Date.now() + 60_000,
    });
    expect(started.phase).toEqual("dup");
    expect(started.auditBytes).toEqual(24);
    expect(() => runner.start("/x/snapraid.conf", files, {} as never)).toThrow(CleanupRunningError);
    await until(() => runner.status()?.phase === "done");
    const status = runner.status();
    expect(audited).toEqual(["d2/a", "d1/a", "d2/b", "d1/b", "d2/c", "d1/c"]);
    expect(status?.deleted.map((file) => file.path)).toEqual(["a", "c"]);
    expect(status?.skipped.map(({ path, reason }) => [path, reason])).toEqual([["b", "content_differs"]]);
    expect(status?.approved).toEqual(2);
    expect(approved).toEqual(["a", "c"]);
    expect(status?.audit?.percent).toEqual(50);
    expect((await stat(join(base, "d2", "b"))).isFile()).toEqual(true);
  } finally {
    await rm(base, { recursive: true });
  }
});

test("cleanup runner - cancelling during the audit deletes nothing", async () => {
  const { base, files, dup, dataDisks } = await setup();
  try {
    const runner = createCleanupRunner();
    let auditing = false;
    runner.start("/x/snapraid.conf", files, {
      dataDisks: async () => dataDisks,
      readDup: async () => dup,
      abortDup: () => {},
      affected: async () => ({ files: [], diffAt: null }),
      positions: async () => new Map(),
      audit: (_targets, signal) => {
        auditing = true;
        return new Promise((resolve) =>
          signal.addEventListener("abort", () => resolve({ failed: new Map(), completed: false })));
      },
      approve: async () => {},
    });
    await until(() => auditing);
    expect(runner.status()?.phase).toEqual("audit");
    expect(runner.cancel()).toEqual(true);
    await until(() => runner.status()?.phase === "done");
    expect(runner.status()?.cancelled).toEqual(true);
    expect(runner.status()?.deleted).toEqual([]);
    expect((await stat(join(base, "d2", "a"))).isFile()).toEqual(true);
    expect(runner.cancel()).toEqual(false);
  } finally {
    await rm(base, { recursive: true });
  }
});

test("cleanup runner - an audit that didn't finish deletes nothing and says so", async () => {
  const { base, files, dup, dataDisks } = await setup();
  try {
    const runner = createCleanupRunner();
    runner.start("/x/snapraid.conf", files, {
      dataDisks: async () => dataDisks,
      readDup: async () => dup,
      abortDup: () => {},
      affected: async () => ({ files: [], diffAt: null }),
      positions: async () => new Map(),
      audit: async () => ({ failed: new Map(), completed: false }),
      approve: async () => {},
    });
    await until(() => runner.status()?.phase === "done");
    expect(runner.status()?.error).toContain("stopped");
    expect(runner.status()?.deleted).toEqual([]);
  } finally {
    await rm(base, { recursive: true });
  }
});

test("cleanup runner - cancelling during the search stops it", async () => {
  const { base, files, dataDisks } = await setup();
  try {
    const runner = createCleanupRunner();
    let rejectDup: (error: Error) => void = () => {};
    let dupAborted = false;
    runner.start("/x/snapraid.conf", files, {
      dataDisks: async () => dataDisks,
      readDup: () => new Promise((_, reject) => { rejectDup = reject; }),
      abortDup: () => { dupAborted = true; rejectDup(new Error("stopped")); },
      audit: async () => ({ failed: new Map(), completed: true }),
      approve: async () => {},
      affected: async () => ({ files: [], diffAt: null }),
      positions: async () => new Map(),
    });
    expect(runner.cancel()).toEqual(true);
    await until(() => runner.status()?.phase === "done");
    expect(dupAborted).toEqual(true);
    expect(runner.status()?.cancelled).toEqual(true);
  } finally {
    await rm(base, { recursive: true });
  }
});

test("cleanup runner - a copy that would meet another disk's affected positions is skipped, not audited", async () => {
  const { base, files, dup, dataDisks } = await setup();
  try {
    const runner = createCleanupRunner();
    let audited: string[] = [];
    let asked: string[] = [];
    runner.start("/x/snapraid.conf", files, {
      dataDisks: async () => dataDisks,
      readDup: async () => dup,
      abortDup: () => {},
      // Deleted on d3 since the sync, at positions 100-109
      affected: async () => ({ files: [{ disk: "d3", path: "old" }], diffAt: "2027-01-01T10:00:00Z" }),
      positions: async (refs) => {
        asked = refs.map((file) => `${file.disk}/${file.path}`);
        return new Map([
          [positionKey("d3", "old"), [[100, 10]]],
          [positionKey("d2", "a"), [[0, 5]]],
          [positionKey("d2", "b"), [[105, 2]]], // meets d3's deleted blocks
          [positionKey("d2", "c"), [[200, 5]]],
        ]);
      },
      audit: async (targets): Promise<AuditResult> => {
        audited = targets.map((file) => `${file.disk}/${file.path}`);
        return { failed: new Map(), completed: true };
      },
      approve: async () => {},
      now: () => Date.now() + 60_000,
    });
    await until(() => runner.status()?.phase === "done");
    const status = runner.status();
    expect(asked).toEqual(["d3/old", "d2/a", "d2/b", "d2/c"]);
    expect(audited).toEqual(["d2/a", "d1/a", "d2/c", "d1/c"]);
    expect(status?.deleted.map((file) => file.path)).toEqual(["a", "c"]);
    expect(status?.skipped.map(({ path, reason }) => [path, reason])).toEqual([["b", "parity_overlap"]]);
    expect(status?.affectedFiles).toEqual(1);
    expect(status?.affectedDiffAt).toEqual("2027-01-01T10:00:00Z");
    expect(status?.index).toEqual(3);
    expect((await stat(join(base, "d2", "b"))).isFile()).toEqual(true);
  } finally {
    await rm(base, { recursive: true });
  }
});

test("cleanup runner - without positions from SnapRAID nothing is deleted", async () => {
  const { base, files, dup, dataDisks } = await setup();
  try {
    const runner = createCleanupRunner();
    let audited = false;
    runner.start("/x/snapraid.conf", files, {
      dataDisks: async () => dataDisks,
      readDup: async () => dup,
      abortDup: () => {},
      affected: async () => ({ files: [], diffAt: null }),
      positions: async () => { throw new Error("SnapRAID couldn't list the parity positions"); },
      audit: async () => { audited = true; return { failed: new Map(), completed: true }; },
      approve: async () => {},
    });
    await until(() => runner.status()?.phase === "done");
    expect(runner.status()?.error).toContain("parity positions");
    expect(runner.status()?.deleted).toEqual([]);
    expect(audited).toEqual(false);
    expect((await stat(join(base, "d2", "a"))).isFile()).toEqual(true);
  } finally {
    await rm(base, { recursive: true });
  }
});
