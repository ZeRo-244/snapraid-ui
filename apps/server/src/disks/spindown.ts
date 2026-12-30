// Spins disks down after a while without reads or writes, like hd-idle.
// Activity comes from the kernel's I/O counters in /proc/diskstats. A partition's counters
// are preferred: SMART reads and power state probes count as I/O of the whole disk only,
// they would otherwise keep it awake forever.
// The same watch also serves the power display: with another tool spinning the disks down
// (hd-idle on the host), a disk idle for long enough is shown as asleep, nothing is sent to it.
import type { DeviceInfo, ProbeReport, SmartDiskInfo, SpindownDisk, SpindownStatus } from "@shared/types.ts";
import { loadAppConfig } from "../config/config-parser.ts";
import { resolveFromBase } from "../config/config.ts";
import { executeSnapraidCommand } from "../executors/command-executor.ts";
import { parseDevicesOutput } from "../parsers/devices-parser.ts";
import { loadMaintenanceSettings } from "../config/maintenance-settings.ts";
import { DEMO_MODE, demoDevices, demoDiskstats } from "../system/demo.ts";
import { selfTestRunning } from "../smart/smart-selftest.ts";
import { readdir, readFile } from "node:fs/promises";

// Reading the kernel's counters costs nothing and wakes no disk: often, so the display follows within seconds
const TICK_MS = 5_000;
// Disks rarely move between devices; read the mapping again now and then and after a failed spindown
const DEVICES_MAX_AGE_MS = 30 * 60_000;
const DISKSTATS = "/proc/diskstats";
const SYS_BLOCK = "/sys/class/block";

/**
 * Reads and writes completed per device, keyed by "major:minor"
 */
export const parseDiskstats = (text: string): Map<string, string> =>
  new Map(
    text.split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter((fields) => fields.length >= 8)
      .map((fields) => [`${fields[0]}:${fields[1]}`, `${fields[3]}/${fields[7]}`]),
  );

/**
 * A disk's device numbers from sysfs, for when `snapraid devices` cannot map them (a container
 * without access to the devices). The data partition is the one something sits on (a mapping
 * such as VeraCrypt or LUKS), else the last one; without partitions the whole disk counts.
 */
