import { expect, test } from "bun:test";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SmartDiskInfo } from "@shared/types.ts";
import { liveSmartStamp, readLiveSmart, withLiveSmart } from "../smart-live.ts";

const report = (temperature: number, serial = "S2") =>
  [
    `attr:/dev/sde:d2:serial:${serial}`,
    "attr:/dev/sde:d2:size:8001563222016",
    "smart:/dev/sde:d2",
    "attr:/dev/sde:d2:flags:0:0",
    "attr:/dev/sde:d2:afr:0.05:0.0487",
    `attr:/dev/sde:d2:temperature:${temperature}`,
    "attr:/dev/sde:d2:9:55700:d994:37:37:0:Power_On_Hours:oldage:always:never",
  ].join("\n") + "\n";

const engineDisk = (measuredAt: string, serial = "S2"): SmartDiskInfo => ({
  name: "d2",
  device: "/dev/sde",
  status: "OK",
  serial,
  size: "8001563222016",
  temperature: 34,
  measuredAt,
  standby: true,
  attributes: [],
});

test("readLiveSmart - one reading per disk file, with the time the file was written; others left out", async () => {
  const dir = await mkdtemp(join(tmpdir(), "smart-live-"));
  try {
    await writeFile(join(dir, "d2.log"), report(39));
    await utimes(join(dir, "d2.log"), new Date("2026-12-30T20:51:22Z"), new Date("2026-12-30T20:51:22Z"));
    await writeFile(join(dir, ".d4.tmp"), report(30));
    await writeFile(join(dir, "d1.log"), "no report\n");
    const readings = await readLiveSmart(dir);
    expect([...readings.keys()]).toEqual(["d2"]);
    expect(readings.get("d2")?.measuredAt).toEqual("2026-12-30T20:51:22.000Z");
    expect(readings.get("d2")?.disk).toMatchObject({ temperature: 39, failureProbability: 4.87, powerOnHours: 55700 });
    expect(await liveSmartStamp(dir)).toContain("d2.log@");
    expect(await readLiveSmart(join(dir, "missing"))).toEqual(new Map());
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("withLiveSmart - a newer reading of the same disk replaces the values, power and size stay", () => {
  const live = new Map([["d2", { disk: { name: "d2", device: "/dev/sde", status: "OK" as const, serial: "S2", temperature: 39, size: "8.0 TB", attributes: [] }, measuredAt: "2026-12-30T20:51:22.000Z" }]]);

  expect(withLiveSmart([engineDisk("2026-12-30T20:23:12.000Z")], live)[0]).toMatchObject({
    temperature: 39,
    measuredAt: "2026-12-30T20:51:22.000Z",
    size: "8001563222016",
    standby: true,
  });
  // The engine's reading is newer, e.g. a job's thermal check
  expect(withLiveSmart([engineDisk("2026-12-30T20:52:00.000Z")], live)[0].temperature).toEqual(34);
  // Another disk of that name (a replaced one, or another array's)
  expect(withLiveSmart([engineDisk("2026-12-30T20:23:12.000Z", "OTHER")], live)[0].temperature).toEqual(34);
});
