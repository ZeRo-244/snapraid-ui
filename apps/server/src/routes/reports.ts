import { Hono } from "hono";
import type { SnapRaidRunner } from "../snapraid/snapraid-runner.ts";
import { resolveFromBase } from "../config/config.ts";
import { EngineBusyError, getEngine } from "../engine/engine.ts";
import { createProtectedFiles, NotListedError } from "../snapraid/protected-files.ts";
import { parseSnapRaidConfig } from "../config/config-parser.ts";
import { changedPaths, deleteDuplicates, markGone, MAX_DUPLICATE_DELETIONS } from "../snapraid/duplicates.ts";
import type { DuplicateDeletion } from "@shared/types.ts";
import { msg } from "@shared/i18n.ts";
import { ReadAbortedError, reads } from "../reads/reads.ts";
import { getApprovals, setApprovals } from "../snapraid/sync-approvals.ts";
import type { Context } from "hono";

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
    // Which copies are gone belongs to the search: kept with it, its time counts, and showing the
    // kept result later touches no disk
    const result = await reads.track("dup", configPath, async (signal) => {
      const report = await runner.runDup(configPath, signal);
      return markGone(report, (await parseSnapRaidConfig(configPath)).data);
    });
    return c.json(result);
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
    return c.json({ result: last?.result ?? null, durationMs: last?.durationMs ?? null, running: reads.runningFor("dup", configPath) });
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

// POST /api/snapraid/duplicates/delete - Delete duplicates, each one only while it and the copy
// that stays are as at the last sync: { configPath, files: DuplicateDeletion[] }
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
  try {
    const { data } = await parseSnapRaidConfig(configPath);
    const changed = changedPaths(await getEngine().readDiff(configPath));
    return c.json(await deleteDuplicates(files, { dataDisks: data, changed }));
  } catch (error) {
    return c.json({ error: String(error) }, 500);
  }
});

export { reports as reportsRoutes };
