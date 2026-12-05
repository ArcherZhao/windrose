import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../server/main.ts";
import { RequestError } from "../server/request-error.ts";
import { Store } from "../server/store.ts";
import { getProjectIdentity } from "./project-key.ts";
import { memoryRootProof, withRootOwner } from "./root-owner.ts";
import { legacyMigrationOperation, MemoryWriteIntents } from "./write-intent.ts";

const cli = fileURLToPath(new URL("../../scripts/memory-migrate-legacy.ts", import.meta.url));
const sourceKey = "git~old~123456789abc";

function setup(t: TestContext, stop: "half" | "pending" | "after-all-writes" = "half", replacementIsIntention = false) {
  const dir = mkdtempSync(join(tmpdir(), "windrose-legacy-startup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "memory");
  const cwd = join(dir, "repository");
  const databasePath = join(dir, "tasks.sqlite");
  const configPath = join(dir, "windrose.json");
  const project = { id: "app", name: "App", cwd };
  const origin = "https://github.com/example/startup.git";
  mkdirSync(cwd);
  execFileSync("git", ["-C", cwd, "init", "-q"]);
  execFileSync("git", ["-C", cwd, "remote", "add", "origin", origin]);
  const config = { port: 4317, timeoutMs: 1000, databasePath, memory: { root }, projects: [project], tools: [] };
  writeFileSync(configPath, JSON.stringify(config));
  const put = (path: string, content: string) => {
    const filename = join(root, path);
    mkdirSync(dirname(filename), { recursive: true });
    writeFileSync(filename, content);
  };
  const record = (scope: string) => `---\nid: retry\nkind: fact\nscope: project:${scope}\n---\n恢复使用原始回执。\n`;
  const source = `projects/${sourceKey}/CONVENTIONS.md`;
  put(source, "迁移进行中的约定。\n");
  put(`projects/${sourceKey}/facts/retry.md`, record(sourceKey));
  const store = new Store(databasePath, false);
  const target = getProjectIdentity(project, store.memoryIdentity().workstationUuid);
  store.close();
  const conventions = `projects/${target.key}/CONVENTIONS.md`;
  const first = join(root, conventions);
  const remaining = `projects/${target.key}/facts/retry.md`;
  const replacement = replacementIsIntention ? "intentions/active.yaml" : "skills/successor/SKILL.md";
  if (stop === "after-all-writes") {
    put(`projects/${target.key}/project.meta.json`, JSON.stringify(target.metadata) + "\n");
    put(conventions, "迁移进行中的约定。\n");
    put(replacement, replacementIsIntention
      ? "- id: successor\n  intent: 采用新的回执。\n  trigger: {type: project_open}\n" +
        "- id: unrelated\n  intent: 另一条独立意图。\n  trigger: {type: project_open}\n"
      : "---\nid: successor\nscope: global\n---\n采用新的回执。\n");
    put(`projects/${sourceKey}/facts/retry.md`, record(sourceKey).replace("\n---\n", "\nsuperseded_by: successor\n---\n"));
  }
  const args = ["--source", sourceKey, "--project", project.id, "--entry", "CONVENTIONS.md", "--entry", "facts/retry.md"];
  const env = { ...process.env, WINDROSE_CONFIG: configPath };
  const preview = JSON.parse(execFileSync(process.execPath, [cli, "preview", ...args], { encoding: "utf8", env }));
  assert.deepEqual(preview.conflicts, []);
  const preload = join(dir, "interrupted.mjs");
  if (stop === "pending") {
    writeFileSync(preload, `import { DatabaseSync } from "node:sqlite";
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function (sql) {
        const result = exec.call(this, sql);
        if (sql === "COMMIT" && this.prepare("SELECT 1 FROM memory_write_intents WHERE operation = 'legacy-migration' AND state = 'pending'").get()) {
          process.exit(72);
        }
        return result;
      };`);
  } else {
    const publication = join(realpathSync(root), stop === "after-all-writes" ? remaining : conventions);
    writeFileSync(preload, `import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const rename = fs.renameSync;
    fs.renameSync = (source, target) => {
      rename(source, target);
      if (target === ${JSON.stringify(publication)}) process.exit(72);
    };
    syncBuiltinESMExports();`);
  }
  const interrupted = spawnSync(process.execPath, ["--import", preload, cli, "apply", ...args, "--confirm", preview.digest],
    { env, encoding: "utf8", timeout: 7000 });
  assert.equal(interrupted.status, 72, interrupted.stderr);
  const readIntent = () => {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      const row = db.prepare("SELECT request_id AS requestId, state, plan FROM memory_write_intents WHERE operation = 'legacy-migration'").get();
      assert.ok(row);
      return { requestId: String(row.requestId), state: String(row.state), plan: row.plan ? JSON.parse(String(row.plan)) : undefined };
    } finally { db.close(); }
  };
  assert.equal(readIntent().state, stop === "pending" ? "pending" : "applying");
  assert.equal(existsSync(first), stop !== "pending");
  assert.equal(existsSync(join(root, remaining)), stop === "after-all-writes");
  return { dir, root, cwd, config, target, first, source, conventions, remaining, replacement, readIntent, put, record };
}

async function startService(t: TestContext, config: Parameters<typeof createApp>[0]) {
  const ready = Promise.withResolvers<void>();
  const app = createApp(config, { onAvailable: () => ready.resolve() });
  t.after(() => app.close());
  const host = await app.listen({ host: "127.0.0.1", port: 0 });
  await ready.promise;
  return (requestId: string, resolution: "applied" | "keep_current") =>
    fetch(`${host}/api/memory/write-intents/${encodeURIComponent(requestId)}/resolve`, { method: "POST",
      headers: { "idempotency-key": `manual-${resolution}`, "content-type": "application/json" },
      body: JSON.stringify({ resolution }) });
}

for (const scenario of ["clean", "duplicate", "origin", "physical-root", "legacy-proof"] as const) {
  test(`真实服务启动核对半写迁移 ${scenario}`, async t => {
    const { dir, root, cwd, config, target, first, remaining, readIntent, put, record } = setup(t);
    const initial = readIntent();
    const competing = `projects/${target.key}/facts/competing.md`;
    if (scenario === "duplicate") put(competing, record(target.key));
    if (scenario === "origin") {
      execFileSync("git", ["-C", cwd, "remote", "set-url", "origin", "https://github.com/example/changed.git"]);
    }
    if (scenario === "physical-root") {
      // Copy the owner marker too. The checkout identity must not rely on that marker alone.
      const previous = join(dir, "new-copy");
      renameSync(root, previous);
      cpSync(previous, root, { recursive: true });
    }
    if (scenario === "legacy-proof") {
      const db = new DatabaseSync(config.databasePath);
      try {
        db.prepare("UPDATE memory_write_intents SET plan = json_remove(plan, '$.legacyMigration', '$.legacyMigrationRoot') WHERE request_id = ?")
          .run(initial.requestId);
      } finally { db.close(); }
    }
    const resolve = await startService(t, config);
    assert.equal(readFileSync(first, "utf8"), "迁移进行中的约定。\n");
    if (scenario === "clean") {
      assert.equal(readIntent().state, "completed");
      assert.equal(readFileSync(join(root, remaining), "utf8"), record(target.key));
      return;
    }
    assert.equal(readIntent().state, "needs_review");
    assert.equal(existsSync(join(root, remaining)), false);
    if (scenario === "duplicate") {
      assert.equal(readFileSync(join(root, competing), "utf8"), record(target.key));
      // Even when every intended file is present, manual success must not bless a collision.
      const desired = initial.plan.files.find((file: { path: string }) => file.path === remaining);
      assert.ok(desired);
      put(remaining, desired.content);
      const applied = await resolve(initial.requestId, "applied");
      assert.equal(applied.status, 409, await applied.text());
      const keep = await resolve(initial.requestId, "keep_current");
      const payload = await keep.json();
      assert.equal(keep.status, 200, JSON.stringify(payload));
      const receipt = payload.originalReceipt.body;
      assert.equal(receipt.retainedMigrationClaims.changes.find((change: { entry: string }) => change.entry === "facts/retry.md").sourceId, "retry");
      assert.match(receipt.rootProof.rootUuid, /^[0-9a-f-]{36}$/u);
    }
  });
}

test("迁移在持久预留前因 ETag 或校验拒绝结清时保留实体根证明", t => {
  const dir = mkdtempSync(join(tmpdir(), "windrose-legacy-root-receipt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "tasks.sqlite"), false);
  t.after(() => store.close());
  const identity = store.memoryIdentity();
  withRootOwner(join(dir, "memory"), identity, (root, rootUuid) => {
    const proof = memoryRootProof(root)!;
    const intents = new MemoryWriteIntents(store.memoryWriteDatabase(), identity.dbUuid, join(dir, "backups"));
    writeFileSync(join(root, "occupied.md"), "并发编辑。\n");
    const conflict = intents.run("owner", "migration-conflict", "first", legacyMigrationOperation, root, rootUuid, () => ({
      resources: ["occupied.md"], legacyMigrationRoot: proof,
      files: [{ path: "occupied.md", content: "迁入正文。\n", expectedEtag: null }], receipt: { status: 200, body: {} },
    }), proof);
    assert.equal(conflict.status, 409);
    assert.deepEqual(store.receipt("owner", "migration-conflict")?.body.rootProof, proof);
    const rejected = intents.run("owner", "migration-rejection", "second", legacyMigrationOperation, root, rootUuid, () => {
      throw new RequestError(400, "迁移草稿格式无效");
    }, proof);
    assert.equal(rejected.status, 400);
    assert.deepEqual(store.receipt("owner", "migration-rejection")?.body.rootProof, proof);
    assert.equal(store.memoryWriteDatabase().prepare("SELECT count(*) AS total FROM memory_write_intents").get()?.total, 0);
    assert.equal(readFileSync(join(root, "occupied.md"), "utf8"), "并发编辑。\n");
  });
});

test("真实服务启动后待写迁移因 ETag 变化结清为带根证明的冲突", async t => {
  const { root, config, source, remaining, readIntent, put } = setup(t, "pending");
  const initial = readIntent();
  put(source, "预留后外部编辑。\n");
  await startService(t, config);
  assert.equal(readIntent().state, "conflict");
  assert.equal(existsSync(join(root, remaining)), false);
  const db = new DatabaseSync(config.databasePath, { readOnly: true });
  try {
    const receipt = db.prepare("SELECT status, body FROM command_receipts WHERE actor = 'owner' AND request_id = ?").get(initial.requestId);
    assert.equal(receipt?.status, 409);
    assert.deepEqual(JSON.parse(String(receipt.body)).rootProof, memoryRootProof(root));
  } finally { db.close(); }
});

for (const [drift, name] of [
  ["target", "人工确认应用重新校验原先未写的选中目标"],
  ["replacement", "人工确认应用重新校验替代条目正文"],
  ["intent-replacement", "人工确认应用拒绝正文已变化的替代意图"],
  ["intent-unrelated", "同文件无关意图变化保留确认应用的能力"],
  ["source", "仅源文件变更仍可人工确认已完整落盘"],
] as const) {
  test(name, async t => {
    const replacementIsIntention = drift.startsWith("intent-");
    const { config, root, source, conventions, remaining, replacement, readIntent, put } =
      setup(t, "after-all-writes", replacementIsIntention);
    const initial = readIntent();
    if (drift === "replacement" || replacementIsIntention) {
      const content = readFileSync(join(root, replacement), "utf8");
      put(replacement, drift === "intent-unrelated" ? content.replace("另一条独立意图。", "外部只编辑无关意图。")
        : content.replace("采用新的回执。", "外部编辑替代正文。"));
      if (replacementIsIntention) put(source, "外部编辑源正文，触发人工核对。\n");
    } else {
      put(drift === "target" ? conventions : source, "外部编辑旧正文。\n");
    }
    const resolve = await startService(t, config);
    assert.equal(readIntent().state, "needs_review");
    assert.equal(existsSync(join(root, remaining)), true);
    const applied = await resolve(initial.requestId, "applied");
    const appliedBody = await applied.json();
    if (drift !== "source" && drift !== "intent-unrelated") {
      assert.equal(applied.status, 409, JSON.stringify(appliedBody));
      assert.equal(appliedBody.errorCode, "MEMORY_INTENT_NOT_APPLIED");
      assert.equal(readIntent().state, "needs_review");
      const keep = await resolve(initial.requestId, "keep_current");
      assert.equal(keep.status, 200, await keep.text());
    } else {
      assert.equal(applied.status, 200, JSON.stringify(appliedBody));
      assert.deepEqual(appliedBody.originalReceipt.body.rootProof, memoryRootProof(root));
      assert.deepEqual(appliedBody.rootProof, appliedBody.originalReceipt.body.rootProof);
      assert.equal(readIntent().state, "completed");
    }
  });
}
