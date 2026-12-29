// The files the last sync protected, for "Is my file protected?" and browsing the folders. A big
// array lists hundreds of thousands of files: the list stays here, in memory while someone looks at
// it (kept until the next list), and the browser gets one folder or the first matches of a search.
import type {
  FolderEntry,
  LastRead,
  ProtectedDiskTotal,
  ProtectedFileList,
  ProtectedFolder,
  ProtectedListInfo,
  ProtectedSearch,
  SnapRaidFileInfo,
} from "@shared/types.ts";
import { snapraidCommand } from "../config/config.ts";
import { reads, type ReadTracker } from "../reads/reads.ts";
import { EngineBusyError } from "../engine/engine.ts";
import { formatMtime, LIST_ARGS } from "../parsers/list-parser.ts";
import { isLockedOutput, isTagLine, STRUCTURED_LOG_ARGS, toInt, unescapeTagValue } from "../parsers/structured-log.ts";

export interface ProtectedFile {
  disk: string;
  path: string; // Without a leading slash
  size: number;
  mtime: number; // Unix seconds
}

// Rows sent to the browser at most
const MAX_ROWS = 200;

/**
 * A `file:<disk>:<path>:<size>:<mtime>:…` line of `list --gui-verbose`, or null for any other
 */
export const parseFileLine = (line: string): ProtectedFile | null => {
  if (!line.startsWith("file:")) return null;
  const [, disk, path, size, mtime] = line.split(":");
  if (mtime === undefined) return null;
  return { disk, path: unescapeTagValue(path).replace(/^\/+/, ""), size: toInt(size), mtime: toInt(mtime) };
};

const toInfo = ({ disk, path, size, mtime }: ProtectedFile): SnapRaidFileInfo => ({
  disk,
  name: path,
  size,
  ...formatMtime(mtime),
});

const collator = new Intl.Collator(undefined, { numeric: true });

/**
 * One folder of the array, the same folder of every disk merged like a pool shows it. '' is the top.
 */
export const folderView = (files: ProtectedFile[], folder: string, limit = MAX_ROWS): ProtectedFolder => {
  const prefix = folder ? `${folder}/` : "";
  const folders = new Map<string, { files: number; bytes: number; disks: Set<string> }>();
  const direct: ProtectedFile[] = [];
  let totalSize = 0;
  for (const file of files) {
    totalSize += file.size;
    if (!file.path.startsWith(prefix)) continue;
    const slash = file.path.indexOf("/", prefix.length);
    if (slash === -1) {
      direct.push(file);
      continue;
    }
    const name = file.path.slice(prefix.length, slash);
    let entry = folders.get(name);
    if (!entry) folders.set(name, entry = { files: 0, bytes: 0, disks: new Set() });
    entry.files++;
    entry.bytes += file.size;
    entry.disks.add(file.disk);
  }
  return {
    totalFiles: files.length,
    totalSize,
    folders: [...folders]
      .map(([name, entry]): FolderEntry => ({ ...entry, name, path: prefix + name, disks: [...entry.disks].sort(collator.compare) }))
      .sort((a, b) => b.bytes - a.bytes || collator.compare(a.name, b.name)),
    files: direct.sort((a, b) => collator.compare(a.path, b.path)).slice(0, limit).map(toInfo),
    fileCount: direct.length,
  };
};

/**
 * Files whose path contains the search, case-insensitive: the first of them, how many match, and
 * on which disks they all are
 */
export const searchFiles = (files: ProtectedFile[], search: string, limit = MAX_ROWS): ProtectedSearch => {
  const needle = search.trim().toLowerCase().replace(/^\/+/, "");
  if (!needle) return { matches: [], total: 0, disks: [] };
  const matches: SnapRaidFileInfo[] = [];
  const totals = new Map<string, ProtectedDiskTotal>();
  let total = 0;
  for (const file of files) {
    if (!file.path.toLowerCase().includes(needle)) continue;
    total++;
    if (matches.length < limit) matches.push(toInfo(file));
    let disk = totals.get(file.disk);
    if (!disk) totals.set(file.disk, disk = { disk: file.disk, files: 0, bytes: 0 });
    disk.files++;
    disk.bytes += file.size;
  }
  return { matches, total, disks: [...totals.values()].sort((a, b) => collator.compare(a.disk, b.disk)) };
};

/**
 * Runs `list` and reads its output line by line, a million files don't fit into one string twice;
 * `signal` ends it, it then rejects with the signal's reason
 */
const readList = async (configPath: string, signal?: AbortSignal): Promise<ProtectedFile[]> => {
  signal?.throwIfAborted();
  const child = Bun.spawn(snapraidCommand(["list", "-c", configPath, ...LIST_ARGS, ...STRUCTURED_LOG_ARGS]), {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const kill = () => child.kill();
  signal?.addEventListener("abort", kill, { once: true });
  try {
    const decoder = new TextDecoder();
    const files: ProtectedFile[] = [];
    const messages: string[] = [];
    const take = (line: string) => {
      const file = parseFileLine(line);
      if (file) files.push(file);
      else if (isTagLine(line) && line.startsWith("msg:")) messages.push(line);
    };
    let rest = "";
    for await (const chunk of child.stderr) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) take(line);
    }
    take(rest);
    await child.exited;
    signal?.throwIfAborted();
    if (isLockedOutput(messages.join("\n"))) throw new EngineBusyError("locked");
    return files;
  } finally {
    signal?.removeEventListener("abort", kill);
  }
};

/** Asked for a folder or a search before any list was read */
export class NotListedError extends Error {
  constructor() {
    super("The files were not listed yet");
    this.name = "NotListedError";
  }
}

/**
 * `list` loads the whole content file (on the data disks here, it spins them up) and takes a minute
 * or more: it runs only on request, as a read that shows on the dashboard and can be stopped. Folders
 * and searches use the list it kept, until the next one; they touch no disk.
 */
export const createProtectedFiles = (
  tracker: ReadTracker = reads,
  read: (configPath: string, signal?: AbortSignal) => Promise<ProtectedFile[]> = readList,
) => {
  const files = async (configPath: string): Promise<ProtectedFile[]> => {
    const last = await tracker.last("list", configPath);
    if (!last) throw new NotListedError();
    return last.result.files;
  };
  const infoOf = (list: ProtectedFileList): ProtectedListInfo => ({
    timestamp: list.timestamp,
    totalFiles: list.files.length,
    totalSize: list.files.reduce((sum, file) => sum + file.size, 0),
  });

  return {
    /** Read the list now, or join the one running for the array */
    check: async (configPath: string): Promise<ProtectedListInfo> =>
      infoOf(await tracker.track("list", configPath, async (signal) => {
        const listed = await read(configPath, signal);
        return { timestamp: new Date().toISOString(), files: listed };
      })),
    /** The kept list without its files, null before the first; and one running now */
    last: async (configPath: string): Promise<LastRead<ProtectedListInfo>> => {
      const last = await tracker.last("list", configPath);
      return {
        result: last ? infoOf(last.result) : null,
        durationMs: last?.durationMs ?? null,
        running: tracker.runningFor("list", configPath),
      };
    },
    folder: async (configPath: string, folder: string) => folderView(await files(configPath), folder),
    search: async (configPath: string, search: string) => searchFiles(await files(configPath), search),
  };
};
