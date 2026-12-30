import { expect, test } from "bun:test";
import type { SmartDiskInfo } from "@shared/types.ts";
import { addSmartPoints, historyByName, smartHistoryChanged } from "../smart-history.ts";

const disk = (temperature: number, crc: string): SmartDiskInfo => ({
  name: "d1",
  device: "/dev/sda",
  status: "OK",
  serial: "S1",
  temperature,
  attributes: [{ id: 199, name: "UDMA_CRC_Error_Count", value: 200, worst: 200, threshold: 0, raw: crc, flag: "" }],
});

test("addSmartPoints - one point per day, a later read replaces it", () => {
  const first = addSmartPoints("/c.conf", [disk(30, "1")], {}, new Date("2026-01-01T08:00:00Z"));
  const again = addSmartPoints("/c.conf", [disk(35, "2")], first, new Date("2026-01-01T20:00:00Z"));
  const next = addSmartPoints("/c.conf", [disk(33, "2")], again, new Date("2026-01-02T08:00:00Z"));

  expect(next["S1"].points.map((point) => [point.date, point.temperature, point.crc])).toEqual([
    ["2026-01-01", 35, 2],
    ["2026-01-02", 33, 2],
  ]);
  expect(next["S1"].configPath).toEqual("/c.conf");
});

test("addSmartPoints - sleeping disks add nothing", () => {
  const state = addSmartPoints("/c.conf", [{ ...disk(30, "0"), standby: true, attributes: undefined }], {});
  expect(state).toEqual({});
});

test("historyByName - of several serials with one name, the one read last wins", () => {
  // A USB bridge reported its own serial once (S0), later reads give the drive's (S1)
  const bridge = addSmartPoints("/c.conf", [{ ...disk(53, "0"), serial: "S0" }], {}, new Date("2026-01-01T08:00:00Z"));
  const drive = addSmartPoints("/c.conf", [disk(48, "0")], bridge, new Date("2026-01-01T09:00:00Z"));
  expect(historyByName(drive, "/c.conf")["d1"].map((point) => point.temperature)).toEqual([48]);

  // Order in the file does not matter
  const reversed = Object.fromEntries(Object.entries(drive).reverse());
  expect(historyByName(reversed, "/c.conf")["d1"].map((point) => point.temperature)).toEqual([48]);

  // Entries without a read time (older files) fall back to the day of their last point
  const old = {
    A: { configPath: "/c.conf", name: "d1", points: [{ date: "2026-01-02", temperature: 40 }] },
    B: { configPath: "/c.conf", name: "d1", points: [{ date: "2026-01-01", temperature: 50 }] },
  };
  expect(historyByName(old, "/c.conf")["d1"].map((point) => point.temperature)).toEqual([40]);

  // Other configs are left out
  expect(historyByName(drive, "/other.conf")).toEqual({});
});

test("smartHistoryChanged - same values again are not written, a new value or an hour later read time is", () => {
  const first = addSmartPoints("/c", [disk(40, "0")], {}, new Date("2026-12-30T10:00:00Z"));
  expect(smartHistoryChanged({}, first)).toEqual(true);

  // 30 s later, same values: only the read time moved
  const same = addSmartPoints("/c", [disk(40, "0")], first, new Date("2026-12-30T10:00:30Z"));
  expect(smartHistoryChanged(first, same)).toEqual(false);

  expect(smartHistoryChanged(first, addSmartPoints("/c", [disk(41, "0")], first, new Date("2026-12-30T10:00:30Z"))))
    .toEqual(true);
  expect(smartHistoryChanged(first, addSmartPoints("/c", [disk(40, "0")], first, new Date("2026-12-30T11:00:00Z"))))
    .toEqual(true);
});
