// Verifying files with SnapRAID before a duplicate cleanup deletes them: `check -a` (audit, no parity)
// reads each listed file once and compares every block with the hash stored at the last sync. The files
// are passed exactly as disk and path on stdin (--filter-from -, a local SnapRAID patch), no patterns.
// A file without an error line is exactly as synced: identical to the other copies dup grouped it
// with, and recoverable from parity until the next sync.
import type { JobProgress } from "@shared/types.ts";
import { snapraidCommand } from "../config/config.ts";
import { EngineBusyError } from "../engine/engine.ts";
import { parseRunPos } from "../parsers/progress-parser.ts";
import { isLockedOutput, isTagLine, parseLogTags, STRUCTURED_LOG_ARGS, unescapeTagValue } from "../parsers/structured-log.ts";

export type AuditFailure = "changed_since_sync" | "content_differs" | "failed";

export interface AuditResult {
  failed: Map<string, AuditFailure>; // auditKey -> why
  completed: boolean; // SnapRAID finished its run (with or without errors)
}

export const auditKey = (disk: string, path: string) => `${disk}\u0000${path.replace(/^\/+/, "")}`;

/** The --filter-from list: one DISK<TAB>PATH line per file, nothing that would break a line */
export const filterList = (files: Array<{ disk: string; path: string }>): string =>
  files
    .filter((file) => !/[\t\n\r]/.test(file.disk + file.path))
    .map((file) => `${file.disk}\t${file.path.replace(/^\/+/, "")}\n`)
    .join("");

/**
 * What a line of the structured log says about a file: error:<block>:<disk>:<file>: ... (a soft
 * error, e.g. its size or time changed since the sync), error_data:... (content differs from the
 * stored hashes), error_io:... (read error), status:unrecoverable:<disk>:<file>
 */
export const auditLine = (line: string): { key: string; failure: AuditFailure } | null => {
  const [tag] = parseLogTags(line);
  if (!tag) return null;
  const at = (index: number) => (tag.values[index] === undefined ? undefined : unescapeTagValue(tag.values[index]));
  if (tag.name === "error" || tag.name === "error_data" || tag.name === "error_io") {
    const disk = at(1);
    const file = at(2);
    if (!disk || file === undefined) return null;
    const failure: AuditFailure =
      tag.name === "error" ? "changed_since_sync" : tag.name === "error_data" ? "content_differs" : "failed";
    return { key: auditKey(disk, file), failure };
  }
  if (tag.name === "status" && tag.values[0] === "unrecoverable") {
    const disk = at(1);
    const file = at(2);
    if (!disk || file === undefined) return null;
    return { key: auditKey(disk, file), failure: "content_differs" };
  }
  return null;
};

/**
 * Run `snapraid check -a --filter-from -` over the files; `signal` stops it (the result is then not
 * completed). Throws EngineBusyError while SnapRAID is locked by another run.
 */
export const auditFiles = async (
  configPath: string,
  files: Array<{ disk: string; path: string }>,
  signal?: AbortSignal,
  onProgress?: (progress: JobProgress) => void,
): Promise<AuditResult> => {
  signal?.throwIfAborted();
  const child = Bun.spawn(
    snapraidCommand(["check", "-a", "--filter-from", "-", "-c", configPath, "--gui", ...STRUCTURED_LOG_ARGS]),
    { stdin: "pipe", stdout: "ignore", stderr: "pipe" },
  );
  const kill = () => child.kill();
  signal?.addEventListener("abort", kill, { once: true });
  try {
    child.stdin.write(filterList(files));
    await child.stdin.end();

    const failed = new Map<string, AuditFailure>();
    const messages: string[] = [];
    let completed = false;
    const take = (line: string) => {
      if (!isTagLine(line)) return;
      if (line.startsWith("run:pos:")) {
        const progress = parseRunPos(line);
        if (progress) onProgress?.(progress);
        return;
      }
      if (line.startsWith("summary:exit:")) completed = true;
      if (line.startsWith("msg:")) messages.push(line);
      const result = auditLine(line);
      // The first reason of a file wins; a data error later doesn't hide that it changed
      if (result && !failed.has(result.key)) failed.set(result.key, result.failure);
    };
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of child.stderr) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) take(line);
    }
    take(rest);
    await child.exited;
    if (signal?.aborted) return { failed, completed: false };
    if (isLockedOutput(messages.join("\n"))) throw new EngineBusyError("locked");
    return { failed, completed };
  } finally {
    signal?.removeEventListener("abort", kill);
  }
};
