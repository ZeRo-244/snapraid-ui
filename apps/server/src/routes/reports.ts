import { Hono } from "hono";
import type { SnapRaidRunner } from "../snapraid/snapraid-runner.ts";
import { resolveFromBase } from "../config/config.ts";
import { EngineBusyError, getEngine } from "../engine/engine.ts";
import { createProtectedFiles, NotListedError } from "../snapraid/protected-files.ts";
import { parseSnapRaidConfig } from "../config/config-parser.ts";
import { deletedFiles, markDeleted, MAX_DUPLICATE_DELETIONS } from "../snapraid/duplicates.ts";
import { CleanupRunningError, cleanups } from "../snapraid/duplicate-cleanup.ts";
import { auditFiles } from "../snapraid/audit-files.ts";
import { listPositions } from "../snapraid/parity-positions.ts";
import { filesChangedSinceSync } from "../snapraid/position-overlap.ts";
import { lastSyncOf } from "./snapraid.ts";
import type { DuplicateDeletion, DupReport } from "@shared/types.ts";
import { msg } from "@shared/i18n.ts";
import { ReadAbortedError, reads } from "../reads/reads.ts";
import { getApprovals, MAX_APPROVALS, newApprovalCount, setApprovals } from "../snapraid/sync-approvals.ts";
import type { Context } from "hono";
import { parseRange, previewType, readHead, resolveDiskFile } from "../snapraid/file-preview.ts";

// A read stopped by hand answers like this, the page then shows the result it had
const readFailed = (c: Context, error: unknown) => {
  if (error instanceof ReadAbortedError) return c.json({ error: msg("server_error_read_aborted"), aborted: true }, 409);
  if (error instanceof EngineBusyError) return c.json({ error: msg("server_error_snapraid_in_use"), busy: true }, 409);
  return c.json({ error: String(error) }, 500);
};

const reports = new Hono();

// Runner will be injected
let runner: SnapRaidRunner;

export const setReportsRunner = (snapraidRunner: SnapRaidRunner): void => {
  runner = snapraidRunner;
};

// GET /api/snapraid/devices - Get device information
reports.get("/devices", async (c) => {
  const relativePath = c.req.query("path");
  
  if (!relativePath) {
    return c.json({ error: "Missing path parameter" }, 400);
  }

  const configPath = resolveFromBase(relativePath);

  try {
    const result = await runner.runDevices(configPath);
    return c.json(result);
  } catch (error) {
    return c.json({ error: String(error) }, 500);
  }
});

// GET /api/snapraid/list - Get file list
reports.get("/list", async (c) => {
  const relativePath = c.req.query("path");
  
  if (!relativePath) {
    return c.json({ error: "Missing path parameter" }, 400);
  }

  const configPath = resolveFromBase(relativePath);

  try {
    const result = await runner.runList(configPath);
    return c.json(result);
  } catch (error) {
    return c.json({ error: String(error) }, 500);
  }
});

const protectedFiles = createProtectedFiles();

// GET /api/snapraid/protected-files - One folder of the files the last sync protected (`folder`), or
// those whose path contains `search`
reports.get("/protected-files", async (c) => {
  const relativePath = c.req.query("path");
  if (!relativePath) return c.json({ error: "Missing path parameter" }, 400);

  const configPath = resolveFromBase(relativePath);
  const search = c.req.query("search");
  try {
    return c.json(
      search === undefined
        ? await protectedFiles.folder(configPath, c.req.query("folder") ?? "")
        : await protectedFiles.search(configPath, search),
    );
  } catch (error) {
    if (error instanceof NotListedError) return c.json({ error: error.message, notListed: true }, 404);
    return c.json({ error: String(error) }, 500);
  }
});

