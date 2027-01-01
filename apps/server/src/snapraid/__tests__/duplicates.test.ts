import { expect, test } from "bun:test";
import { join } from "node:path";
import type { DiffReport } from "@shared/types.ts";
import { deleteAudited, deletedFiles, dupGroups, insideDisk, markDeleted } from "../duplicates.ts";
import { auditKey } from "../audit-files.ts";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

const diff = (files: DiffReport["files"]): DiffReport => ({
  files,
  totalFiles: 0,
  equalFiles: 0,
  newFiles: 0,
  modifiedFiles: 0,
  deletedFiles: 0,
  movedFiles: 0,
  copiedFiles: 0,
  restoredFiles: 0,
  timestamp: "",
  rawOutput: "",
});

test("insideDisk - paths stay on their disk", () => {
  expect(insideDisk("/mnt/d1/", "movies/a.mkv")).toEqual("/mnt/d1/movies/a.mkv");
  expect(insideDisk("/mnt/d1", "/movies/a.mkv")).toEqual("/mnt/d1/movies/a.mkv");
  expect(insideDisk("/mnt/d1", "../d2/a.mkv")).toEqual(null);
  expect(insideDisk("/mnt/d1", "movies/../../etc/passwd")).toEqual(null);
  expect(insideDisk("/mnt/d1", "")).toEqual(null);
});

const emptyDup = (duplicates: Array<[string, string, string, string]>) => ({
  duplicates: duplicates.map(([disk, name, originalDisk, originalName]) => ({ disk, name, originalDisk, originalName, size: 4 })),
  totalDuplicates: duplicates.length,
  totalSize: 0,
  timestamp: "",
  rawOutput: "",
});

test("dupGroups - files of the same content share a group, also along chains", () => {
  const groupOf = dupGroups(emptyDup([
    ["d2", "b", "d1", "a"],
    ["d3", "c", "d2", "b"],
    ["d1", "y", "d1", "x"],
  ]));
  expect(groupOf("d1", "a")).toEqual(groupOf("d3", "c"));
  expect(groupOf("d2", "/b")).toEqual(groupOf("d1", "a"));
  expect(groupOf("d1", "x")).toEqual(groupOf("d1", "y"));
  expect(groupOf("d1", "x")).not.toEqual(groupOf("d1", "a"));
  expect(groupOf("d1", "nothing")).toBeUndefined();
});

test("deleteAudited - deletes only what the search, the audit and a last stat vouch for", async () => {
  const base = await mkdtemp(join(tmpdir(), "snapraid-test-"));
  const d1 = join(base, "d1");
  const d2 = join(base, "d2");
  try {
    await mkdir(d1);
    await mkdir(d2);
    for (const name of ["a", "b", "c", "e", "f", "g"]) {
      await writeFile(join(d1, name), "same");
      await writeFile(join(d2, name), "same");
    }
    await writeFile(join(d2, "h"), "same!"); // Grew
    const auditedSince = Date.now() + 60_000; // Nothing was written after the audit
    const pair = (name: string) => ({ disk: "d2", path: name, keepDisk: "d1", keepPath: name, size: 4 });
    const groupOf = dupGroups(emptyDup([
      ["d2", "a", "d1", "a"], ["d2", "b", "d1", "b"], ["d2", "c", "d1", "c"],
      ["d2", "e", "d1", "e"], ["d2", "g", "d1", "g"], ["d2", "h", "d1", "a"],
      ["d2", "none", "d2", "a"],
    ]));
    const failed = new Map([
      [auditKey("d2", "b"), "content_differs" as const],
      [auditKey("d1", "c"), "changed_since_sync" as const], // The copy that stays
    ]);
    const result = await deleteAudited(
      [
        pair("a"),
        pair("b"),
        pair("c"),
        pair("f"), // Not grouped by the fresh search
        { disk: "d2", path: "gone", keepDisk: "d1", keepPath: "a", size: 4 },
        { disk: "d2", path: "h", keepDisk: "d1", keepPath: "a", size: 4 },
        { disk: "d9", path: "x", keepDisk: "d1", keepPath: "a", size: 4 },
        { disk: "d2", path: "../d1/a", keepDisk: "d1", keepPath: "a", size: 4 },
        { disk: "d2", path: "g", keepDisk: "", keepPath: "", size: 4 }, // No copy stays
      ],
      { dataDisks: { d1, d2 }, groupOf, failed, auditedSince },
    );
    expect(result.deleted.map((file) => file.path)).toEqual(["a", "g"]);
    expect(result.skipped.map(({ path, reason }) => [path, reason])).toEqual([
      ["b", "content_differs"],
      ["c", "changed_since_sync"],
      ["f", "not_duplicate"],
      ["gone", "not_duplicate"],
      ["h", "size_differs"],
      ["x", "unknown_disk"],
      ["../d1/a", "outside_disk"],
    ]);
    expect((await stat(join(d1, "a"))).isFile()).toEqual(true);
    expect(await stat(join(d2, "a")).catch(() => null)).toEqual(null);
  } finally {
    await rm(base, { recursive: true });
  }
});

