// SMART readings of disks in use, taken outside snapraid-daemon by the host's smart-live service:
// it runs `snapraid smart -d <disk>` at most every 30 s while a disk does I/O, also during jobs, and
// writes the log to <dir>/<disk>.log (mounted read-only here, SNAPRAID_SMART_LIVE). Whichever is newer,
// such a file or the engine's reading, is shown.
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { SmartDiskInfo } from "@shared/types.ts";
import { parseSmartOutput } from "../parsers/smart-parser.ts";

export const SMART_LIVE_DIR = process.env.SNAPRAID_SMART_LIVE ?? "";

export interface LiveReading {
  disk: SmartDiskInfo;
  measuredAt: string; // ISO, when the file was written
}

const isReading = (file: string) => file.endsWith(".log") && !file.startsWith(".");

/**
 * When each reading was written, by file name: a cheap way to notice new ones
 */
export const liveSmartStamp = async (dir = SMART_LIVE_DIR): Promise<string> => {
  if (!dir) return "";
  try {
    const files = (await readdir(dir)).filter(isReading).sort();
    const times = await Promise.all(files.map(async (file) => `${file}@${(await stat(join(dir, file))).mtimeMs}`));
    return times.join(",");
  } catch {
    return "";
  }
};

/**
 * The readings by disk name; a file that can't be read or has no report of its disk is left out
 */
export const readLiveSmart = async (dir = SMART_LIVE_DIR): Promise<Map<string, LiveReading>> => {
  const readings = new Map<string, LiveReading>();
  if (!dir) return readings;
  let files: string[];
  try {
    files = (await readdir(dir)).filter(isReading);
  } catch {
    return readings;
  }
  await Promise.all(files.map(async (file) => {
    try {
      const path = join(dir, file);
      const [text, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
      const disk = parseSmartOutput(text).find((entry) => `${entry.name}.log` === file);
      if (disk) readings.set(disk.name, { disk, measuredAt: info.mtime.toISOString() });
    } catch {
      // Replaced while read, the next check gets it
    }
  }));
  return readings;
};

/**
 * The engine's disks with a newer live reading of the same disk in place of their values. Same disk:
 * same name and, when both know it, the same serial (another array's disk of that name, or a replaced
 * one, keeps its own). Device node, size and power state stay the engine's.
 */
export const withLiveSmart = (disks: SmartDiskInfo[], live: ReadonlyMap<string, LiveReading>): SmartDiskInfo[] =>
  disks.map((disk) => {
    const reading = live.get(disk.name);
    if (!reading) return disk;
    if (disk.serial && reading.disk.serial && disk.serial !== reading.disk.serial) return disk;
    if (disk.measuredAt && Date.parse(disk.measuredAt) >= Date.parse(reading.measuredAt)) return disk;
    const { standby: _standby, device: _device, size, ...values } = reading.disk;
    return { ...disk, ...values, size: disk.size ?? size, measuredAt: reading.measuredAt };
  });
