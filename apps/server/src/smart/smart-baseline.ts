import { existsSync } from "../system/fs.ts";
import type { SmartDiskInfo } from "@shared/types.ts";
import { CRC_ATTRIBUTE_ID, UNCORRECTABLE_ATTRIBUTE_ID } from "@shared/smart-health.ts";
import { resolveFromBase } from "../config/config.ts";
import { writeTextFileAtomic } from "../system/atomic-write.ts";
import { readFile } from "node:fs/promises";

const STATE_FILE = "smart-baseline.json";

// A count that grew stays a warning this long, so a single check does not hide it again
export const CRC_GROWTH_WARN_DAYS = 30;

interface CountEntry {
  count: number;
  since: string;            // When this count was first seen
  grownAt: string | null;   // When it last grew, null for the first count seen
}

// Keyed by the disk (its serial), and for counts besides the CRC one by "<disk>|<attribute id>"
export type BaselineState = Record<string, CountEntry>;

/**
 * Counts that stay in the disk forever and are only news while they grow: transfer errors (a cable
 * problem) and read errors the disk could not correct (an old incident, like a disk that ran too hot).
 * The CRC entries keep the disk's key alone, as before the read errors were followed too.
 */
const FOLLOWED: Array<{ id: number; suffix: string; field: "crcStableSince" | "uncorrectableStableSince" }> = [
  { id: CRC_ATTRIBUTE_ID, suffix: "", field: "crcStableSince" },
  { id: UNCORRECTABLE_ATTRIBUTE_ID, suffix: `|${UNCORRECTABLE_ATTRIBUTE_ID}`, field: "uncorrectableStableSince" },
];

const diskKey = (configPath: string, disk: SmartDiskInfo) => disk.serial ?? `${configPath}|${disk.name}`;

const countOf = (disk: SmartDiskInfo, id: number): number => {
  const raw = disk.attributes?.find((attribute) => attribute.id === id)?.raw;
  const count = parseInt(raw ?? "", 10);
  return Number.isNaN(count) ? 0 : count;
};

/**
 * Marks the counts of each disk that stayed the same since they were first seen, and returns the
 * counts to remember. A count that grew is a warning again for a while.
 */
export const applySmartBaseline = (
  configPath: string,
  disks: SmartDiskInfo[],
  previous: BaselineState,
  now = new Date(),
): { disks: SmartDiskInfo[]; state: BaselineState } => {
  const state = { ...previous };
  const result = disks.map((disk) => {
    // Without attributes (a sleeping disk on the CLI) its counts are unknown rather than zero. The ones
    // snapraid-daemon keeps for a disk it believes asleep are its last real counts, they still count:
    // they cannot grow while it sleeps, and its power state may be stale (it is only probed now and then)
    if (!disk.attributes || disk.attributes.length === 0) return disk;
    let marked = disk;
    for (const { id, suffix, field } of FOLLOWED) {
      const key = diskKey(configPath, disk) + suffix;
      const count = countOf(disk, id);
      if (count === 0) {
        delete state[key];
        continue;
      }

      const entry = state[key];
      if (!entry || entry.count !== count) {
        // The first count seen is the baseline; a smaller one means a reset counter or another disk
        const grown = !!entry && count > entry.count;
        state[key] = { count, since: now.toISOString(), grownAt: grown ? now.toISOString() : null };
        if (grown) continue;
      }

      const { since, grownAt } = state[key];
      const recentlyGrown = grownAt !== null &&
        now.getTime() - new Date(grownAt).getTime() < CRC_GROWTH_WARN_DAYS * 24 * 60 * 60 * 1000;
      if (!recentlyGrown) marked = { ...marked, [field]: since };
    }
    return marked;
  });
  return { disks: result, state };
};

const loadState = async (): Promise<BaselineState> => {
  const path = resolveFromBase(STATE_FILE);
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return {};
  }
};

/**
 * The disks with their error count history, remembered across SMART reads
 */
export const withSmartBaseline = async (configPath: string, disks: SmartDiskInfo[]): Promise<SmartDiskInfo[]> => {
  try {
    const previous = await loadState();
    const { disks: result, state } = applySmartBaseline(configPath, disks, previous);
    if (JSON.stringify(state) !== JSON.stringify(previous)) {
      await writeTextFileAtomic(resolveFromBase(STATE_FILE), JSON.stringify(state, null, 2));
    }
    return result;
  } catch (error) {
    // Without the history every count is a warning, as before
    console.error("Failed to apply the SMART baseline:", error);
    return disks;
  }
};
