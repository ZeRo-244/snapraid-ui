import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRange, previewType, resolveDiskFile } from "../file-preview.ts";

const bytes = (...values: number[]) => new Uint8Array(values);
const text = (value: string) => new TextEncoder().encode(value);

test("previewType - by name first, then by the first bytes", () => {
  expect(previewType("poco f1/DSC07015.JPG", bytes())).toEqual({ kind: "image", mime: "image/jpeg" });
  expect(previewType("a/film.MKV", bytes()).kind).toEqual("video");
  expect(previewType("notes.txt", bytes()).kind).toEqual("text");
  // A browser's leftover download without a name that tells
  expect(previewType("Download/.org.chromium.Chromium.3owXEr", bytes(0xff, 0xd8, 0xff, 0xe0)).mime).toEqual("image/jpeg");
  expect(previewType("x", bytes(0, 0, 0, 0x18, ...text("ftypmp42"))).mime).toEqual("video/mp4");
  expect(previewType("x", bytes(0, 0, 0, 0x18, ...text("ftypheic"))).mime).toEqual("image/heic");
  expect(previewType("x", text("RIFF\0\0\0\0WEBP")).mime).toEqual("image/webp");
  expect(previewType("README", text("plain words\nand more")).kind).toEqual("text");
  expect(previewType("blob", bytes(1, 2, 0, 4)).kind).toEqual("none");
  // HTML is shown as text, never rendered
  expect(previewType("page.html", bytes()).mime).toEqual("text/plain; charset=utf-8");
});

test("parseRange - the forms browsers send", () => {
  expect(parseRange(undefined, 100)).toEqual(null);
  expect(parseRange("bytes=0-9", 100)).toEqual({ start: 0, end: 9 });
  expect(parseRange("bytes=90-", 100)).toEqual({ start: 90, end: 99 });
  expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
  expect(parseRange("bytes=50-500", 100)).toEqual({ start: 50, end: 99 });
  expect(parseRange("bytes=100-", 100)).toEqual("invalid");
  expect(parseRange("bytes=5-2", 100)).toEqual("invalid");
  expect(parseRange("items=0-1", 100)).toEqual("invalid");
});

test("resolveDiskFile - only regular files that stay on the disk, also through links", async () => {
  const base = await mkdtemp(join(tmpdir(), "snapraid-test-"));
  try {
    const disk = join(base, "d1");
    await mkdir(join(disk, "photos"), { recursive: true });
    await writeFile(join(disk, "photos", "a.jpg"), "x");
    await writeFile(join(base, "secret.txt"), "y");
    await symlink(join(base, "secret.txt"), join(disk, "escape.txt"));
    await symlink(join(disk, "photos", "a.jpg"), join(disk, "inside.jpg"));
    expect(await resolveDiskFile(disk, "photos/a.jpg")).toEqual(join(await import("node:fs/promises").then((fs) => fs.realpath(disk)), "photos", "a.jpg"));
    expect(await resolveDiskFile(disk, "inside.jpg")).not.toEqual(null);
    expect(await resolveDiskFile(disk, "escape.txt")).toEqual(null);
    expect(await resolveDiskFile(disk, "../secret.txt")).toEqual(null);
    expect(await resolveDiskFile(disk, "photos")).toEqual(null);
    expect(await resolveDiskFile(disk, "missing.jpg")).toEqual(null);
  } finally {
    await rm(base, { recursive: true });
  }
});
