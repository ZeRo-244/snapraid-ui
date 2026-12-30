import { expect, test } from "bun:test";
import type { DeviceInfo, ProbeReport, SmartDiskInfo, SpindownDisk, SpindownStatus } from "@shared/types.ts";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deviceFromSys,
  ioChanged,
  notePowerChange,
  powerDisplayChanges,
  parseDiskstats,
  updateWatchedDisks,
  type WatchedDisk,
  withWatchedPower,
  withWatchedSmart,
} from "../spindown.ts";

const stats = (sda1: string, sdb: string) =>
  parseDiskstats([
    `   8       0 sda 900 0 9000 10 500 0 5000 10 0 0 0 0 0 0 0 0 0`,
    `   8       1 sda1 ${sda1.split("/")[0]} 0 1 1 ${sda1.split("/")[1]} 0 1 1 0 0 0 0 0 0 0 0 0`,
    `   8      16 sdb ${sdb.split("/")[0]} 0 1 1 ${sdb.split("/")[1]} 0 1 1 0 0 0 0 0 0 0 0 0`,
  ].join("\n"));

const devices: Array<{ configPath: string; devices: DeviceInfo[] }> = [{
  configPath: "/c.conf",
  devices: [
    // A data disk with a partition, its counters are the partition's
    { majorMinor: "8:0", device: "/dev/sda", partMajorMinor: "8:1", partition: "/dev/sda1", diskName: "d1" },
    // A parity disk formatted without a partition table
    { majorMinor: "8:16", device: "/dev/sdb", partMajorMinor: "8:16", partition: "/dev/sdb", diskName: "parity" },
  ],
}];

const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes));
const IDLE = 30 * 60_000;

const run = (previous: Map<string, WatchedDisk>, sda1: string, sdb: string, minutes: number) =>
  updateWatchedDisks(previous, devices, stats(sda1, sdb), at(minutes), IDLE);

test("parseDiskstats - reads and writes completed by major:minor", () => {
  expect(stats("10/20", "30/40").get("8:1")).toEqual("10/20");
  expect(stats("10/20", "30/40").get("8:0")).toEqual("900/500");
});

test("updateWatchedDisks - spins a disk down once after the idle time", () => {
  const first = run(new Map(), "10/20", "30/40", 0);
  expect(first.idle).toEqual([]);

  // The parity is written to, the data disk stays quiet
  const later = run(first.disks, "10/20", "31/40", 20);
  expect(later.idle).toEqual([]);

  const idle = run(later.disks, "10/20", "31/40", 30);
  expect(idle.idle.map((disk) => disk.disk)).toEqual(["d1"]);

  // Marked as spun down, it is not sent to sleep again every minute
  idle.disks.get("/c.conf|d1")!.spunDownAt = at(30).toISOString();
  expect(run(idle.disks, "10/20", "31/40", 31).idle).toEqual([]);

  // The parity reaches its idle time half an hour after its last write
  expect(run(idle.disks, "10/20", "31/40", 50).idle.map((disk) => disk.disk)).toEqual(["parity"]);
});

test("updateWatchedDisks - activity on the partition wakes the disk, whole-disk I/O does not count", () => {
  const first = run(new Map(), "10/20", "30/40", 0);
  first.disks.get("/c.conf|d1")!.spunDownAt = at(0).toISOString();

  // Only the whole-disk line of sda changes (SMART, probe), the partition does not
  const smart = updateWatchedDisks(
    first.disks,
    devices,
    new Map([...stats("10/20", "30/40"), ["8:0", "999/999"]]),
    at(5),
    IDLE,
  );
  expect(smart.disks.get("/c.conf|d1")?.spunDownAt).toEqual(at(0).toISOString());

  const woken = run(smart.disks, "11/20", "30/40", 10);
  expect(woken.disks.get("/c.conf|d1")?.spunDownAt).toEqual(undefined);
  expect(woken.disks.get("/c.conf|d1")?.lastActivity).toEqual(at(10).toISOString());
});

test("updateWatchedDisks - disks without counters are not watched", () => {
  const result = updateWatchedDisks(new Map(), devices, new Map(), at(0), IDLE);
  expect(result.disks.size).toEqual(0);
});

