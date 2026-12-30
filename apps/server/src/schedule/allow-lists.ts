// The sync guard's allow lists of an array (stored with its entry in config.json): `<disk>/<path>`
// patterns of files that don't count toward a guarded sync's limits, see shared/sync-guard.ts
import { msg } from "@shared/i18n.ts";
import { isValidGuardPattern } from "@shared/sync-guard.ts";
import { resolveFromBase } from "../config/config.ts";
import { loadAppConfig } from "../config/config-parser.ts";

export interface AllowLists {
  deletions: string[];
  updates: string[];
}

/** Trimmed, without empty lines; anything but `<disk>/<path>` patterns is refused */
export const checkAllowList = (value: unknown): string[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(msg("server_error_invalid_allow_list", { pattern: String(value) }));
  }
  const patterns = value.map((item: string) => item.trim()).filter((item) => item !== "");
  const invalid = patterns.find((pattern) => !isValidGuardPattern(pattern));
  if (invalid !== undefined) throw new Error(msg("server_error_invalid_allow_list", { pattern: invalid }));
  return patterns;
};

/** The lists of the array with this SnapRAID config; none for an unknown one */
export const allowListsOf = async (configPath: string): Promise<AllowLists> => {
  const target = resolveFromBase(configPath);
  const entry = (await loadAppConfig()).snapraidConfigs.find((config) => resolveFromBase(config.path) === target);
  return { deletions: entry?.allowedDeletions ?? [], updates: entry?.allowedUpdates ?? [] };
};
