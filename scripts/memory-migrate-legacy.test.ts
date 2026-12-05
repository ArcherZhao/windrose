import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parseMemoryMarkdown } from "../src/memory/markdown-store.ts";
import { getProjectIdentity } from "../src/memory/project-key.ts";
import { rootOwner, withRootOwner } from "../src/memory/root-owner.ts";
import { MemoryWriteIntents, requestDigest } from "../src/memory/write-intent.ts";
import { acquireProcessLock } from "../src/process-lock.ts";
import { Store } from "../src/server/store.ts";

const script = fileURLToPath(new URL("./memory-migrate-legacy.ts", import.meta.url));

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "windrose-legacy-command-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, "windrose.json");
  const root = join(dir, "memory");
  const databasePath = join(dir, "workstation.sqlite");
  const cwd = join(dir, "project");
  const otherCwd = join(dir, "other-project");
  mkdirSync(cwd);
  mkdirSync(otherCwd);
  const project = { id: "app", name: "App", cwd };
  execFileSync("git", ["init", "-q", cwd]);
  execFileSync("git", ["-C", cwd, "remote", "add", "origin", "https://github.com/example/project.git"]);
  const config = { port: 4317, timeoutMs: 5_000, databasePath, memory: { root },
    projects: [project, { id: "other", name: "Other", cwd: otherCwd, memoryKey: "other" }], tools: [] };
  writeFileSync(configPath, JSON.stringify(config));
  const legacy = "git~github-com-example-project~" + createHash("sha256").update("github.com/example/project").digest("hex").slice(0, 12);
  const put = (path: string, content: string) => {
    const filename = join(root, path);
    mkdirSync(dirname(filename), { recursive: true });
    writeFileSync(filename, content);
    return filename;
  };
  const source = put(`projects/${legacy}/CONVENTIONS.md`, "旧项目公约\n");
  const fact = put(`projects/${legacy}/facts/retry.md`, `---\nid: retry\nkind: fact\nscope: project:${legacy}\n---\n用原键核对。\n`);
  const args = ["--source", legacy, "--project", "app", "--entry", "CONVENTIONS.md", "--entry", "facts/retry.md"];
  const node = (...options: string[]) => spawnSync(process.execPath, options, {
    env: { ...process.env, WINDROSE_CONFIG: configPath }, encoding: "utf8", timeout: 6_000,
  });
  const run = (...options: string[]) => node(script, ...options);
  const initialize = () => {
    const store = new Store(databasePath, false);
    try { return getProjectIdentity(project, store.memoryIdentity().workstationUuid); }
    finally { store.close(); }
  };
  const stopAfterPublishing = (name: string, ...options: string[]) => {
    const preload = join(dir, "stop-after-publication.mjs");
    writeFileSync(preload, `import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const rename = fs.renameSync;
      fs.renameSync = (source, target) => {
        rename(source, target);
        if (target === ${JSON.stringify(name)}) process.exit(72);
      };
      syncBuiltinESMExports();`);
    return node("--import", preload, script, ...options);
  };
  const otherArgs = args.map(arg => arg === project.id ? "other" : arg);
  return { dir, root, databasePath, legacy, source, fact, args, otherArgs, cwd, node, run, put, initialize, stopAfterPublishing };
}

function success(result: ReturnType<ReturnType<typeof fixture>["run"]>) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function observeResultReads(dir: string) {
  const calls = join(dir, "result-read-count");
  const preload = join(dir, "observe-result-reads.mjs");
  // Count statement executions while preserving SQLite's real prep and lookup.
  writeFileSync(preload, `import { DatabaseSync } from "node:sqlite";
    import { writeFileSync } from "node:fs";
    const prepare = DatabaseSync.prototype.prepare;
    let count = 0;
    DatabaseSync.prototype.prepare = function(sql) {
      const statement = prepare.call(this, sql);
      if (sql.includes("r.text") && sql.includes("r.id = ?")) {
        const get = statement.get.bind(statement);
        statement.get = (...parameters) => { count++; return get(...parameters); };
      }
      return statement;
    };
    process.on("exit", () => writeFileSync(${JSON.stringify(calls)}, String(count)));`);
  return { preload, count: () => Number(readFileSync(calls, "utf8")) };
}