// GET /api/snapraid/protected-files/last - The kept list (time, counts), without reading one; and one running now
reports.get("/protected-files/last", async (c) => {
  const relativePath = c.req.query("path");
  if (!relativePath) return c.json({ error: "Missing path parameter" }, 400);
  try {
    return c.json(await protectedFiles.last(resolveFromBase(relativePath)));
  } catch (error) {
    return c.json({ error: String(error) }, 500);
  }
});

// GET /api/snapraid/protected-files/check - Read the list now (snapraid list), kept until the next
reports.get("/protected-files/check", async (c) => {
  const relativePath = c.req.query("path");
  if (!relativePath) return c.json({ error: "Missing path parameter" }, 400);
  // A second SnapRAID with the whole content file in memory next to a job's: not while one runs
  if (getEngine().currentJob()) return c.json({ error: msg("server_error_job_running"), busy: true }, 409);
  try {
    return c.json(await protectedFiles.check(resolveFromBase(relativePath)));
  } catch (error) {
    return readFailed(c, error);
  }
});

// Copies deleted since the last sync, marked gone when a duplicate search is shown: deletions approved
// for the next sync and what the last diff lists as removed. Worked out on each request, so a deletion
// approved after the search counts at once; touches no disk.
const withDeletedMarked = async (configPath: string, report: DupReport): Promise<DupReport> => {
  const [approvals, diff] = await Promise.all([getApprovals(configPath), reads.last("diff", configPath)]);
  return markDeleted(report, deletedFiles(approvals, diff?.result));
};

// GET /api/snapraid/dup - Duplicate files, from the hashes in the content file; copies deleted
// since the last sync are marked gone
reports.get("/dup", async (c) => {
  const relativePath = c.req.query("path");
  
  if (!relativePath) {
    return c.json({ error: "Missing path parameter" }, 400);
  }

  const configPath = resolveFromBase(relativePath);
  // A second SnapRAID with the whole content file in memory next to a job's: not while one runs
  if (getEngine().currentJob()) return c.json({ error: msg("server_error_job_running"), busy: true }, 409);

  try {
    const result = await reads.track("dup", configPath, (signal) => runner.runDup(configPath, signal));
    return c.json(await withDeletedMarked(configPath, result));
  } catch (error) {
    return readFailed(c, error);
  }
});

// GET /api/snapraid/dup/last - The last duplicate search, without running one; and one running now
reports.get("/dup/last", async (c) => {
  const relativePath = c.req.query("path");
  if (!relativePath) return c.json({ error: "Missing path parameter" }, 400);

  const configPath = resolveFromBase(relativePath);
  try {
    const last = await reads.last("dup", configPath);
    const result = last?.result ? await withDeletedMarked(configPath, last.result) : null;
    return c.json({ result, durationMs: last?.durationMs ?? null, running: reads.runningFor("dup", configPath) });
  } catch (error) {
    return c.json({ error: String(error) }, 500);
  }
});

// GET /api/snapraid/diff - Get diff report
reports.get("/diff", async (c) => {
  const relativePath = c.req.query("path");
  
  if (!relativePath) {
    return c.json({ error: "Missing path parameter" }, 400);
  }

  const configPath = resolveFromBase(relativePath);

  try {
    // The sizes come with every kept diff (withTrackedReads)
    return c.json(await getEngine().readDiff(configPath));
  } catch (error) {
    return readFailed(c, error);
  }
});

// GET /api/snapraid/diff/last - The last diff, whoever ran it, without running one; and one running now
reports.get("/diff/last", async (c) => {
  const relativePath = c.req.query("path");
  if (!relativePath) return c.json({ error: "Missing path parameter" }, 400);

  const configPath = resolveFromBase(relativePath);
  try {
    const last = await reads.last("diff", configPath);
    return c.json({
      result: last?.result ?? null,
      durationMs: last?.durationMs ?? null,
      running: reads.runningFor("diff", configPath),
    });
  } catch (error) {
    return c.json({ error: String(error) }, 500);
  }
});

