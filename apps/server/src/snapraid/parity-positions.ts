// The parity positions of files: `snapraid list --filter-from -` (a local SnapRAID patch) lists only
// the files given on stdin and logs file_pos:<disk>:<path>:<start>:<count> for each run of consecutive
// positions of their blocks. list reads only the first content file, no data or parity disk.
import { snapraidCommand } from "../config/config.ts";
import { EngineBusyError } from "../engine/engine.ts";
import { isLockedOutput, isTagLine, parseLogTags, STRUCTURED_LOG_ARGS, unescapeTagValue } from "../parsers/structured-log.ts";
import { filterList } from "./audit-files.ts";
import { type PositionRun, positionKey } from "./position-overlap.ts";

/** A file_pos line: which file, and one run of its positions */
export const positionLine = (line: string): { key: string; run: PositionRun } | null => {
  const [tag] = parseLogTags(line);
  if (!tag || tag.name !== "file_pos" || tag.values.length < 4) return null;
  const disk = unescapeTagValue(tag.values[0]);
  const path = unescapeTagValue(tag.values[1]);
  const start = Number(tag.values[2]);
  const count = Number(tag.values[3]);
  if (!disk || !Number.isSafeInteger(start) || !Number.isSafeInteger(count) || count <= 0) return null;
  return { key: positionKey(disk, path), run: [start, count] };
};

/**
 * Position runs of each listed file (key: positionKey). A file missing from the result has no
 * block in parity. Throws when SnapRAID didn't finish the list (e.g. a build without the patch
 * refuses --filter-from for list), EngineBusyError while it is locked.
 */
export const listPositions = async (
  configPath: string,
  files: Array<{ disk: string; path: string }>,
  signal?: AbortSignal,
): Promise<Map<string, PositionRun[]>> => {
  signal?.throwIfAborted();
  const child = Bun.spawn(
    snapraidCommand(["list", "--filter-from", "-", "-c", configPath, ...STRUCTURED_LOG_ARGS]),
    { stdin: "pipe", stdout: "ignore", stderr: "pipe" },
  );
  const kill = () => child.kill();
  signal?.addEventListener("abort", kill, { once: true });
  try {
    child.stdin.write(filterList(files));
    await child.stdin.end();

    const positions = new Map<string, PositionRun[]>();
    const messages: string[] = [];
    let completed = false;
    const take = (line: string) => {
      if (!line) return;
      if (!isTagLine(line)) {
        messages.push(line);
        return;
      }
      if (line.startsWith("summary:exit:")) completed = true;
      if (line.startsWith("msg:")) messages.push(line);
      const found = positionLine(line);
      if (found) {
        const runs = positions.get(found.key) ?? [];
        runs.push(found.run);
        positions.set(found.key, runs);
      }
    };
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of child.stderr) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) take(line);
    }
    take(rest);
    const code = await child.exited;
    signal?.throwIfAborted();
    const output = messages.join("\n");
    if (isLockedOutput(output)) throw new EngineBusyError("locked");
    if (!completed || code !== 0) {
      throw new Error(`SnapRAID couldn't list the parity positions (exit ${code}): ${output.slice(-300).trim()}`);
    }
    return positions;
  } finally {
    signal?.removeEventListener("abort", kill);
  }
};
