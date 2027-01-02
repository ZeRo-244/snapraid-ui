import { expect, test } from "bun:test";
import type { DiffFileInfo, DiffReport } from "@shared/types.ts";
import type { SnapRaidEngine } from "../../engine/engine.ts";
import { checkSyncGuard } from "../../schedule/scheduler.ts";
import {
  approvalLookup,
  getApprovals,
  isApproved,
  MAX_APPROVALS,
  newApprovalCount,
  pruneApprovals,
  setApprovals,
  spendApprovals,
} from "../sync-approvals.ts";

const CONFIG = "/approvals-test/snapraid.conf";

test("sync approvals - approve, withdraw, per kind and array", async () => {
  await setApprovals(CONFIG, "deleted", [{ disk: "d1", path: "a.txt" }, { disk: "d1", path: "b.txt" }], true);
  await setApprovals(CONFIG, "changed", [{ disk: "d2", path: "c.txt" }], true);
  // Approving again doesn't duplicate it
  await setApprovals(CONFIG, "deleted", [{ disk: "d1", path: "a.txt" }], true);
  expect((await getApprovals(CONFIG)).map((a) => `${a.kind}:${a.disk}/${a.path}`).sort()).toEqual([
    "changed:d2/c.txt",
    "deleted:d1/a.txt",
    "deleted:d1/b.txt",
  ]);
  expect(await getApprovals("/other/snapraid.conf")).toEqual([]);

  await setApprovals(CONFIG, "deleted", [{ disk: "d1", path: "b.txt" }], false);
  const left = await getApprovals(CONFIG);
  expect(isApproved(left, "removed", "d1", "a.txt")).toBe(true);
  expect(isApproved(left, "removed", "d1", "b.txt")).toBe(false);
  // A deletion approval doesn't cover a change of the same file
  expect(isApproved(left, "updated", "d1", "a.txt")).toBe(false);
  expect(isApproved(left, "updated", "d2", "c.txt")).toBe(true);

  await setApprovals(CONFIG, "deleted", [{ disk: "d1", path: "a.txt" }], false);
  await setApprovals(CONFIG, "changed", [{ disk: "d2", path: "c.txt" }], false);
  expect(await getApprovals(CONFIG)).toEqual([]);
});

test("sync approvals - a successful sync spends what was approved before it started", async () => {
  await setApprovals(CONFIG, "deleted", [{ disk: "d1", path: "old.txt" }], true, new Date("2026-12-31T10:00:00Z"));
  await setApprovals(CONFIG, "deleted", [{ disk: "d1", path: "during.txt" }], true, new Date("2026-12-31T10:05:00Z"));
  await spendApprovals(CONFIG, "2026-12-31T10:01:00.000Z");
  expect((await getApprovals(CONFIG)).map((a) => a.path)).toEqual(["during.txt"]);
  await spendApprovals(CONFIG, "2026-12-31T11:00:00.000Z");
  expect(await getApprovals(CONFIG)).toEqual([]);
});

const engineWith = (files: DiffFileInfo[]) =>
  ({
    readDiff: () =>
      Promise.resolve({
        files,
        totalFiles: files.length,
        equalFiles: 0,
        newFiles: 0,
        modifiedFiles: files.filter((file) => file.status === "updated").length,
        deletedFiles: files.filter((file) => file.status === "removed").length,
        movedFiles: 0,
        copiedFiles: 0,
        restoredFiles: 0,
        timestamp: "",
        rawOutput: "",
      }),
  }) as unknown as SnapRaidEngine;

test("sync guard - approved files pass the 0/0 limits, others still count", async () => {
  const schedule = { command: "sync" as const, maxDeletedFiles: 0, maxUpdatedFiles: 0 };
  const none = { deletions: [], updates: [] };
  const approvals = [
    { kind: "deleted" as const, disk: "d1", path: "gone.txt", approvedAt: "2026-12-31T10:00:00Z" },
    { kind: "changed" as const, disk: "d2", path: "edited.txt", approvedAt: "2026-12-31T10:00:00Z" },
  ];
  const approvedOnly = engineWith([
    { status: "removed", disk: "d1", name: "gone.txt" },
    { status: "updated", disk: "d2", name: "edited.txt" },
  ]);
  expect(await checkSyncGuard(approvedOnly, schedule, "/c", none, approvals)).toEqual(null);

  const plusOne = engineWith([
    { status: "removed", disk: "d1", name: "gone.txt" },
    { status: "removed", disk: "d1", name: "other.txt" },
  ]);
  expect(await checkSyncGuard(plusOne, schedule, "/c", none, approvals)).toMatchObject({
    skipReason: "too_many_deleted",
    deletedFiles: 1,
    allowedFiles: 1,
  });
});

