// Previewing a file of the array in the browser: images, videos, audio and text, straight from the data
// disk, read-only. The type comes from the file name, else from its first bytes (a browser's leftover
// download like ".org.chromium.Chromium.3owXEr" is still a JPEG). Videos and audio are sent in ranges,
// so the browser can jump around without loading the whole file; nothing is converted.
import { open, realpath, stat } from "node:fs/promises";
import { sep } from "node:path";
import { insideDisk } from "./duplicates.ts";

export type PreviewKind = "image" | "video" | "audio" | "text" | "none";

export interface PreviewType {
  kind: PreviewKind;
  mime: string;
}

const BY_EXTENSION: Record<string, PreviewType> = {
  jpg: { kind: "image", mime: "image/jpeg" },
  jpeg: { kind: "image", mime: "image/jpeg" },
  png: { kind: "image", mime: "image/png" },
  gif: { kind: "image", mime: "image/gif" },
  webp: { kind: "image", mime: "image/webp" },
  avif: { kind: "image", mime: "image/avif" },
  bmp: { kind: "image", mime: "image/bmp" },
  heic: { kind: "image", mime: "image/heic" },
  svg: { kind: "image", mime: "image/svg+xml" },
  mp4: { kind: "video", mime: "video/mp4" },
  m4v: { kind: "video", mime: "video/mp4" },
  mov: { kind: "video", mime: "video/quicktime" },
  webm: { kind: "video", mime: "video/webm" },
  mkv: { kind: "video", mime: "video/x-matroska" },
  ogv: { kind: "video", mime: "video/ogg" },
  mp3: { kind: "audio", mime: "audio/mpeg" },
  m4a: { kind: "audio", mime: "audio/mp4" },
  aac: { kind: "audio", mime: "audio/aac" },
  wav: { kind: "audio", mime: "audio/wav" },
  flac: { kind: "audio", mime: "audio/flac" },
  ogg: { kind: "audio", mime: "audio/ogg" },
  opus: { kind: "audio", mime: "audio/ogg" },
};

const TEXT_EXTENSIONS = new Set([
  "txt", "log", "md", "json", "xml", "csv", "tsv", "conf", "cfg", "ini", "yml", "yaml", "toml", "nfo",
  "srt", "vtt", "sub", "sh", "bash", "py", "js", "ts", "c", "h", "cpp", "java", "go", "rs", "sql", "html",
  "htm", "css", "bat", "ps1", "properties", "env", "gitignore",
]);

const NONE: PreviewType = { kind: "none", mime: "application/octet-stream" };

// The first bytes of common formats, for files without a usable name
const sniff = (head: Uint8Array): PreviewType | null => {
  const starts = (...bytes: number[]) => bytes.every((byte, index) => head[index] === byte);
  const ascii = (offset: number, text: string) =>
    [...text].every((char, index) => head[offset + index] === char.charCodeAt(0));
  if (starts(0xff, 0xd8, 0xff)) return BY_EXTENSION.jpg;
  if (starts(0x89, 0x50, 0x4e, 0x47)) return BY_EXTENSION.png;
  if (ascii(0, "GIF8")) return BY_EXTENSION.gif;
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return BY_EXTENSION.webp;
  if (ascii(0, "RIFF") && ascii(8, "WAVE")) return BY_EXTENSION.wav;
  if (ascii(4, "ftyp")) {
    if (ascii(8, "heic") || ascii(8, "heix") || ascii(8, "mif1")) return BY_EXTENSION.heic;
    if (ascii(8, "avif")) return BY_EXTENSION.avif;
    if (ascii(8, "M4A ")) return BY_EXTENSION.m4a;
    if (ascii(8, "qt  ")) return BY_EXTENSION.mov;
    return BY_EXTENSION.mp4;
  }
  if (starts(0x1a, 0x45, 0xdf, 0xa3)) return BY_EXTENSION.mkv; // Matroska, also WebM
  if (ascii(0, "ID3") || starts(0xff, 0xfb)) return BY_EXTENSION.mp3;
  if (ascii(0, "fLaC")) return BY_EXTENSION.flac;
  if (ascii(0, "OggS")) return BY_EXTENSION.ogg;
  return null;
};

// Looks like text: no NUL byte and valid UTF-8 in the first bytes
const looksLikeText = (head: Uint8Array): boolean => {
  if (head.length === 0 || head.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(head.subarray(0, Math.max(0, head.length - 4)));
    return true;
  } catch {
    return false;
  }
};

/**
 * The preview type of a file from its name, else from its first bytes
 */
export const previewType = (name: string, head: Uint8Array): PreviewType => {
  const base = name.replace(/^.*\//, "");
  const dot = base.lastIndexOf(".");
  const extension = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
  if (BY_EXTENSION[extension]) return BY_EXTENSION[extension];
  if (TEXT_EXTENSIONS.has(extension)) return { kind: "text", mime: "text/plain; charset=utf-8" };
  return sniff(head) ?? (looksLikeText(head) ? { kind: "text", mime: "text/plain; charset=utf-8" } : NONE);
};

/**
 * A regular file on a data disk, with symbolic links resolved: null when it isn't one or would lead
 * outside the disk
 */
export const resolveDiskFile = async (diskRoot: string, path: string): Promise<string | null> => {
  const full = insideDisk(diskRoot, path);
  if (!full) return null;
  try {
    const [real, realRoot] = await Promise.all([realpath(full), realpath(diskRoot)]);
    if (!real.startsWith(realRoot.replace(/[\\/]+$/, "") + sep)) return null;
    return (await stat(real)).isFile() ? real : null;
  } catch {
    return null;
  }
};

export const readHead = async (path: string, length = 64 * 1024): Promise<Uint8Array> => {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return new Uint8Array(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
};

/**
 * The byte range of a Range header ("bytes=a-b", "bytes=a-", "bytes=-n"); null for the whole file,
 * "invalid" when it can't be served
 */
export const parseRange = (header: string | undefined, size: number): { start: number; end: number } | null | "invalid" => {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return "invalid";
  let start: number;
  let end: number;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (suffix === 0) return "invalid";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (start >= size || start > end) return "invalid";
  return { start, end };
};