// GET /api/snapraid/sync-approvals - Files approved for the next sync of an array
reports.get("/sync-approvals", async (c) => {
  const relativePath = c.req.query("path");
  if (!relativePath) return c.json({ error: "Missing path parameter" }, 400);
  return c.json(await getApprovals(resolveFromBase(relativePath)));
});

// POST /api/snapraid/sync-approvals - Approve deleted or changed files for the next sync, or withdraw
// that: { path, kind: "deleted" | "changed", files: [{ disk, path }], approve }
reports.post("/sync-approvals", async (c) => {
  const body = await c.req.json<{ path?: string; kind?: string; files?: unknown; approve?: boolean }>();
  const valid = Array.isArray(body.files) &&
    body.files.length > 0 &&
    body.files.every((file) => typeof file?.disk === "string" && typeof file?.path === "string");
  if (!body.path || (body.kind !== "deleted" && body.kind !== "changed") || !valid) {
    return c.json({ error: "Missing path, kind or files" }, 400);
  }
  try {
    const files = (body.files as Array<{ disk: string; path: string }>).map(({ disk, path }) => ({ disk, path }));
    return c.json(await setApprovals(resolveFromBase(body.path), body.kind, files, body.approve !== false));
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
});

// GET /api/snapraid/reads - Diffs, duplicate searches and file lists running now
reports.get("/reads", (c) => c.json(reads.running()));

// POST /api/snapraid/reads/:id/abort - Stop one of them; whoever waits for it gets "stopped"
reports.post("/reads/:id/abort", (c) =>
  reads.abort(c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: msg("server_error_read_not_running") }, 404)
);

// POST /api/snapraid/duplicates/delete - Start deleting duplicates in the background: a fresh duplicate
// search, SnapRAID's audit of every copy involved, then each copy that passed (and its copy that stays)
// is deleted: { configPath, files: DuplicateDeletion[] }
reports.post("/duplicates/delete", async (c) => {
  const { configPath: relativePath, files } = await c.req.json<{ configPath?: string; files?: DuplicateDeletion[] }>();
  if (!relativePath || !Array.isArray(files) || files.length === 0) {
    return c.json({ error: "Missing configPath or files" }, 400);
  }
  if (
    files.some((file) =>
      typeof file?.disk !== "string" || typeof file.path !== "string" || typeof file.keepDisk !== "string" ||
      typeof file.keepPath !== "string" || typeof file.size !== "number"
    )
  ) {
    return c.json({ error: "Each file needs disk, path, keepDisk, keepPath and size" }, 400);
  }
  if (files.length > MAX_DUPLICATE_DELETIONS) {
    return c.json({ error: msg("server_error_too_many_duplicates", { max: MAX_DUPLICATE_DELETIONS }) }, 400);
  }
  // The diff needs SnapRAID's lock, and a job may be reading the files
  if (getEngine().currentJob()) {
    return c.json({ error: msg("server_error_job_running") }, 409);
  }

  const configPath = resolveFromBase(relativePath);
  // Every deleted copy becomes an approval until the next sync: refuse up front when they wouldn't fit,
  // rather than deleting and then failing to approve (the guard would stop the next sync)
  const current = await getApprovals(configPath);
  const adding = newApprovalCount(
    current,
    "deleted",
    files.map((file) => ({ disk: file.disk, path: file.path.replace(/^\/+/, "") })),
  );
  if (current.length + adding > MAX_APPROVALS) {
    return c.json({
      error: msg("server_error_too_many_approvals", { count: current.length, adding, max: MAX_APPROVALS }),
    }, 409);
  }
  try {
    // Runs in the background, the page follows it with /duplicates/delete/status
    const status = cleanups.start(configPath, files, {
      dataDisks: async () => (await parseSnapRaidConfig(configPath)).data,
      // A fresh search: a sync since the page's search can have replaced a file; kept like any search
      readDup: () => reads.track("dup", configPath, (signal) => runner.runDup(configPath, signal)),
      abortDup: () => {
        const running = reads.runningFor("dup", configPath);
        if (running) reads.abort(running.id);
      },
      audit: (files, signal, onProgress) => auditFiles(configPath, files, signal, onProgress),
      approve: (deleted) => setApprovals(configPath, "deleted", deleted, true).then(() => undefined),
      affected: async () => {
        const [diff, lastSync, approvals] = await Promise.all([
          reads.last("diff", configPath),
          lastSyncOf(configPath),
          getApprovals(configPath),
        ]);
        return filesChangedSinceSync(diff?.result, lastSync, approvals);
      },
      positions: (files, signal) => listPositions(configPath, files, signal),
    });
    return c.json(status, 202);
  } catch (error) {
    if (error instanceof CleanupRunningError) return c.json({ error: msg("server_error_cleanup_running") }, 409);
    return c.json({ error: String(error) }, 500);
  }
});