export const deviceFromSys = async (
  diskName: string,
  node: string,
  sysBlock = SYS_BLOCK,
): Promise<DeviceInfo | null> => {
  const name = node.replace(/^\/dev\//, "");
  if (!name || name.includes("/")) return null;
  const devOf = async (entry: string) => (await readFile(`${sysBlock}/${entry}/dev`, "utf8")).trim();
  try {
    const majorMinor = await devOf(name);
    const entries = (await readdir(`${sysBlock}/${name}`)).filter((entry) => entry.startsWith(name)).sort();
    const holdersOf = async (entry: string) => (await readdir(`${sysBlock}/${entry}/holders`).catch(() => [])).length;
    let partition = entries.at(-1);
    for (const entry of entries) if (await holdersOf(entry) > 0) partition = entry;
    if (!partition) return { majorMinor, device: node, partMajorMinor: majorMinor, partition: node, diskName };
    return { majorMinor, device: node, partMajorMinor: await devOf(partition), partition: `/dev/${partition}`, diskName };
  } catch {
    return null;
  }
};

export interface WatchedDisk extends SpindownDisk {
  counters: string;
}

const keyOf = (configPath: string, disk: string) => `${configPath}|${disk}`;

/**
 * Next state of the watched disks from fresh counters, and the disks idle long enough to spin down.
 * A disk is idle once its counters have not changed for `idleMs`; it is spun down only once,
 * new activity wakes it and starts the wait again. With `asleepMs` a disk idle that long is also
 * marked as assumed asleep, for the power display.
 */
export const updateWatchedDisks = (
  previous: Map<string, WatchedDisk>,
  devices: Array<{ configPath: string; devices: DeviceInfo[] }>,
  stats: Map<string, string>,
  now: Date,
  idleMs: number,
  asleepMs?: number,
): { disks: Map<string, WatchedDisk>; idle: WatchedDisk[] } => {
  const disks = new Map<string, WatchedDisk>();
  devices.forEach(({ configPath, devices }) =>
    devices.forEach((device) => {
      const counters = stats.get(device.partMajorMinor) ?? stats.get(device.majorMinor);
      if (counters === undefined) return;
      const key = keyOf(configPath, device.diskName);
      const before = previous.get(key);
      const active = !before || before.counters !== counters || before.device !== device.device;
      // Activity right now, for the display: a first sight says nothing about it
      const io = !!before && before.device === device.device && before.counters !== counters;
      const lastActivity = active ? now.toISOString() : before.lastActivity;
      const idleFor = now.getTime() - new Date(lastActivity).getTime();
      // For the power display a disk seen for the first time counts as asleep until its counters
      // move: the time since its last access is unknown, and showing it awake would mostly be wrong
      // (the spindown itself still waits its full idle time after a start)
      const assumedAsleepAt = asleepMs === undefined
        ? undefined
        : !before
        ? now.toISOString()
        : active
        ? undefined
        : before.assumedAsleepAt ??
          (idleFor >= asleepMs ? new Date(new Date(lastActivity).getTime() + asleepMs).toISOString() : undefined);
      disks.set(key, {
        configPath,
        disk: device.diskName,
        device: device.device,
        counters,
        lastActivity,
        spunDownAt: active ? undefined : before.spunDownAt,
        assumedAsleepAt,
        io,
      });
    })
  );

  const idle = [...disks.values()].filter((disk) =>
    !disk.spunDownAt && now.getTime() - new Date(disk.lastActivity).getTime() >= idleMs
  );
  return { disks, idle };
};

/**
 * The power states with what the watch knows, while the power display is on: a disk it shows asleep
 * (or spun down itself) is Standby, any other watched disk Active. Disks it does not watch keep the
 * state the engine reported.
 */
export const withWatchedPower = (report: ProbeReport, status: SpindownStatus, configPath: string): ProbeReport => {
  if (!status.powerDisplay.enabled) return report;
  const watched = new Map(
    status.disks.filter((disk) => disk.configPath === configPath).map((disk) => [disk.disk, disk]),
  );
  return {
    ...report,
    disks: report.disks.map((disk) => {
      const entry = watched.get(disk.name);
      if (!entry) return disk;
      return {
        ...disk,
        status: entry.spunDownAt || entry.assumedAsleepAt ? "Standby" : "Active",
        io: entry.io ?? false,
      };
    }),
  };
};

// Disk name and device node of each disk in a config, from the engine (snapraid-daemon knows them)
export type DeviceNodes = (configPath: string) => Promise<Array<{ diskName: string; device: string }>>;

// Local time of day (the container's TZ), for log lines next to hd-idle's
const clock = (iso: string) => new Date(iso).toTimeString().slice(0, 8);

/**
 * Log lines for the power display's changes between two checks, to compare with the tool that
 * really spins the disks (hd-idle's log): asleep after the idle time, awake on I/O
 */
export const powerDisplayChanges = (
  previous: Map<string, WatchedDisk>,
  next: Map<string, WatchedDisk>,
): string[] =>
  [...next.entries()].flatMap(([key, disk]) => {
    const before = previous.get(key);
    const name = `${disk.disk} (${disk.device})`;
    if (!before) return disk.assumedAsleepAt ? [`💤 ${name} shown asleep: first check since the start`] : [];
    if (!before.assumedAsleepAt && disk.assumedAsleepAt) {
      return [`💤 ${name} shown asleep: no I/O since ${clock(disk.lastActivity)}`];
    }
    if (before.assumedAsleepAt && !disk.assumedAsleepAt) return [`⚡ ${name} shown awake: I/O seen`];
    return [];
  });

/**
 * A disk whose activity flag switched between two checks (I/O started or stopped), for the display
 */
export const ioChanged = (previous: Map<string, WatchedDisk>, next: Map<string, WatchedDisk>): boolean =>
  [...next.entries()].some(([key, disk]) => (previous.get(key)?.io ?? false) !== (disk.io ?? false));

/**
 * Disks spun up or down by hand: down shows them asleep at once, up awake (the read that spins a
 * disk up also moves its counters, this only makes it visible before the next check)
 */
export const notePowerChange = (
  watched: Map<string, WatchedDisk>,
  configPath: string,
  action: "up" | "down",
  disks: string[],
  now: Date,
): void => {
  for (const entry of watched.values()) {
    if (entry.configPath !== configPath || (disks.length > 0 && !disks.includes(entry.disk))) continue;
    if (action === "down") {
      entry.assumedAsleepAt = now.toISOString();
    } else {
      entry.assumedAsleepAt = undefined;
      entry.spunDownAt = undefined;
      entry.lastActivity = now.toISOString();
    }
  }
};

/**
 * Watches the disks of the enabled configs and spins them down once idle
 */
/**
 * The SMART report with what the watch knows, like withWatchedPower: a disk the watch shows awake is
 * not in standby, whatever the engine's power state says
 */
export const withWatchedSmart = (disks: SmartDiskInfo[], status: SpindownStatus, configPath: string): SmartDiskInfo[] => {
  if (!status.powerDisplay.enabled) return disks;
  const watched = new Map(
    status.disks.filter((disk) => disk.configPath === configPath).map((disk) => [disk.disk, disk]),
  );
  return disks.map((disk) => {
    const entry = watched.get(disk.name);
    if (!entry) return disk;
    const { standby: _, ...rest } = disk;
    return entry.spunDownAt || entry.assumedAsleepAt ? { ...rest, standby: true } : rest;
  });
};

/**
 * `onPowerChange`: a disk is shown asleep or awake now where it was not before, or its I/O started or
 * stopped (the display only)
 */
export const createSpindownMonitor = (isBusy: () => boolean, deviceNodes?: DeviceNodes, onPowerChange?: () => void) => {
  let watched = new Map<string, WatchedDisk>();
  let devices: { readAt: number; list: Array<{ configPath: string; devices: DeviceInfo[] }> } | null = null;
  let error: string | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let running = false;

  // With the engine's device nodes (snapraid-daemon) sysfs gives the mapping without touching a
  // disk. `snapraid devices` comes last: it needs the devices, and before it fails without them (a
  // container that only reaches the disks through the daemon) it opens every disk's folder, which
  // can wake a sleeping disk.
  const devicesOf = async (configPath: string): Promise<DeviceInfo[]> => {
    if (deviceNodes) {
      const nodes = await deviceNodes(configPath).catch(() => []);
      const found = (await Promise.all(nodes.map(({ diskName, device }) => deviceFromSys(diskName, device))))
        .filter((device): device is DeviceInfo => device !== null);
      if (found.length > 0) return found;
    }
    const { stdout } = await executeSnapraidCommand(["devices", "-c", configPath]);
    return parseDevicesOutput(stdout);
  };

  // While a job runs SnapRAID holds its lock: the known mapping is used then, however old
  const readDevices = async () => {
    if (devices && (isBusy() || Date.now() - devices.readAt < DEVICES_MAX_AGE_MS)) return devices.list;
    const config = await loadAppConfig();
    const list = await Promise.all(
      config.snapraidConfigs
        .filter((entry) => entry.enabled)
        .map(async (entry) => {
          const configPath = resolveFromBase(entry.path);
          if (DEMO_MODE) return { configPath, devices: await demoDevices(configPath) };
          return { configPath, devices: await devicesOf(configPath) };
        }),
    );
    devices = { readAt: Date.now(), list };
    return list;
  };

  const spinDown = async (disks: WatchedDisk[], now: Date) => {
    const byConfig = Map.groupBy(disks, (disk) => disk.configPath);
    for (const [configPath, group] of byConfig) {
      const filter = group.flatMap((disk) => ["-d", disk.disk]);
      // The demo sandbox has no devices to send to sleep
      const { stderr } = DEMO_MODE
        ? { stderr: "" }
        : await executeSnapraidCommand(["down", "-c", configPath, ...filter]);
      // down reports a failed disk on stderr and keeps going with the others; it is not retried
      // until it was active again, the device mapping may be outdated
      if (/error|fail/i.test(stderr)) {
        console.error(`Spindown of ${group.map((disk) => disk.disk).join(", ")} reported: ${stderr.trim()}`);
        devices = null;
      }
      console.log(`💤 Spun down ${group.map((disk) => `${disk.disk} (${disk.device})`).join(", ")}`);
      group.forEach((disk) => {
        const entry = watched.get(keyOf(disk.configPath, disk.disk));
        if (entry) entry.spunDownAt = now.toISOString();
      });
    }
  };

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const { spindown, powerDisplay } = await loadMaintenanceSettings();
      if (!spindown.enabled && !powerDisplay.enabled) {
        watched = new Map();
        error = undefined;
        return;
      }
      // A job reads the disks anyway, and SnapRAID holds its lock: no spindown then, and the
      // device mapping is not read for the first time. The counters are still followed, so the
      // power display shows the disks awake during the job.
      if (isBusy() && !devices) return;

      const watchedDevices = await readDevices();
      let stats: Map<string, string>;
      try {
        stats = parseDiskstats(
          DEMO_MODE
            ? demoDiskstats(watchedDevices.flatMap((entry) => entry.devices))
            : await readFile(DISKSTATS, "utf8"),
        );
      } catch (readError) {
        error = `Cannot read ${DISKSTATS}: ${readError instanceof Error ? readError.message : readError}`;
        return;
      }
      const now = new Date();
      const result = updateWatchedDisks(
        watched,
        watchedDevices,
        stats,
        now,
        spindown.idleMinutes * 60_000,
        powerDisplay.enabled ? powerDisplay.idleSeconds * 1000 : undefined,
      );
      if (powerDisplay.enabled) {
        const changes = powerDisplayChanges(watched, result.disks);
        changes.forEach((line) => console.log(line));
        if (changes.length > 0 || ioChanged(watched, result.disks)) onPowerChange?.();
      }
      watched = result.disks;
      error = undefined;
      if (!spindown.enabled) return;
      // Sleep would abort a SMART self-test, which doesn't count as I/O
      const idle = result.idle.filter((disk) => !selfTestRunning(disk.device, now.getTime()));
      if (idle.length > 0 && !isBusy()) await spinDown(idle, now);
    } catch (tickError) {
      error = tickError instanceof Error ? tickError.message : String(tickError);
      console.error("Spindown check failed:", tickError);
    } finally {
      running = false;
    }
  };

  return {
    start: () => {
      if (timer === undefined) timer = setInterval(tick, TICK_MS);
      tick();
    },
    stop: () => {
      clearInterval(timer);
      timer = undefined;
    },
    // Settings or configs changed, read the devices again on the next check
    refresh: () => {
      devices = null;
      tick();
    },
    // Disks spun up or down by hand: `down` makes no I/O the watch could see, so the power display
    // would show them awake until the idle time is over. No disks means the whole array.
    notePower: (configPath: string, action: "up" | "down", disks: string[]) => {
      notePowerChange(watched, configPath, action, disks, new Date());
      const names = disks.length > 0 ? disks.join(", ") : "all disks";
      console.log(action === "down" ? `💤 ${names} spun down by hand` : `⚡ ${names} spun up by hand`);
      onPowerChange?.();
    },
    status: async (): Promise<SpindownStatus> => {
      const { spindown, powerDisplay } = await loadMaintenanceSettings();
      return {
        enabled: spindown.enabled,
        idleMinutes: spindown.idleMinutes,
        powerDisplay,
        disks: [...watched.values()].map(({ counters: _, ...disk }) => disk),
        error,
      };
    },
  };
};

export type SpindownMonitor = ReturnType<typeof createSpindownMonitor>;