test("deleteAudited - a file written after the audit started is left alone", async () => {
  const base = await mkdtemp(join(tmpdir(), "snapraid-test-"));
  try {
    await mkdir(join(base, "d1"));
    await writeFile(join(base, "d1", "a"), "same");
    await writeFile(join(base, "d1", "b"), "same");
    const result = await deleteAudited(
      [{ disk: "d1", path: "b", keepDisk: "d1", keepPath: "a", size: 4 }],
      {
        dataDisks: { d1: join(base, "d1") },
        groupOf: dupGroups(emptyDup([["d1", "b", "d1", "a"]])),
        failed: new Map(),
        auditedSince: Date.now() - 60_000, // The files are newer than the audit
      },
    );
    expect(result.skipped.map(({ reason }) => reason)).toEqual(["changed_since_sync"]);
  } finally {
    await rm(base, { recursive: true });
  }
});

test("markDeleted - copies deleted since the last sync are marked from approvals and the last diff", () => {
  const dup = (disk: string, name: string, originalDisk: string, originalName: string) => ({
    disk, name, originalDisk, originalName, size: 4,
  });
  const deleted = deletedFiles(
    [
      { kind: "deleted", disk: "d2", path: "backup/a.mkv" },
      { kind: "changed", disk: "d1", path: "movies/b.mkv" }, // A change, not a deletion
    ],
    {
      files: [
        { status: "removed", name: "/old/c.mkv", disk: "d1" },
        { status: "updated", name: "movies/b.mkv", disk: "d1" },
      ],
      totalFiles: 2, equalFiles: 0, newFiles: 0, modifiedFiles: 1, deletedFiles: 1,
      movedFiles: 0, copiedFiles: 0, restoredFiles: 0, timestamp: "", rawOutput: "",
    },
  );
  const result = markDeleted(
    {
      duplicates: [
        { ...dup("d2", "backup/a.mkv", "d1", "movies/a.mkv"), gone: true },
        dup("d1", "movies/b.mkv", "d2", "backup/b.mkv"),
        dup("d3", "x/c.mkv", "d1", "old/c.mkv"),
      ],
      totalDuplicates: 3, totalSize: 12, timestamp: "", rawOutput: "",
    },
    deleted,
  );
  expect(result.duplicates.map((file) => [file.name, !!file.gone, !!file.originalGone])).toEqual([
    ["backup/a.mkv", true, false],
    ["movies/b.mkv", false, false],
    ["x/c.mkv", false, true],
  ]);
  // Old marks from elsewhere don't stay
  expect(markDeleted({ duplicates: [{ ...dup("d1", "a", "d1", "b"), gone: true }], totalDuplicates: 1, totalSize: 4, timestamp: "", rawOutput: "" }, new Set()).duplicates[0].gone).toBeUndefined();
});

