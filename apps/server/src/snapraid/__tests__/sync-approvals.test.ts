import { expect, test } from "bun:test";
import type { DiffFileInfo } from "@shared/types.ts";
import type { SnapRaidEngine } from "../../engine/engine.ts";
import { checkSyncGuard } from "../../schedule/scheduler.ts";
import { getApprovals, isApproved, setApprovals, spendApprovals } from "../sync-approvals.ts";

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
