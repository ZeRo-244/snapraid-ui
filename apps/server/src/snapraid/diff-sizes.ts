// Sizes of the new and changed files of a diff, for the totals per folder on the Changes page
import type { DiffReport } from "@shared/types.ts";
import { parseSnapRaidConfig } from "../config/config-parser.ts";
import { insideDisk } from "./duplicates.ts";
import { stat } from "node:fs/promises";

// New and changed files get their size, for the totals per folder; a big diff is not stat'ed whole
const MAX_SIZED_FILES = 50_000;

export const withSizes = async (configPath: string, diff: DiffReport): Promise<DiffReport> => {
  let data: Record<string, string>;
  try {
    data = (await parseSnapRaidConfig(configPath)).data;
  } catch {
    return diff;
  }
  let sized = 0;
  const files = [];
  for (const file of diff.files) {
    const root = file.disk ? data[file.disk] : undefined;
    const path = root && (file.status === "added" || file.status === "updated") && sized < MAX_SIZED_FILES
      ? insideDisk(root, file.name)
      : null;
    if (!path) {
      files.push(file);
      continue;
    }
    sized++;
    try {
      files.push({ ...file, size: (await stat(path)).size });
    } catch {
      files.push(file);
    }
  }
  return { ...diff, files };
};
