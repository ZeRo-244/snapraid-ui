import { expect, test } from "bun:test";
import { createProtectedFiles, folderView, NotListedError, parseFileLine, type ProtectedFile, searchFiles } from "../protected-files.ts";
import { createReadTracker } from "../../reads/reads.ts";
import { assertRejects } from "../../__tests__/assert-error.ts";

const file = (disk: string, path: string, size: number): ProtectedFile => ({ disk, path, size, mtime: 1_790_000_000 });

const FILES = [
  file("d1", "movies/a.mkv", 700),
  file("d2", "movies/b.mkv", 300),
  file("d1", "movies/old/c.mkv", 50),
  file("d2", "photos/2026/x.jpg", 2000),
  file("d1", "readme.txt", 1),
];

test("protected files - a line of the list, with an escaped colon", () => {
  expect(parseFileLine("file:d1:/a\\d b.txt:42:1790000000:5:99")).toEqual(file("d1", "a: b.txt", 42));
  expect(parseFileLine("summary:file_count:5")).toEqual(null);
});

test("protected files - the top folders of every disk merged, biggest first, and the files next to them", () => {
  const view = folderView(FILES, "");
  expect(view.folders).toEqual([
    { name: "photos", path: "photos", files: 1, bytes: 2000, disks: ["d2"] },
    { name: "movies", path: "movies", files: 3, bytes: 1050, disks: ["d1", "d2"] },
  ]);
  expect(view.files.map((f) => f.name)).toEqual(["readme.txt"]);
  expect([view.totalFiles, view.totalSize]).toEqual([5, 3051]);
});

test("protected files - a folder, its files up to the limit with their number", () => {
  const view = folderView(FILES, "movies", 1);
  expect(view.folders.map((f) => [f.path, f.files])).toEqual([["movies/old", 1]]);
  expect(view.files.map((f) => f.name)).toEqual(["movies/a.mkv"]);
  expect(view.fileCount).toEqual(2);
});

test("protected files - a search ignores case and a leading slash, and counts every match", () => {
  const found = searchFiles(FILES, "MKV", 2);
  expect(found.matches.map((f) => f.name)).toEqual(["movies/a.mkv", "movies/b.mkv"]);
  expect(found.total).toEqual(3);
  expect(found.disks).toEqual([
    { disk: "d1", files: 2, bytes: 750 },
    { disk: "d2", files: 1, bytes: 300 },
  ]);
  expect(searchFiles(FILES, "/photos/2026").total).toEqual(1);
  expect(searchFiles(FILES, "  ").total).toEqual(0);
});

test("protected files - listed only on request, folders and searches use the kept list", async () => {
  let reads = 0;
  const tracker = createReadTracker({ load: async () => ({}), save: async () => {} });
  const list = createProtectedFiles(tracker, async () => {
    reads++;
    return FILES;
  });
  // Nothing read yet: a folder does not start a list
  await assertRejects(() => list.folder("/a.conf", ""), NotListedError);
  expect((await list.last("/a.conf")).result).toBeNull();
  expect(reads).toEqual(0);

  const info = await list.check("/a.conf");
  expect([info.totalFiles, info.totalSize]).toEqual([5, 3051]);
  await Promise.all([list.folder("/a.conf", ""), list.search("/a.conf", "mkv"), list.folder("/a.conf", "movies")]);
  expect(reads).toEqual(1);
  expect((await list.last("/a.conf")).result?.totalFiles).toEqual(5);

  // Only a new check reads again
  await list.check("/a.conf");
  expect(reads).toEqual(2);
});
