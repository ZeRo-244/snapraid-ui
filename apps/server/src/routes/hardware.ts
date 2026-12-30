import { Hono } from "hono";
import { resolveFromBase } from "../config/config.ts";
import { parseSnapRaidConfig } from "../config/config-parser.ts";
import { getDataDiskUsage, getParityUsage } from "../disks/parity-usage.ts";
import { withSmartBaseline } from "../smart/smart-baseline.ts";
import { readLiveSmart, withLiveSmart } from "../smart/smart-live.ts";
import { getSmartHistory, recordSmartHistory } from "../smart/smart-history.ts";
import { EngineCommandError, EngineUnsupportedError, getEngine } from "../engine/engine.ts";
import type { PowerAction } from "../disks/disk-power.ts";
import { controlSelfTests, readSelfTests } from "../smart/smart-selftest.ts";
import { withWatchedPower, withWatchedSmart } from "../disks/spindown.ts";
import { currentSpindownMonitor } from "./maintenance.ts";
import { msg } from "@shared/i18n.ts";

const hardware = new Hono();

/**
 * The engine's SMART reading as the pages show it: newer live readings of disks in use, power from
 * the I/O watch, the error count baseline applied, and remembered in the history
 */
export const readSmartReport = async (configPath: string) => {
  const reading = await getEngine().readSmart(configPath);
  // Newer readings of disks in use from the host's smart-live service, when it is set up
  const fresh = withLiveSmart(reading.disks, await readLiveSmart());
  // With the power display on, the I/O watch knows whether a disk sleeps, like for /probe
  const monitor = currentSpindownMonitor();
  const watched = monitor ? withWatchedSmart(fresh, await monitor.status(), configPath) : fresh;
  const disks = await withSmartBaseline(configPath, watched);
  await recordSmartHistory(configPath, disks);
  return { reading, disks };
};

// GET /api/snapraid/smart - Get SMART report for all disks
hardware.get("/smart", async (c) => {
  const relativePath = c.req.query("path");
  
  if (!relativePath) {
    return c.json({ error: "Missing path parameter" }, 400);
  }

  const configPath = resolveFromBase(relativePath);

  try {
    const { reading, disks } = await readSmartReport(configPath);

    // SnapRAID exits with an error when a disk is FAIL or PREFAIL, the report is complete though
    if (reading.exitCode !== 0 && disks.length === 0) {
      return c.json({
        error: reading.error || "Failed to get SMART report",
        exitCode: reading.exitCode,
      }, 500);
    }

    return c.json({
      disks,
      arrayFailureProbability: reading.arrayFailureProbability,
      degradedDisks: reading.degradedDisks,
      timestamp: new Date().toISOString(),
      rawOutput: reading.rawOutput,
    });
  } catch (error) {
    return c.json({ error: String(error) }, 500);
  }
});

// GET /api/snapraid/smart-history - Daily SMART values of the disks, recorded on each read
hardware.get("/smart-history", async (c) => {
  const relativePath = c.req.query("path");

  if (!relativePath) {
    return c.json({ error: "Missing path parameter" }, 400);
  }

  try {
    return c.json(await getSmartHistory(resolveFromBase(relativePath)));
  } catch (error) {
    return c.json({ error: String(error) }, 500);
  }
});

// GET /api/snapraid/probe - Get power status of all disks
hardware.get("/probe", async (c) => {
  const relativePath = c.req.query("path");
  
  if (!relativePath) {
    return c.json({ error: "Missing path parameter" }, 400);
  }

  const configPath = resolveFromBase(relativePath);

  try {
    const report = await getEngine().readPowerStates(configPath);
    // With the power display on, the I/O watch knows better than a probe that may not run
    const monitor = currentSpindownMonitor();
    return c.json(monitor ? withWatchedPower(report, await monitor.status(), configPath) : report);
  } catch (error) {
    if (error instanceof EngineUnsupportedError) {
      return c.json({
        error: error.message,
        unsupported: true,
        exitCode: error.exitCode,
        rawOutput: error.rawOutput,
      }, 400);
    }
    if (error instanceof EngineCommandError) {
      return c.json({ error: error.message, exitCode: error.exitCode, rawOutput: error.rawOutput }, 500);
    }
    return c.json({ error: String(error) }, 500);
  }
});