test("离线旧记忆盘点及预览不初始化主库、边车、主库锁或根写锁", t => {
  const { dir, root, databasePath, run, initialize, args, legacy } = fixture(t);
  const before = readdirSync(dir);
  const listing = success(run());
  assert.match(JSON.stringify(listing), new RegExp(legacy));
  assert.doesNotMatch(JSON.stringify(listing), /旧项目公约|用原键核对/);
  assert.deepEqual(readdirSync(dir), before);
  assert.equal(run("preview", ...args).status, 1);
  assert.deepEqual(readdirSync(dir), before);
  initialize();
  const files = readdirSync(dir);
  const bytes = readFileSync(databasePath);
  const preview = success(run("preview", ...args));
  assert.match(preview.digest, /^[a-f0-9]{64}$/u);
  assert.deepEqual(preview.conflicts, []);
  assert.deepEqual(readdirSync(dir), files);
  assert.deepEqual(readFileSync(databasePath), bytes);
  assert.equal(existsSync(join(root, ".windrose-local")), false);
});

test("只读盘点可降级处理活跃 WAL，预览须等待最新主库可核实", t => {
  const { dir, databasePath, run, initialize, args, legacy } = fixture(t);
  initialize();
  const db = new DatabaseSync(databasePath);
  try {
    db.exec("CREATE TABLE uncheckpointed (id INT); INSERT INTO uncheckpointed VALUES (1)");
    const files = readdirSync(dir);
    const listing = success(run("list"));
    assert.match(JSON.stringify(listing), new RegExp(legacy));
    assert.match(JSON.stringify(listing.warnings), /WAL/u);
    const rejected = run("preview", ...args);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /WAL/u);
    assert.deepEqual(readdirSync(dir), files);
  } finally { db.close(); }
});

test("过期确认失败时不改记忆根，有确认时批量迁移并按原 token 重放", t => {
  const { root, databasePath, legacy, source, fact, args, otherArgs, run, initialize } = fixture(t);
  const target = initialize();
  const before = success(run("preview", ...args));
  writeFileSync(source, "修订过的旧项目公约\n");
  const stale = run("apply", ...args, "--confirm", before.digest);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /重新预览/u);
  assert.equal(existsSync(join(root, ".windrose-local")), false);
  assert.equal(existsSync(join(root, "projects", target.key)), false);
  const preview = success(run("preview", ...args));
  const input = ["apply", ...args, "--confirm", preview.digest];
  const lock = acquireProcessLock(databasePath + ".service-lock", "已锁住");
  try {
    const busy = run(...input);
    assert.equal(busy.status, 1);
    assert.match(busy.stderr, /停止|运行/u);
    assert.equal(existsSync(join(root, "projects", target.key)), false);
  } finally { lock(); }
  const receipt = success(run(...input));
  assert.deepEqual(success(run(...input)), receipt);
  const targetRoot = join(root, "projects", target.key);
  assert.equal(readFileSync(join(targetRoot, "CONVENTIONS.md"), "utf8").trim(), "修订过的旧项目公约");
  assert.ok(readFileSync(join(targetRoot, "facts", "retry.md"), "utf8").includes(`project:${target.key}`));
  assert.ok(readFileSync(fact, "utf8").includes(`project:${legacy}`));
  assert.equal(readFileSync(source, "utf8"), "修订过的旧项目公约\n");
  const duplicate = success(run("preview", ...otherArgs));
  assert.match(duplicate.conflicts.join(" "), /认领/u);
  assert.equal(run("apply", ...otherArgs, "--confirm", duplicate.digest).status, 1);
  assert.equal(existsSync(join(root, "projects/shared~other")), false);
});

