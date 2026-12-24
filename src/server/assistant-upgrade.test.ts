import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assistantProjectId } from "../assistant-id.ts";
import { createApp, type ServiceConfig } from "./main.ts";
import { Store } from "./store.ts";

const ordinaryId = "windrose-assistant";

for (const version of ["V4", "中间版 V5"]) {
  test(`${version} 助理表拒绝启动，保留原库，换用新开发库可正常运行`, async t => {
    const root = await mkdtemp(join(tmpdir(), "windrose-schema-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const databasePath = join(root, "main.sqlite");
    const cwd = join(root, "ordinary");
    await mkdir(cwd);
    const store = new Store(databasePath);
    try {
      store.createTask(ordinaryId, "one", "旧助理历史");
      store.saveToolPreferences(ordinaryId, "one", { modelId: "old-assistant" });
      store.saveToolPreferences(assistantProjectId, "one", { modelId: "ordinary" });
    } finally {
      store.close();
    }
    const db = new DatabaseSync(databasePath);
    try {
      db.exec(`
        DROP TABLE assistant_workspace;
        CREATE TABLE assistant_workspace (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          cwd TEXT, directory_identity TEXT,
          ${version === "V4" ? "" : "project_id TEXT, retired_project_id TEXT,"}
          CHECK ((cwd IS NULL) = (directory_identity IS NULL))
        );
        INSERT INTO assistant_workspace (singleton, cwd, directory_identity)
          VALUES (1, '/original/assistant', 'original-binding');
      `);
    } finally {
      db.close();
    }

    const config: ServiceConfig = {
      port: 0, timeoutMs: 5000, databasePath,
      projects: [{ id: ordinaryId, name: "普通项目", cwd }],
      memory: { enabled: false }, pushNotifications: false,
      tools: [{ id: "one", name: "one", command: process.execPath, args: [] }],
    };
    const start = () => createApp(config, { assistantCwd: join(root, "assistant") });
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.throws(start, /不支持.*助理表.*新建.*开发库/);
    }
    const saved = new DatabaseSync(databasePath, { readOnly: true });
    try {
      const row = saved.prepare("SELECT * FROM assistant_workspace").get()!;
      assert.equal(row.project_id, version === "V4" ? undefined : null);
      assert.equal(row.retired_project_id, version === "V4" ? undefined : null);
      assert.equal(row.cwd, "/original/assistant");
      assert.equal(row.directory_identity, "original-binding");
      assert.equal(saved.prepare("SELECT objective FROM tasks WHERE project_id = ?").get(ordinaryId)?.objective, "旧助理历史");
      assert.equal(saved.prepare("SELECT model_id FROM tool_preferences WHERE project_id = ?")
        .get(ordinaryId)?.model_id, "old-assistant");
    } finally {
      saved.close();
    }

    config.databasePath = join(root, "fresh.sqlite");
    const fresh = start();
    try {
      const origin = await fresh.listen({ host: "127.0.0.1", port: 0 });
      const boot = await (await fetch(origin + "/api/bootstrap")).json();
      assert.equal(boot.assistant.id, assistantProjectId);
      assert.equal(boot.projects[0].id, ordinaryId);
      assert.deepEqual(boot.tasks, []);
    } finally {
      await fresh.close();
    }
  });
}

test("没有助理表的普通项目库按新版建表，重启后不改变普通项目归属", async t => {
  const root = await mkdtemp(join(tmpdir(), "windrose-first-assistant-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "main.sqlite");
  const original = new Store(path);
  try {
    original.saveToolPreferences(ordinaryId, "one", { modelId: "ordinary-only" });
  } finally {
    original.close();
  }
  const db = new DatabaseSync(path);
  try {
    db.exec("DROP TABLE assistant_workspace");
  } finally {
    db.close();
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const store = new Store(path);
    try {
      assert.equal(store.initializeAssistantWorkspace(assistantProjectId), true);
      assert.equal(store.assistantWorkspace()?.projectId, assistantProjectId);
      assert.equal(store.toolPreferences(ordinaryId, "one").modelId, "ordinary-only");
      assert.equal(store.toolPreferences(assistantProjectId, "one").modelId, undefined);
    } finally {
      store.close();
    }
  }
});