test("sync approvals - a finished diff drops approvals of files it no longer lists", async () => {
  const config = "/approvals-prune-test/snapraid.conf";
  const before = new Date("2026-12-31T10:00:00Z");
  await setApprovals(config, "changed", [{ disk: "d4", path: "x/.immich" }, { disk: "d4", path: "y/.immich" }], true, before);
  await setApprovals(config, "deleted", [{ disk: "d4", path: "x/.immich" }], true, before);
  await setApprovals(config, "deleted", [{ disk: "d1", path: "late.txt" }], true, new Date("2026-12-31T10:05:00Z"));
  const diff = (files: DiffFileInfo[], extra: Partial<DiffReport> = {}): DiffReport => ({
    files,
    totalFiles: files.length,
    equalFiles: 0,
    newFiles: 0,
    modifiedFiles: files.filter((f) => f.status === "updated").length,
    deletedFiles: files.filter((f) => f.status === "removed").length,
    movedFiles: 0,
    copiedFiles: 0,
    restoredFiles: 0,
    timestamp: "2026-12-31T10:03:00Z",
    rawOutput: "",
    ...extra,
  });
  const listed: DiffFileInfo[] = [
    { status: "removed", name: "x/.immich", disk: "d4" },
    { status: "updated", name: "y/.immich", disk: "d4" },
  ];
  const describe = async () => (await getApprovals(config)).map((a) => `${a.kind}:${a.disk}/${a.path}`).sort();

  // A stopped diff or a cut-off file list decides nothing
  await pruneApprovals(config, diff([], { failed: true }), "2026-12-31T10:01:00.000Z");
  await pruneApprovals(config, diff(listed, { deletedFiles: 5 }), "2026-12-31T10:01:00.000Z");
  expect(await describe()).toHaveLength(4);

  // x is removed now, not changed; y still changed; the approval made during the diff stays
  await pruneApprovals(config, diff(listed), "2026-12-31T10:01:00.000Z");
  expect(await describe()).toEqual(["changed:d4/y/.immich", "deleted:d1/late.txt", "deleted:d4/x/.immich"]);

  await pruneApprovals(config, diff([]), "2026-12-31T11:00:00.000Z");
  expect(await getApprovals(config)).toEqual([]);
});

test("sync approvals - new approvals of a batch: already approved ones and repeats don't count", () => {
  const approvals = [
    { kind: "deleted" as const, disk: "d1", path: "a", approvedAt: "" },
    { kind: "changed" as const, disk: "d1", path: "b", approvedAt: "" },
  ];
  expect(newApprovalCount(approvals, "deleted", [
    { disk: "d1", path: "a" }, // approved already
    { disk: "d1", path: "b" }, // approved as changed only: a new deletion approval
    { disk: "d2", path: "a" },
    { disk: "d2", path: "a" }, // repeated
  ])).toBe(2);
});

test("sync approvals - lookups and a large batch stay fast with many approvals", async () => {
  const config = "/approvals-large/snapraid.conf";
  const first = Array.from({ length: 6132 }, (_, i) => ({ disk: "d2", path: `old/${i}` }));
  const batch = Array.from({ length: 5000 }, (_, i) => ({ disk: "d3", path: `new/${i}` }));
  const started = performance.now();
  await setApprovals(config, "deleted", first, true);
  const list = await setApprovals(config, "deleted", batch, true);
  expect(list.length).toBe(11_132);
  const isApprovedNow = approvalLookup(list);
  let found = 0;
  for (let i = 0; i < 100_000; i++) if (isApprovedNow("removed", "d3", `new/${i}`)) found++;
  expect(found).toBe(5000);
  // Was a comparison of every entry with every file: seconds, now well under one
  expect(performance.now() - started).toBeLessThan(5000);
  expect(MAX_APPROVALS).toBe(100_000);
  await setApprovals(config, "deleted", [...first, ...batch], false);
  expect(await getApprovals(config)).toEqual([]);
});