for (const conflict of [false, true]) {
  test(conflict ? "部分迁移后目标被外部编辑时保留写入意图等待核对" : "部分迁移后重放原确认摘要，无需改变预览即可补齐剩余文件", t => {
    const { dir, root, databasePath, args, otherArgs, run, put, initialize, stopAfterPublishing } = fixture(t);
    const target = initialize();
    const preview = success(run("preview", ...args));
    const input = ["apply", ...args, "--confirm", preview.digest];
    const conventions = `projects/${target.key}/CONVENTIONS.md`;
    const fact = `projects/${target.key}/facts/retry.md`;
    const database = () => new DatabaseSync(databasePath);
    const state = () => {
      const db = database();
      try { return db.prepare("SELECT state FROM memory_write_intents WHERE operation = 'legacy-migration'").get()?.state; }
      finally { db.close(); }
    };
    assert.equal(stopAfterPublishing(join(realpathSync(root), conventions), ...input).status, 72);
    assert.equal(state(), "applying");
    assert.ok(existsSync(join(root, conventions)));
    assert.equal(existsSync(join(root, fact)), false);
    assert.match(success(run("preview", ...otherArgs)).conflicts.join(" "), /认领/u);
    if (conflict) {
      put(fact, "外部编辑已占用目标\n");
      const issue = run(...input);
      assert.equal(issue.status, 1);
      const original = JSON.parse(issue.stdout);
      assert.equal(original.errorCode, "MEMORY_WRITE_NEEDS_REVIEW");
      assert.equal(state(), "needs_review");
      assert.equal(readFileSync(join(root, fact), "utf8"), "外部编辑已占用目标\n");
      const db = database();
      try {
        const owner = rootOwner(root)!;
        const intents = new MemoryWriteIntents(db, owner.dbUuid, join(dir, "memory-backups"));
        const settled = intents.resolve("owner", "manual-review", requestDigest("resolve", original), original.requestId,
          "keep_current", root, owner.rootUuid);
        assert.equal(settled.status, 200);
        assert.doesNotMatch(JSON.stringify(settled.body), /旧项目公约|用原键核对/);
      } finally { db.close(); }
      assert.equal(state(), "conflict");
      assert.match(success(run("preview", ...otherArgs)).conflicts.join(" "), /认领/u);
    } else {
      const replay = success(run(...input));
      assert.equal(state(), "completed");
      assert.ok(replay.applied.includes(fact));
      assert.match(readFileSync(join(root, fact), "utf8"), /用原键核对/u);
    }
  });
}

test("盘点对缺少历史项目证明的交付仅列项目线索", t => {
  const { databasePath, legacy, run, put } = fixture(t);
  const store = new Store(databasePath, false);
  let ref: string;
  try {
    const task = store.createTask("app", "tool", "旧任务正文");
    const assignment = store.claim()!;
    store.succeed(assignment.assignmentId, "历史交付正文");
    ref = `wr://${store.memoryIdentity().workstationUuid}/task/${task.taskId}/assignment/${assignment.assignmentId}`;
  } finally { store.close(); }
  put(`projects/${legacy}/facts/old.md`, `---\nid: old\nkind: fact\nevidence_refs: [${ref}]\n---\n私有正文\n`);
  const listing = success(run("list"));
  const candidate = listing.inventory.sources.find((source: { sourceKey: string }) => source.sourceKey === legacy)?.candidates[0];
  assert.deepEqual(candidate.evidence, [{ projectId: "app", ref }]);
  assert.doesNotMatch(JSON.stringify(listing), /历史交付正文|旧任务正文|私有正文/u);
});

test("同摘要在途迁移的记忆根被替换时，拒绝接管新根", t => {
  const { root, args, run, initialize, stopAfterPublishing } = fixture(t);
  const target = initialize();
  const preview = success(run("preview", ...args));
  const input = ["apply", ...args, "--confirm", preview.digest];
  const conventions = `projects/${target.key}/CONVENTIONS.md`;
  assert.equal(stopAfterPublishing(join(realpathSync(root), conventions), ...input).status, 72);
  renameSync(root, `${root}.original`);
  mkdirSync(root);
  execFileSync("git", ["init", "-q", root]);
  const exclude = join(root, ".git/info/exclude");
  const previous = existsSync(exclude) ? readFileSync(exclude, "utf8") : undefined;
  const rejected = run(...input);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /记忆根/u);
  assert.equal(existsSync(join(root, ".windrose-local")), false);
  assert.equal(existsSync(exclude) ? readFileSync(exclude, "utf8") : undefined, previous);
  assert.ok(existsSync(join(`${root}.original`, conventions)));
});

