import assert from "node:assert/strict";
import test from "node:test";
import { inspectDirectoryBinding, readDirectoryVolume } from "./directory-binding.ts";

test("目录身份只在 macOS 原路径与原卷可核实时恢复设备号", () => {
  const previous = { cwd: "/work", identity: "10:20:30", volumeUuid: "a".repeat(32) };
  const moved = { ...previous, identity: "11:20:30" };
  const inspect = (current: typeof moved, platform: NodeJS.Platform = "darwin") =>
    inspectDirectoryBinding(previous, current, platform);
  assert.equal(inspect(previous), "match");
  assert.equal(inspect(moved), "recover");
  assert.equal(inspect(moved, "linux"), "reject");
  assert.equal(inspect({ ...moved, cwd: "/Work" }), "reject");
  for (const identity of ["11:21:30", "11:20:31", "11:20:0", "11:20"]) {
    assert.equal(inspect({ ...moved, identity }), "reject");
  }
  assert.equal(inspect({ ...moved, volumeUuid: "b".repeat(32) }), "confirm");
  assert.equal(inspect({ ...previous, volumeUuid: "b".repeat(32) }), "confirm");
  assert.equal(inspect({ ...previous, volumeUuid: "" }), "match");
  assert.equal(inspect({ ...moved, volumeUuid: "" }), "confirm");
  const legacy = { cwd: previous.cwd, identity: previous.identity };
  assert.equal(inspectDirectoryBinding(legacy, previous, "darwin"), "match");
  assert.equal(inspectDirectoryBinding(legacy, moved, "darwin"), "confirm");
});

test("仅在 macOS 采纳合法非零卷 UUID", () => {
  const uuid = "1a".repeat(16);
  assert.equal(readDirectoryVolume("/work", "darwin", () => uuid), uuid);
  for (const value of ["0".repeat(32), "x".repeat(32), "abc", undefined]) {
    assert.equal(readDirectoryVolume("/work", "darwin", () => value), undefined);
  }
  assert.equal(readDirectoryVolume("/work", "linux", () => assert.fail()), undefined);
});
