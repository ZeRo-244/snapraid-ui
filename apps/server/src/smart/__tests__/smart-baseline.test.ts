import { expect, test } from "bun:test";
import type { SmartDiskInfo } from "@shared/types.ts";
import { assessSmart, attributeLevel } from "@shared/smart-health.ts";
import { applySmartBaseline } from "../smart-baseline.ts";

const crc = { id: 199, name: "UDMA_CRC_Error_Count", value: 200, worst: 200, threshold: 0, raw: "193", flag: "" };
const disk = (raw: string): SmartDiskInfo => ({
  name: "ps3",
  device: "/dev/sde",
  status: "OK",
  serial: "161120800043",
  attributes: [{ ...crc, raw }],
});
const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n));

test("applySmartBaseline - the first count seen is the baseline, no warning", () => {
  const { disks, state } = applySmartBaseline("/c.conf", [disk("193")], {}, day(0));

  expect(disks[0].crcStableSince).toEqual(day(0).toISOString());
  expect(state["161120800043"]).toEqual({ count: 193, since: day(0).toISOString(), grownAt: null });
  expect(assessSmart(disks[0]).level).toEqual("ok");
  expect(attributeLevel(disks[0].attributes![0], disks[0])).toEqual("ok");
});

test("applySmartBaseline - a growing count warns for a while, then counts as stable again", () => {
  const first = applySmartBaseline("/c.conf", [disk("193")], {}, day(0));
  const grown = applySmartBaseline("/c.conf", [disk("200")], first.state, day(10));

  expect(grown.disks[0].crcStableSince).toEqual(undefined);
  expect(assessSmart(grown.disks[0]).reasons).toEqual([{ kind: "errors", attribute: "crc", count: 200 }]);

  const soon = applySmartBaseline("/c.conf", [disk("200")], grown.state, day(20));
  expect(soon.disks[0].crcStableSince).toEqual(undefined);

  const later = applySmartBaseline("/c.conf", [disk("200")], grown.state, day(41));
  expect(later.disks[0].crcStableSince).toEqual(day(10).toISOString());
});

test("applySmartBaseline - a zero count forgets the disk, a sleeping disk keeps its entry", () => {
  const first = applySmartBaseline("/c.conf", [disk("193")], {}, day(0));

  const asleep = applySmartBaseline("/c.conf", [{ ...disk("0"), attributes: undefined, standby: true }], first.state, day(1));
  expect(asleep.state).toEqual(first.state);

  const cleared = applySmartBaseline("/c.conf", [disk("0")], first.state, day(2));
  expect(cleared.state).toEqual({});
});

const uncorrectable = { id: 187, name: "Reported_Uncorrect", value: 1, worst: 1, threshold: 0, raw: "276", flag: "" };
const withErrors = (raw: string): SmartDiskInfo => ({
  name: "d3",
  device: "/dev/sdc",
  status: "OK",
  serial: "WSC0ECM6",
  attributes: [{ ...uncorrectable, raw }],
});

test("applySmartBaseline - old uncorrectable read errors are no warning, new ones are", () => {
  const first = applySmartBaseline("/c.conf", [withErrors("276")], {}, day(0));
  expect(first.disks[0].uncorrectableStableSince).toEqual(day(0).toISOString());
  expect(first.state["WSC0ECM6|187"]).toEqual({ count: 276, since: day(0).toISOString(), grownAt: null });
  expect(assessSmart(first.disks[0]).level).toEqual("ok");
  expect(attributeLevel(first.disks[0].attributes![0], first.disks[0])).toEqual("ok");

  // One more is news: a warning for a while
  const grown = applySmartBaseline("/c.conf", [withErrors("277")], first.state, day(5));
  expect(grown.disks[0].uncorrectableStableSince).toEqual(undefined);
  expect(assessSmart(grown.disks[0]).reasons).toEqual([{ kind: "errors", attribute: "reported_uncorrectable", count: 277 }]);
  expect(applySmartBaseline("/c.conf", [withErrors("277")], grown.state, day(20)).disks[0].uncorrectableStableSince)
    .toEqual(undefined);
  expect(applySmartBaseline("/c.conf", [withErrors("277")], grown.state, day(36)).disks[0].uncorrectableStableSince)
    .toEqual(day(5).toISOString());
});

test("applySmartBaseline - CRC and read errors of one disk are followed apart", () => {
  const both: SmartDiskInfo = { ...withErrors("276"), attributes: [{ ...uncorrectable }, { ...crc, raw: "3" }] };
  const first = applySmartBaseline("/c.conf", [both], {}, day(0));
  expect(Object.keys(first.state).sort()).toEqual(["WSC0ECM6", "WSC0ECM6|187"]);

  // Only the CRC count grows: the read errors stay stable
  const crcGrown = applySmartBaseline(
    "/c.conf",
    [{ ...both, attributes: [{ ...uncorrectable }, { ...crc, raw: "4" }] }],
    first.state,
    day(1),
  );
  expect([crcGrown.disks[0].crcStableSince, crcGrown.disks[0].uncorrectableStableSince])
    .toEqual([undefined, day(0).toISOString()]);
});

test("applySmartBaseline - counts the daemon keeps for a disk it believes asleep still count", () => {
  const { disks, state } = applySmartBaseline("/c.conf", [{ ...withErrors("276"), standby: true }], {}, day(0));
  expect(state["WSC0ECM6|187"]?.count).toEqual(276);
  expect(disks[0].uncorrectableStableSince).toEqual(day(0).toISOString());
});