for (const owned of [false, true]) {
  test(owned ? "同路径的另一份已登记签出不能沿用预览确认" : "初次迁移的只读确认绑定未登记目录的实体身份", t => {
    const { root, databasePath, args, run, initialize } = fixture(t);
    const target = initialize();
    const copy = `${root}.copy`;
    cpSync(root, copy, { recursive: true });
    if (owned) {
      const store = new Store(databasePath, false);
      const identity = store.memoryIdentity();
      store.close();
      withRootOwner(root, identity, () => {});
      withRootOwner(copy, identity, () => {});
      assert.notEqual(rootOwner(root)?.rootUuid, rootOwner(copy)?.rootUuid);
    }
    const preview = success(run("preview", ...args));
    assert.equal(existsSync(join(root, ".windrose-local")), owned);
    renameSync(root, `${root}.original`);
    renameSync(copy, root);
    const replaced = run("apply", ...args, "--confirm", preview.digest);
    assert.equal(replaced.status, 1);
    assert.match(replaced.stderr, /重新预览/u);
    assert.equal(existsSync(join(root, "projects", target.key)), false);
    assert.equal(existsSync(join(root, ".windrose-local")), owned);
    const refreshed = success(run("preview", ...args));
    assert.notEqual(refreshed.digest, preview.digest);
    const input = ["apply", ...args, "--confirm", refreshed.digest];
    const receipt = success(run(...input));
    assert.deepEqual(success(run(...input)), receipt);
    assert.ok(existsSync(join(root, "projects", target.key, "facts/retry.md")));
  });
}

test("已结清确认绑定实体且兼容原根上的历史回执", t => {
  const { root, databasePath, args, run, initialize } = fixture(t);
  initialize();
  const preview = success(run("preview", ...args));
  const input = ["apply", ...args, "--confirm", preview.digest];
  const receipt = success(run(...input));
  const copy = `${root}.copy`;
  cpSync(root, copy, { recursive: true });
  // Even a copy of the same owner marker is not the same checkout.
  renameSync(root, `${root}.original`);
  renameSync(copy, root);
  const replay = run(...input);
  assert.equal(replay.status, 1);
  assert.match(replay.stderr, /记忆根/u);
  renameSync(root, copy);
  renameSync(`${root}.original`, root);
  assert.deepEqual(success(run(...input)), receipt);

  const db = new DatabaseSync(databasePath);
  try {
    db.prepare("UPDATE command_receipts SET body = json_remove(body, '$.rootProof') WHERE request_id = ?").run(receipt.requestId);
  } finally { db.close(); }
  const legacyReceipt = success(run(...input));
  assert.deepEqual(legacyReceipt.applied, receipt.applied);
  const store = new Store(databasePath, false);
  const identity = store.memoryIdentity();
  store.close();
  rmSync(join(copy, ".windrose-local"), { recursive: true });
  withRootOwner(copy, identity, () => {});
  renameSync(root, `${root}.original`);
  renameSync(copy, root);
  const legacyOnOtherRoot = run(...input);
  assert.equal(legacyOnOtherRoot.status, 1);
  assert.match(legacyOnOtherRoot.stderr, /记忆根/u);
});

test("写意图预留前发生冲突时，原根稳定返回冲突回执，换实体根时拒绝回执", t => {
  const { dir, root, databasePath, args, node, run, initialize } = fixture(t);
  const target = initialize();
  const preview = success(run("preview", ...args));
  const input = ["apply", ...args, "--confirm", preview.digest];
  const targetPath = join(realpathSync(root), "projects", target.key, "facts/retry.md");
  const preload = join(dir, "conflict-before-reservation.mjs");
  writeFileSync(preload, `import fs from "node:fs";
    import { dirname } from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const lstat = fs.lstatSync;
    let injected = false;
    fs.lstatSync = (path, options) => {
      if (!injected && path === ${JSON.stringify(targetPath)} && new Error().stack?.includes("verifyPending")) {
        injected = true;
        fs.mkdirSync(dirname(path), { recursive: true });
        fs.writeFileSync(path, "预留前生成的冲突文件\\n");
      }
      return lstat(path, options);
    };
    syncBuiltinESMExports();`);
  const conflict = node("--import", preload, script, ...input);
  assert.equal(conflict.status, 1);
  const receipt = JSON.parse(conflict.stdout);
  assert.equal(receipt.errorCode, "MEMORY_FILE_CONFLICT");
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS count FROM memory_write_intents").get()?.count, 0);
  } finally { db.close(); }
  assert.equal(readFileSync(targetPath, "utf8"), "预留前生成的冲突文件\n");

  const original = run(...input);
  assert.equal(original.status, 1);
  assert.deepEqual(JSON.parse(original.stdout), receipt);
  const copy = `${root}.copy`;
  cpSync(root, copy, { recursive: true });
  renameSync(root, `${root}.original`);
  renameSync(copy, root);
  const replaced = run(...input);
  assert.equal(replaced.status, 1);
  assert.match(replaced.stderr, /记忆根/u);
  assert.equal(replaced.stdout, "");
});

