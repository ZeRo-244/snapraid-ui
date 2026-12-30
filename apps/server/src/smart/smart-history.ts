import { existsSync } from "../system/fs.ts";
import type { SmartDiskInfo, SmartHistoryPoint } from "@shared/types.ts";
import { resolveFromBase } from "../config/config.ts";
import { writeTextFileAtomic } from "../system/atomic-write.ts";
import { readFile } from "node:fs/promises";

const STATE_FILE = "smart-history.json";
// One point per disk and day is enough for slow trends, a year shows the long ones
const MAX_POINTS = 365;

interface DiskHistory {
  configPath: string;
  name: string;
  points: SmartHistoryPoint[];
  // When a read last added to it; points only carry the day
  updatedAt?: string;
}

export type SmartHistoryState = Record<string, DiskHistory>;

const diskKey = (configPath: string, disk: SmartDiskInfo) => disk.serial ?? `${configPath}|${disk.name}`;

const rawOf = (disk: SmartDiskInfo, id: number): number | undefined => {
  const raw = disk.attributes?.find((attribute) => attribute.id === id)?.raw;
  const count = parseInt(raw ?? "", 10);
  return Number.isNaN(count) ? undefined : count;
};

const pointOf = (disk: SmartDiskInfo, date: string): SmartHistoryPoint => ({
  date,
  temperature: disk.temperature,
  reallocated: rawOf(disk, 5),
  pending: rawOf(disk, 197),
  crc: rawOf(disk, 199),
  wear: disk.wearLevel,
  mediaErrors: disk.errorMedium,
});

/**
 * Adds today's values of each disk, a later read on the same day replaces them.
 * Sleeping disks report nothing and are skipped.
 */
export const addSmartPoints = (
  configPath: string,
  disks: SmartDiskInfo[],
  previous: SmartHistoryState,
  now = new Date(),
): SmartHistoryState => {
  const state = { ...previous };
  const date = now.toISOString().slice(0, 10);
  disks.forEach((disk) => {
    if (disk.standby || disk.status === "UNKNOWN") return;
    const key = diskKey(configPath, disk);
    const points = (state[key]?.points ?? []).filter((point) => point.date !== date);
    points.push(pointOf(disk, date));
    state[key] = { configPath, name: disk.name, points: points.slice(-MAX_POINTS), updatedAt: now.toISOString() };
  });
  return state;
};

const loadState = async (): Promise<SmartHistoryState> => {
  const path = resolveFromBase(STATE_FILE);
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return {};
  }
};

// The read time alone is written again only after this long: it decides between entries of one name
const UPDATED_AT_WRITE_MS = 60 * 60_000;

/**
 * Whether `next` has to be written: a point or entry changed, or a read time is an hour newer.
 * SMART is read every 30 s while a disk is in use, and mostly nothing changes.
 */
export const smartHistoryChanged = (previous: SmartHistoryState, next: SmartHistoryState): boolean =>
  Object.entries(next).some(([key, entry]) => {
    const before = previous[key];
    if (!before || before.name !== entry.name || before.configPath !== entry.configPath) return true;
    if (JSON.stringify(before.points) !== JSON.stringify(entry.points)) return true;
    if (entry.updatedAt === before.updatedAt) return false;
    if (!before.updatedAt || !entry.updatedAt) return true;
    return Date.parse(entry.updatedAt) - Date.parse(before.updatedAt) >= UPDATED_AT_WRITE_MS;
  });

/**
 * Remember the values of a SMART read, never fails the read itself
 */
export const recordSmartHistory = async (configPath: string, disks: SmartDiskInfo[]): Promise<void> => {
  try {
    const previous = await loadState();
    const state = addSmartPoints(configPath, disks, previous);
    if (!smartHistoryChanged(previous, state)) return;
    await writeTextFileAtomic(resolveFromBase(STATE_FILE), JSON.stringify(state));
  } catch (error) {
    console.error("Failed to record the SMART history:", error);
  }
};

// Most recently read first: when it was read, else the day of its last point
const isNewer = (a: DiskHistory, b: DiskHistory): boolean => {
  const [timeA, timeB] = [a.updatedAt ?? "", b.updatedAt ?? ""];
  if (timeA !== timeB) return timeA > timeB;
  return (a.points.at(-1)?.date ?? "") > (b.points.at(-1)?.date ?? "");
};

/**
 * History of the disks of one config, by disk name. Entries are kept per serial, so one name can have
 * several (a replaced disk, or a USB bridge that reported its own serial once); the one read last wins.
 */
export const historyByName = (state: SmartHistoryState, configPath: string): Record<string, SmartHistoryPoint[]> => {
  const byName = new Map<string, DiskHistory>();
  for (const disk of Object.values(state)) {
    if (disk.configPath !== configPath) continue;
    const known = byName.get(disk.name);
    if (!known || isNewer(disk, known)) byName.set(disk.name, disk);
  }
  return Object.fromEntries([...byName].map(([name, disk]) => [name, disk.points]));
};

/**
 * History of the disks of one config, by disk name
 */
export const getSmartHistory = async (configPath: string): Promise<Record<string, SmartHistoryPoint[]>> =>
  historyByName(await loadState(), configPath);
