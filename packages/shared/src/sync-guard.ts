// Allow lists of the sync guard: files a program deletes or rewrites itself (e.g. backups it rotates)
// that don't count toward a schedule's limits; they are synced as usual. A pattern is `<disk>/<path>`
// as diff reports it: `*` and `?` stay within a folder, `**` spans folders, `*/…` matches any disk.

// The regex of a pattern; anything but * and ? is literal
export const guardPatternRegex = (pattern: string): RegExp => {
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "*" && pattern[i + 1] === "*") {
      source += ".*";
      i++;
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
};

/** A disk and a path below it, no absolute path */
export const isValidGuardPattern = (pattern: string): boolean => {
  const trimmed = pattern.trim();
  const slash = trimmed.indexOf("/");
  return slash > 0 && slash < trimmed.length - 1;
};

/** One pattern per line; empty lines are left out */
export const parseGuardPatterns = (text: string): string[] =>
  text.split("\n").map((line) => line.trim()).filter((line) => line !== "");

/** Whether a file of the diff is on the list */
export const matchesGuardPatterns = (patterns: readonly string[], disk: string | undefined, name: string): boolean => {
  if (patterns.length === 0) return false;
  const path = `${disk ?? ""}/${name.replace(/^\/+/, "")}`;
  return patterns.some((pattern) => guardPatternRegex(pattern.trim()).test(path));
};