test("盘点超过旧缓存预算的结果仍只读一次并验证 UTF-16 边界", t => {
  const { dir, databasePath, legacy, node, put } = fixture(t);
  const store = new Store(databasePath, false);
  let resultId: string;
  let workstationUuid: string;
  try {
    const { taskId } = store.createTask("app", "tool", "旧任务");
    const assignment = store.claim()!;
    store.succeed(assignment.assignmentId, "A😀 C" + "X".repeat(9 * 1024 * 1024));
    resultId = store.taskDetail(taskId).assignments[0].result!.resultId;
    workstationUuid = store.memoryIdentity().workstationUuid;
  } finally { store.close(); }
  const prefix = `wr://${workstationUuid}/result/${resultId}`;
  const foreign = `wr://00000000-0000-4000-8000-000000000000/result/${resultId}#chars=0-1`;
  const malformed = `wr://${workstationUuid}/result/%ZZ${resultId}#chars=0-1`;
  const refs = [`${prefix}#chars=0-1`, `${prefix}#chars=1-3`, `${prefix}#chars=2-3`, `${prefix}#chars=3-4`, foreign, malformed];
  for (let index = 0; index < 8; index++) {
    put(`projects/${legacy}/facts/evidence-${index}.md`,
      `---\nid: evidence-${index}\nkind: fact\nevidence_refs: [${refs.join(", ")}]\n---\n测试证据。\n`);
  }
  const { preload, count } = observeResultReads(dir);
  const listing = success(node("--import", preload, script, "list"));
  const source = listing.inventory.sources.find((candidate: { sourceKey: string }) => candidate.sourceKey === legacy);
  const entries = source.entries.filter((entry: { entry: string }) => entry.entry.startsWith("facts/evidence-"));
  assert.equal(entries.length, 8);
  for (const entry of entries) assert.deepEqual(entry.evidence.map((value: { ref: string }) => value.ref), refs.slice(0, 2));
  assert.equal(count(), 1);
});

test("盘点交错的大结果按交付分组，预览仅查询选中条目的证据", t => {
  const { dir, databasePath, legacy, args, node, put } = fixture(t);
  const store = new Store(databasePath, false);
  const delivery = (label: string) => {
    const { taskId } = store.createTask("app", "tool", label);
    const assignment = store.claim()!;
    store.succeed(assignment.assignmentId, label.repeat(5 * 1024 * 1024));
    const result = store.taskDetail(taskId).assignments[0].result!;
    return `wr://${store.memoryIdentity().workstationUuid}/result/${result.resultId}`;
  };
  let links: string[];
  try { links = [delivery("A"), delivery("B")]; } finally { store.close(); }

  for (let index = 0; index < 32; index++) {
    const id = `interleaved-${String(index).padStart(2, "0")}`;
    const ref = `${links[index % 2]}#chars=${index}-${index + 1}`;
    put(`projects/${legacy}/facts/${id}.md`, `---\nid: ${id}\nkind: fact\nevidence_refs: [${ref}]\n---\n测试证据。\n`);
  }
  const { preload, count } = observeResultReads(dir);
  const listing = success(node("--import", preload, script, "list"));
  const source = listing.inventory.sources.find((candidate: { sourceKey: string }) => candidate.sourceKey === legacy);
  const entries = source.entries.filter((entry: { entry: string }) => entry.entry.startsWith("facts/interleaved-"));
  assert.equal(entries.length, 32);
  assert.ok(entries.every((entry: { evidence: unknown[] }) => entry.evidence.length === 1));
  assert.equal(count(), 2);

  const selection = [...args.slice(0, 4), "--entry", "facts/interleaved-00.md", "--entry", "facts/interleaved-02.md"];
  const preview = success(node("--import", preload, script, "preview", ...selection));
  assert.deepEqual(preview.conflicts, []);
  assert.equal(preview.evidence.length, 2);
  assert.equal(count(), 1);
});