// GET /api/snapraid/duplicates/delete/status - The running duplicate cleanup, or the last one (null: none yet)
reports.get("/duplicates/delete/status", (c) => c.json(cleanups.status()));

// POST /api/snapraid/duplicates/delete/cancel - Stop the running duplicate cleanup; deleted copies stay deleted
reports.post("/duplicates/delete/cancel", (c) =>
  cleanups.cancel() ? c.json({ ok: true }) : c.json({ error: "No duplicate cleanup is running" }, 404)
);

// The file a preview asks for: ?path=<config>&disk=<data disk>&file=<path on the disk>
const previewTarget = async (c: Context) => {
  const relativePath = c.req.query("path");
  const disk = c.req.query("disk");
  const file = c.req.query("file");
  if (!relativePath || !disk || !file) return { error: "Missing path, disk or file", status: 400 as const };
  const { data } = await parseSnapRaidConfig(resolveFromBase(relativePath));
  const root = data[disk];
  if (!root) return { error: `Unknown disk ${disk}`, status: 404 as const };
  const full = await resolveDiskFile(root, file);
  if (!full) return { error: "No such file on the disk", status: 404 as const };
  const head = await readHead(full);
  return { full, file, type: previewType(file, head), size: Bun.file(full).size };
};

// GET /api/snapraid/file/info - What a file of the array is, for its preview: { kind, mime, size }
reports.get("/file/info", async (c) => {
  try {
    const target = await previewTarget(c);
    if ("error" in target) return c.json({ error: target.error }, target.status);
    return c.json({ ...target.type, size: target.size });
  } catch (error) {
    return c.json({ error: String(error) }, 500);
  }
});

// GET /api/snapraid/file - A file of the array for its preview, read-only, in ranges (Range header);
// only images, videos, audio and text, sandboxed so an SVG or HTML file can't run anything here
reports.get("/file", async (c) => {
  try {
    const target = await previewTarget(c);
    if ("error" in target) return c.json({ error: target.error }, target.status);
    if (target.type.kind === "none") return c.json({ error: "No preview for this type of file" }, 415);
    const name = target.file.replace(/^.*\//, "");
    const headers: Record<string, string> = {
      "Content-Type": target.type.mime,
      "Accept-Ranges": "bytes",
      "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(name)}`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
      "Cache-Control": "private, max-age=300",
    };
    const range = parseRange(c.req.header("range"), target.size);
    if (range === "invalid") {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${target.size}` } });
    }
    const file = Bun.file(target.full);
    if (!range) return new Response(file, { headers: { ...headers, "Content-Length": String(target.size) } });
    return new Response(file.slice(range.start, range.end + 1), {
      status: 206,
      headers: {
        ...headers,
        "Content-Range": `bytes ${range.start}-${range.end}/${target.size}`,
        "Content-Length": String(range.end - range.start + 1),
      },
    });
  } catch (error) {
    return c.json({ error: String(error) }, 500);
  }
});

export { reports as reportsRoutes };