test("updateWatchedDisks - the power display shows a disk asleep from the start until its counters move", () => {
  const ASLEEP = 5 * 60_000;
  const check = (previous: Map<string, WatchedDisk>, sda1: string, sdb: string, minutes: number) =>
    updateWatchedDisks(previous, devices, stats(sda1, sdb), at(minutes), Infinity, ASLEEP);
  const asleep = (result: ReturnType<typeof check>, disk: string) => result.disks.get(`/c.conf|${disk}`)?.assumedAsleepAt;

  // Seen for the first time: asleep, nothing is known about its last access
  const first = check(new Map(), "10/20", "30/40", 0);
  expect([asleep(first, "d1"), asleep(first, "parity")]).toEqual([at(0).toISOString(), at(0).toISOString()]);
  expect(first.idle).toEqual([]);

  // The parity is written to: awake; the quiet data disk stays asleep
  const written = check(first.disks, "10/20", "31/40", 1);
  expect([asleep(written, "d1"), asleep(written, "parity")]).toEqual([at(0).toISOString(), undefined]);

  // Five minutes after its write the parity shows asleep again, no spindown (it is off)
  const later = check(written.disks, "10/20", "31/40", 5);
  expect(asleep(later, "parity")).toEqual(undefined);
  const quiet = check(later.disks, "10/20", "31/40", 6);
  expect(asleep(quiet, "parity")).toEqual(at(6).toISOString());
  expect(quiet.idle).toEqual([]);

  // Any access shows it awake
  expect(asleep(check(quiet.disks, "11/20", "31/40", 7), "d1")).toEqual(undefined);

  // Without the power display nothing is assumed, the spindown waits its full idle time after a start
  const plain = run(new Map(), "10/20", "30/40", 0);
  expect(plain.disks.get("/c.conf|d1")?.assumedAsleepAt).toEqual(undefined);
  expect(plain.idle).toEqual([]);
});

const status = (enabled: boolean, disks: SpindownDisk[]): SpindownStatus => ({
  enabled: false,
  idleMinutes: 30,
  powerDisplay: { enabled, idleSeconds: 300 },
  disks,
});

const report: ProbeReport = {
  disks: [
    { name: "d1", device: "/dev/sda", status: "Active" },
    { name: "parity", device: "/dev/sdb", status: "Active" },
    { name: "d2", device: "/dev/sdc", status: "Unknown" },
  ],
  timestamp: "",
  rawOutput: "",
};

test("withWatchedPower - the watch decides for the disks it knows, while the power display is on", () => {
  const watched: SpindownDisk[] = [
    { configPath: "/c.conf", disk: "d1", device: "/dev/sda", lastActivity: "", assumedAsleepAt: at(5).toISOString() },
    { configPath: "/c.conf", disk: "parity", device: "/dev/sdb", lastActivity: "" },
    { configPath: "/other.conf", disk: "d2", device: "/dev/sdc", lastActivity: "", assumedAsleepAt: at(5).toISOString() },
  ];
  expect(withWatchedPower(report, status(true, watched), "/c.conf").disks.map((disk) => disk.status))
    .toEqual(["Standby", "Active", "Unknown"]);
  expect(withWatchedPower(report, status(false, watched), "/c.conf")).toBe(report);
});

test("deviceFromSys - device numbers of the disk and the partition a mapping sits on", async () => {
  const sys = await mkdtemp(join(tmpdir(), "sysblock-"));
  const entry = async (name: string, dev: string, holders: string[] = []) => {
    await mkdir(join(sys, name, "holders"), { recursive: true });
    await writeFile(join(sys, name, "dev"), `${dev}\n`);
    for (const holder of holders) await writeFile(join(sys, name, "holders", holder), "");
  };
  try {
    // A Seagate layout: Microsoft reserved partition, then the VeraCrypt one
    await entry("sdc", "8:32");
    await entry("sdc/sdc1", "8:33");
    await entry("sdc/sdc2", "8:34", ["dm-1"]);
    await entry("sdc1", "8:33");
    await entry("sdc2", "8:34", ["dm-1"]);
    expect(await deviceFromSys("d3", "/dev/sdc", sys)).toEqual({
      majorMinor: "8:32", device: "/dev/sdc", partMajorMinor: "8:34", partition: "/dev/sdc2", diskName: "d3",
    });

    // Without partitions the whole disk counts
    await entry("sdd", "8:48");
    expect((await deviceFromSys("parity", "/dev/sdd", sys))?.partMajorMinor).toEqual("8:48");

    expect(await deviceFromSys("d9", "/dev/sdz", sys)).toEqual(null);
    expect(await deviceFromSys("d9", "/dev/../etc", sys)).toEqual(null);
  } finally {
    await rm(sys, { recursive: true, force: true });
  }
});

