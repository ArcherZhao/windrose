import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Store } from "./store.ts";

test("旧登记表补列后保留目录，主目录和额外目录分别按旧证据条件更新", t => {
  const root = mkdtempSync(join(tmpdir(), "windrose-bindings-"));
  const file = join(root, "workstation.sqlite");
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE project_registrations (
    id TEXT PRIMARY KEY, name TEXT, cwd TEXT, archived INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0, directory_identity TEXT, additional_directories TEXT
  )`);
  const extra = { cwd: "/extra", identity: "10:22:30" };
  old.prepare("INSERT INTO project_registrations VALUES (?, ?, ?, 1, 0, ?, ?)")
    .run("one", "旧项目", "/work", "10:20:30", JSON.stringify([extra]));
  old.close();
  const store = new Store(file);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const uuid = "a".repeat(32);
  const next = { ...extra, volumeUuid: uuid };
  assert.equal(store.confirmProjectDirectory("one", "10:20:30", "10:20:30", { current: uuid }), true);
  assert.equal(store.confirmProjectDirectory("one", "11:20:30", "10:20:30", { current: uuid }), false);
  assert.equal(store.replaceProjectAdditionalDirectories("one", [extra], [next]), true);
  assert.equal(store.replaceProjectAdditionalDirectories("one", [extra], []), false);
  assert.deepEqual(store.projectRegistration("one"), {
    id: "one", name: "旧项目", cwd: "/work", archived: 1, directoryIdentity: "10:20:30",
    volumeUuid: uuid, additionalDirectoryBindings: [next],
  });
  store.markProjectDeleted("one");
  assert.equal(store.confirmProjectDirectory("one", "11:20:30", "10:20:30", { previous: uuid, current: uuid }), false);
  assert.equal(store.replaceProjectAdditionalDirectories("one", [next], []), false);
});
