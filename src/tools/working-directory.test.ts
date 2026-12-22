import assert from "node:assert/strict";
import test from "node:test";
import { onlyDirectoryDeviceChanged } from "./working-directory.ts";

test("仅识别 macOS 原路径中严格匹配的 inode 和创建时间", () => {
  const cwd = "/projects/checkout";
  const current = { cwd, identity: "200:30:400" };
  const previous = { cwd, identity: "100:30:400" };
  assert.equal(onlyDirectoryDeviceChanged(previous, current, "darwin"), true);
  assert.equal(onlyDirectoryDeviceChanged(previous, current, "linux"), false);
  assert.equal(onlyDirectoryDeviceChanged(previous, { ...current, cwd: "/projects/Checkout" }, "darwin"), false);
  for (const identity of [
    current.identity, "100:31:400", "100:30:401", "100:30", "100:30:0",
    "100:0:400", "0100:30:400", "100:30:400\n", "100:30:400:5",
  ]) {
    assert.equal(onlyDirectoryDeviceChanged({ cwd, identity }, current, "darwin"), false, identity);
  }
});
