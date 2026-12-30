import { expect, test } from "bun:test";
import type { DiffFileInfo, DiffReport } from "@shared/types.ts";
import { guardPatternRegex, isValidGuardPattern, matchesGuardPatterns, parseGuardPatterns } from "@shared/sync-guard.ts";
import type { SnapRaidEngine } from "../../engine/engine.ts";
import { checkAllowList } from "../allow-lists.ts";
import { checkSyncGuard } from "../scheduler.ts";

const DUMP = "d4/immich/backups/immich-db-backup-*.sql.gz";

test("sync guard patterns - * and ? within a folder, ** across, */ any disk", () => {
  expect(matchesGuardPatterns([DUMP], "d4", "immich/backups/immich-db-backup-20261230T020000-v4.0.1-pg19.0.sql.gz")).toBe(true);
  expect(matchesGuardPatterns([DUMP], "d1", "immich/backups/immich-db-backup-1.sql.gz")).toBe(false);
  expect(matchesGuardPatterns([DUMP], "d4", "immich/backups/old/immich-db-backup-1.sql.gz")).toBe(false);
  expect(matchesGuardPatterns(["d4/immich/**.sql.gz"], "d4", "immich/backups/old/x.sql.gz")).toBe(true);
  expect(matchesGuardPatterns(["*/cache/?.tmp"], "d2", "cache/a.tmp")).toBe(true);
  expect(matchesGuardPatterns(["*/cache/?.tmp"], "d2", "cache/ab.tmp")).toBe(false);
  // Regex characters in names are literal
  expect(guardPatternRegex("d1/a+b (1).txt").test("d1/a+b (1).txt")).toBe(true);
  expect(matchesGuardPatterns([], "d4", "x")).toBe(false);
});

test("sync guard patterns - a disk and a path, one per line", () => {
  expect(isValidGuardPattern(DUMP)).toBe(true);
  expect(isValidGuardPattern("/immich/x")).toBe(false);
  expect(isValidGuardPattern("d4")).toBe(false);
  expect(isValidGuardPattern("d4/")).toBe(false);
  expect(parseGuardPatterns(`  ${DUMP}  \n\n*/x/y\n`)).toEqual([DUMP, "*/x/y"]);
});

const engineWith = (files: DiffFileInfo[], counts: Partial<DiffReport> = {}) =>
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
        ...counts,
      }),
  }) as unknown as SnapRaidEngine;

const dump = (status: DiffFileInfo["status"], day: number): DiffFileInfo => ({
  status,
  disk: "d4",
  name: `immich/backups/immich-db-backup-202612${day}T020000-v4.0.1-pg19.0.sql.gz`,
});

test("allow lists - only disk/path patterns are kept, trimmed, without empty lines", () => {
  expect(checkAllowList([` ${DUMP} `, ""])).toEqual([DUMP]);
  expect(checkAllowList(undefined)).toEqual([]);
  expect(() => checkAllowList(["/abs/path"])).toThrow();
  expect(() => checkAllowList("d4/x")).toThrow();
});

test("sync guard - files on the array's allow lists don't count, everything else still does", async () => {
  const schedule = { command: "sync" as const, maxDeletedFiles: 0, maxUpdatedFiles: 0 };
  const lists = { deletions: [DUMP], updates: ["*/immich/**/.immich"] };
  // The rotated dump alone: the sync runs
  expect(await checkSyncGuard(engineWith([dump("removed", 16)]), schedule, "/c", lists)).toEqual(null);
  expect(
    await checkSyncGuard(
      engineWith([{ status: "updated", disk: "d4", name: "immich/library/.immich" }]),
      schedule,
      "/c",
      lists,
    ),
  ).toEqual(null);

  // A deleted photo besides it is still one too many, and the dump is reported as not counted
  const skipped = await checkSyncGuard(
    engineWith([dump("removed", 16), { status: "removed", disk: "d4", name: "immich/library/a.jpg" }]),
    schedule,
    "/c",
    lists,
  );
  expect(skipped).toMatchObject({ skipReason: "too_many_deleted", deletedFiles: 1, limit: 0, allowedFiles: 1 });

  // The deletion list doesn't excuse changes
  const changed = await checkSyncGuard(engineWith([dump("updated", 16)]), schedule, "/c", { ...lists, updates: [] });
  expect(changed).toMatchObject({ skipReason: "too_many_updated", updatedFiles: 1 });
  expect(changed?.allowedFiles).toBeUndefined();
});

test("sync guard - a diff listing fewer files than it counts excuses only the listed ones", async () => {
  const skipped = await checkSyncGuard(
    engineWith([dump("removed", 16)], { deletedFiles: 3 }),
    { command: "sync", maxDeletedFiles: 1 },
    "/c",
    { deletions: [DUMP], updates: [] },
  );
  expect(skipped).toMatchObject({ skipReason: "too_many_deleted", deletedFiles: 2, allowedFiles: 1 });
});
