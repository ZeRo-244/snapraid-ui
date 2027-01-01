import { expect, test } from "bun:test";
import { auditKey, auditLine, filterList } from "../audit-files.ts";

test("auditLine - what SnapRAID's check -a says about a file", () => {
  expect(auditLine("error:0:d2:changed.bin: Size error")).toEqual({ key: auditKey("d2", "changed.bin"), failure: "changed_since_sync" });
  expect(auditLine("error_data:439:d1:photos/a\\db.jpg: Data error at position 146, diff hash bits 72/128")).toEqual({
    key: auditKey("d1", "photos/a:b.jpg"),
    failure: "content_differs",
  });
  expect(auditLine("error_io:5:d3:x.mkv: Read error")).toEqual({ key: auditKey("d3", "x.mkv"), failure: "failed" });
  expect(auditLine("status:unrecoverable:d1:damaged.bin")).toEqual({ key: auditKey("d1", "damaged.bin"), failure: "content_differs" });
  expect(auditLine("run:pos:0:1:2048:0::::0::")).toEqual(null);
  expect(auditLine("msg:error: File '/x' is larger than expected.")).toEqual(null);
});

test("filterList - one DISK<TAB>PATH line per file, leading slashes dropped, broken names left out", () => {
  expect(filterList([
    { disk: "d2", path: "/Download/.com.google.Chrome.qFYNxR" },
    { disk: "d4", path: "a [rarbg] *?.mkv" },
    { disk: "d1", path: "bad\tname" },
  ])).toEqual("d2\tDownload/.com.google.Chrome.qFYNxR\nd4\ta [rarbg] *?.mkv\n");
});