test("notePowerChange - spinning disks by hand shows on the power display at once", () => {
  const ASLEEP = 5 * 60_000;
  const { disks } = updateWatchedDisks(new Map(), devices, stats("10/20", "30/40"), at(0), Infinity, ASLEEP);
  // Woken by the I/O of the start check: both awake
  notePowerChange(disks, "/c.conf", "up", [], at(1));
  expect([...disks.values()].map((disk) => disk.assumedAsleepAt)).toEqual([undefined, undefined]);
  expect(disks.get("/c.conf|d1")?.lastActivity).toEqual(at(1).toISOString());

  // Only the named disk, only in its config
  notePowerChange(disks, "/c.conf", "down", ["parity"], at(2));
  notePowerChange(disks, "/other.conf", "down", [], at(2));
  expect([disks.get("/c.conf|d1")?.assumedAsleepAt, disks.get("/c.conf|parity")?.assumedAsleepAt])
    .toEqual([undefined, at(2).toISOString()]);
});

test("powerDisplayChanges - a log line when the display shows a disk asleep or awake", () => {
  const ASLEEP = 5 * 60_000;
  const check = (previous: Map<string, WatchedDisk>, sda1: string, sdb: string, minutes: number) =>
    updateWatchedDisks(previous, devices, stats(sda1, sdb), at(minutes), Infinity, ASLEEP).disks;
  const time = (minutes: number) => at(minutes).toTimeString().slice(0, 8);

  const first = check(new Map(), "10/20", "30/40", 0);
  expect(powerDisplayChanges(new Map(), first)).toEqual([
    "💤 d1 (/dev/sda) shown asleep: first check since the start",
    "💤 parity (/dev/sdb) shown asleep: first check since the start",
  ]);

  const written = check(first, "10/20", "31/40", 1);
  expect(powerDisplayChanges(first, written)).toEqual(["⚡ parity (/dev/sdb) shown awake: I/O seen"]);

  // Nothing changes, nothing is logged
  const same = check(written, "10/20", "31/40", 2);
  expect(powerDisplayChanges(written, same)).toEqual([]);

  const quiet = check(same, "10/20", "31/40", 6);
  expect(powerDisplayChanges(same, quiet)).toEqual([`💤 parity (/dev/sdb) shown asleep: no I/O since ${time(1)}`]);
});

test("withWatchedSmart - a disk the watch shows awake is no longer in standby, an asleep one is", () => {
  const disks: SmartDiskInfo[] = [
    // The daemon's power state is as old as its last probe
    { name: "d1", device: "/dev/sda", status: "OK", temperature: 47, standby: true },
    { name: "parity", device: "/dev/sdb", status: "OK", temperature: 50 },
    { name: "d2", device: "/dev/sdc", status: "OK", standby: true },
  ];
  const watched: SpindownDisk[] = [
    { configPath: "/c.conf", disk: "d1", device: "/dev/sda", lastActivity: "" },
    { configPath: "/c.conf", disk: "parity", device: "/dev/sdb", lastActivity: "", assumedAsleepAt: at(5).toISOString() },
  ];
  expect(withWatchedSmart(disks, status(true, watched), "/c.conf").map((disk) => [disk.name, disk.standby ?? false, disk.temperature]))
    .toEqual([["d1", false, 47], ["parity", true, 50], ["d2", true, undefined]]);
  // Power display off: the engine's states stand
  expect(withWatchedSmart(disks, status(false, watched), "/c.conf")).toBe(disks);
});

test("updateWatchedDisks - io marks reads or writes since the check before, ioChanged when that flips", () => {
  const first = run(new Map(), "10/20", "30/40", 0);
  // A first sight says nothing about activity right now
  expect([...first.disks.values()].map((disk) => disk.io)).toEqual([false, false]);

  const busy = run(first.disks, "11/20", "30/40", 1);
  expect([...busy.disks.values()].map((disk) => [disk.disk, disk.io])).toEqual([["d1", true], ["parity", false]]);
  expect(ioChanged(first.disks, busy.disks)).toEqual(true);

  // Still reading: no change to push
  const stillBusy = run(busy.disks, "12/20", "30/40", 2);
  expect(ioChanged(busy.disks, stillBusy.disks)).toEqual(false);

  const quiet = run(stillBusy.disks, "12/20", "30/40", 3);
  expect(quiet.disks.get("/c.conf|d1")?.io).toEqual(false);
  expect(ioChanged(stillBusy.disks, quiet.disks)).toEqual(true);
});
