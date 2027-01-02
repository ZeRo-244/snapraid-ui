import { expect, test } from "bun:test";
import type { DiffReport } from "@shared/types.ts";
import { positionLine } from "../parity-positions.ts";
import { filesChangedSinceSync, type PositionRun, positionKey, withoutOverlap } from "../position-overlap.ts";

const at = (entries: Array<[string, string, PositionRun[]]>) =>
  new Map(entries.map(([disk, path, runs]) => [positionKey(disk, path), runs]));

test("withoutOverlap - another disk's affected blocks at a position block a copy, the same disk's don't", () => {
  const positions = at([
    ["d2", "deleted", [[100, 10]]],
    ["d3", "meets", [[109, 1]]], // position 109 = d2's last
    ["d3", "next", [[110, 5]]], // right after, no overlap
    ["d2", "same-disk", [[100, 10]]],
  ]);
  const candidates = [
    { disk: "d3", path: "meets" },
    { disk: "d3", path: "next" },
    { disk: "d2", path: "same-disk" },
  ];
  const { allowed, overlapping } = withoutOverlap([{ disk: "d2", path: "deleted" }], candidates, positions);
  expect(allowed.map((file) => file.path)).toEqual(["next", "same-disk"]);
  expect(overlapping.map((file) => file.path)).toEqual(["meets"]);
});

test("withoutOverlap - a copy that goes takes its positions for the later ones", () => {
  const positions = at([
    ["d2", "a", [[0, 10], [50, 10]]],
    ["d3", "b", [[55, 1]]],
    ["d4", "c", [[20, 5]]],
    ["d4", "none", []],
  ]);
  const { allowed, overlapping } = withoutOverlap(
    [],
    [{ disk: "d2", path: "a" }, { disk: "d3", path: "b" }, { disk: "d4", path: "c" }, { disk: "d4", path: "none" }, {
      disk: "d1",
      path: "unknown",
    }],
    positions,
  );
  expect(allowed.map((file) => file.path)).toEqual(["a", "c", "none", "unknown"]);
  expect(overlapping.map((file) => file.path)).toEqual(["b"]);
});

test("withoutOverlap - merged ranges still find overlaps inside", () => {
  const positions = at([
    ["d1", "x", [[0, 10]]],
    ["d1", "y", [[10, 10]]],
    ["d1", "z", [[30, 10]]],
    ["d2", "in-gap", [[20, 10]]],
    ["d2", "inside", [[15, 1]]],
  ]);
  const affected = [{ disk: "d1", path: "z" }, { disk: "d1", path: "y" }, { disk: "d1", path: "x" }];
  const { allowed, overlapping } = withoutOverlap(
    affected,
    [{ disk: "d2", path: "in-gap" }, { disk: "d2", path: "inside" }],
    positions,
  );
  expect(allowed.map((file) => file.path)).toEqual(["in-gap"]);
  expect(overlapping.map((file) => file.path)).toEqual(["inside"]);
});

const diff = (timestamp: string, files: DiffReport["files"]): DiffReport => ({
  files,
  totalFiles: 0,
  equalFiles: 0,
  newFiles: 0,
  modifiedFiles: 0,
  deletedFiles: 0,
  movedFiles: 0,
  copiedFiles: 0,
  restoredFiles: 0,
  timestamp,
  rawOutput: "",
});

test("filesChangedSinceSync - removed and updated from a diff after the sync, plus approvals", () => {
  const found = filesChangedSinceSync(
    diff("2027-01-01T12:00:00Z", [
      { status: "removed", disk: "d1", name: "gone" },
      { status: "updated", disk: "d2", name: "changed" },
      { status: "added", disk: "d3", name: "new" },
      { status: "moved", disk: "d3", name: "moved" },
    ]),
    "2027-01-01T11:00:00Z",
    [
      { kind: "deleted", disk: "d1", path: "gone", approvedAt: "" },
      { kind: "deleted", disk: "d4", path: "/later", approvedAt: "" },
    ],
  );
  expect(found.files.map((file) => `${file.disk}/${file.path}`)).toEqual(["d1/gone", "d2/changed", "d4/later"]);
  expect(found.diffAt).toEqual("2027-01-01T12:00:00Z");
});

test("filesChangedSinceSync - a diff from before the last sync counts nothing", () => {
  const found = filesChangedSinceSync(
    diff("2027-01-01T10:00:00Z", [{ status: "removed", disk: "d1", name: "gone" }]),
    "2027-01-01T11:00:00Z",
    [],
  );
  expect(found).toEqual({ files: [], diffAt: null });
});

test("positionLine - one run of a file, escaped path", () => {
  expect(positionLine("file_pos:d2:a\\db/c.jpg:12345:7")).toEqual({
    key: positionKey("d2", "a:b/c.jpg"),
    run: [12345, 7],
  });
  expect(positionLine("file:d2:a:1:2:3:4")).toBeNull();
  expect(positionLine("file_pos:d2:a:x:7")).toBeNull();
});