// POST /api/snapraid/power - Spin disks up or down: { configPath, action: "up" | "down", disks? }.
// Without disks it acts on the whole array.
hardware.post("/power", async (c) => {
  const { configPath: relativePath, action, disks = [] } = await c.req.json<{
    configPath?: string;
    action?: PowerAction;
    disks?: string[];
  }>();
  if (!relativePath || (action !== "up" && action !== "down") || !Array.isArray(disks)) {
    return c.json({ error: "Missing configPath, or action is not up or down" }, 400);
  }
  // SnapRAID's lock would refuse it, and a job keeps its disks busy anyway
  if (getEngine().currentJob()) {
    return c.json({ error: msg("server_error_job_running") }, 409);
  }

  try {
    const configPath = resolveFromBase(relativePath);
    const names = disks.map(String);
    // In daemon mode the daemon runs it, it reaches the devices
    const problem = await getEngine().setDiskPower(configPath, action, names);
    if (problem) return c.json({ error: problem }, 500);
    currentSpindownMonitor()?.notePower(configPath, action, names);
    return c.json({ success: true });
  } catch (error) {
    return c.json({ error: String(error) }, 500);
  }
});

// GET /api/snapraid/smart-selftest?path= - Self-test status and log of each disk; sleeping disks are not woken
hardware.get("/smart-selftest", async (c) => {
  const relativePath = c.req.query("path");
  if (!relativePath) return c.json({ error: "Missing path parameter" }, 400);
  try {
    return c.json(await readSelfTests(resolveFromBase(relativePath)));
  } catch (error) {
    return c.json({ error: String(error) }, 500);
  }
});

// POST /api/snapraid/smart-selftest - Start or stop self-tests: { configPath, disks, action: "short" | "long" | "abort" }
hardware.post("/smart-selftest", async (c) => {
  const { configPath: relativePath, disks, action } = await c.req.json<{
    configPath?: string;
    disks?: string[];
    action?: string;
  }>();
  if (!relativePath || !Array.isArray(disks) || disks.length === 0 || !["short", "long", "abort"].includes(action ?? "")) {
    return c.json({ error: "Missing configPath or disks, or action is not short, long or abort" }, 400);
  }
  // A job reads the same disks, the test would slow it down and be slowed down
  if (action !== "abort" && getEngine().currentJob()) {
    return c.json({ error: msg("server_error_job_running") }, 409);
  }
  try {
    const failed = await controlSelfTests(resolveFromBase(relativePath), disks.map(String), action as "short" | "long" | "abort");
    return c.json({ failed });
  } catch (error) {
    return c.json({ error: String(error) }, 500);
  }
});

// GET /api/snapraid/parity-usage - Size and free space of the parity disks
hardware.get("/parity-usage", async (c) => {
  const relativePath = c.req.query("path");

  if (!relativePath) {
    return c.json({ error: "Missing path parameter" }, 400);
  }

  const configPath = resolveFromBase(relativePath);

  try {
    const config = await parseSnapRaidConfig(configPath);
    return c.json(await getParityUsage(config));
  } catch (error) {
    return c.json({ error: String(error) }, 500);
  }
});

// GET /api/snapraid/data-disk-usage - Size and free space of the data disks
hardware.get("/data-disk-usage", async (c) => {
  const relativePath = c.req.query("path");

  if (!relativePath) {
    return c.json({ error: "Missing path parameter" }, 400);
  }

  const configPath = resolveFromBase(relativePath);

  try {
    const config = await parseSnapRaidConfig(configPath);
    return c.json(await getDataDiskUsage(config));
  } catch (error) {
    return c.json({ error: String(error) }, 500);
  }
});

export { hardware as hardwareRoutes };