test("旧回执的明确记录 ID 在改名后仍阻止认领到其他项目", t => {
  const { root, databasePath, legacy, fact, args, otherArgs, run, initialize } = fixture(t);
  initialize();
  const selected = [...args.slice(0, 4), "--entry", "facts/retry.md"];
  const preview = success(run("preview", ...selected));
  const receipt = success(run("apply", ...selected, "--confirm", preview.digest));
  assert.equal(receipt.changes[0].sourceId, "retry");

  const db = new DatabaseSync(databasePath);
  try {
    db.prepare(`UPDATE command_receipts SET body = json_remove(body, '$.changes[0].stableSourceId', '$.rootProof')
      WHERE request_id = ?`).run(receipt.requestId);
  } finally { db.close(); }
  renameSync(fact, join(root, `projects/${legacy}/facts/renamed-retry.md`));
  const renamed = [...otherArgs.slice(0, 4), "--entry", "facts/renamed-retry.md"];
  const blocked = success(run("preview", ...renamed));
  assert.match(blocked.conflicts.join(" "), /认领/u);
  assert.equal(run("apply", ...renamed, "--confirm", blocked.digest).status, 1);
  assert.equal(existsSync(join(root, "projects/shared~other/facts/renamed-retry.md")), false);
});

test("隐式 ID 技能改名后，原路径的另一份隐式技能不能证明仍是原件", t => {
  const { legacy, run, put, root, initialize } = fixture(t);
  initialize();
  const before = "skills/implicit/SKILL.md";
  const after = "skills/renamed/SKILL.md";
  const body = `---\nname: 旧技能\nscope: project:${legacy}\n---\n原先的操作说明。\n`;
  put(before, body);
  const original = ["--source", legacy, "--project", "app", "--entry", before];
  const first = success(run("preview", ...original));
  const receipt = success(run("apply", ...original, "--confirm", first.digest));
  assert.match(receipt.changes[0].sourceProof.etag, /^[a-f0-9]{64}$/u);

  renameSync(dirname(join(root, before)), dirname(join(root, after)));
  put(before, body.replace("原先的操作说明。", "占据原位置的另一份说明。"));
  const denied = success(run("preview", "--source", legacy, "--project", "other", "--entry", after));
  assert.match(denied.conflicts.join("\n"), /核对/u);
  assert.deepEqual(denied.writes, []);
});

test("后批替代引用从已完成回执恢复实际技能 ID", t => {
  const { root, legacy, args, run, put, initialize } = fixture(t);
  const target = initialize();
  const source = [...args.slice(0, 4), "--entry", "skills/legacy/SKILL.md"];
  put("skills/legacy/SKILL.md", `---\nscope: project:${legacy}\n---\n已迁移的替代技能。\n`);
  put(`projects/${legacy}/decisions/old.md`, "---\nid: old\nkind: decision\nstatus: superseded\nsuperseded_by: skill:legacy\n---\n旧决策。\n");
  const skill = success(run("preview", ...source));
  success(run("apply", ...source, "--confirm", skill.digest));
  const skillId = skill.changes[0].targetId;
  assert.notEqual(skillId, "skill:legacy");
  put(`projects/${target.key}/facts/unrelated.md`, "---\nid: skill:legacy\nkind: fact\n---\n无关同名事实。\n");

  const dependent = [...args.slice(0, 4), "--entry", "decisions/old.md"];
  const preview = success(run("preview", ...dependent));
  assert.deepEqual(preview.conflicts, []);
  success(run("apply", ...dependent, "--confirm", preview.digest));
  const targetPath = `projects/${target.key}/decisions/old.md`;
  assert.equal(parseMemoryMarkdown(targetPath, readFileSync(join(root, targetPath), "utf8")).supersededBy, skillId);
});
