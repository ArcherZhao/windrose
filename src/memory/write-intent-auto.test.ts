import assert from "node:assert/strict";
import fs, { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { rekeyWorkstation } from "../../scripts/memory-rekey-workstation.ts";
import { Store } from "../server/store.ts";
import { bytesHash, inspectMemoryWrite, MemoryWriteIntents, type WritePlan } from "./write-intent.ts";

const auto = "dream-auto";
const dbUuid = "test-db";
const rootUuid = "test-root";

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "windrose-dream-auto-"));
  const root = join(directory, "memory");
  mkdirSync(join(root, "inbox"), { recursive: true });
  const store = new Store(":memory:");
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const db = store.memoryWriteDatabase();
  const intents = new MemoryWriteIntents(db, dbUuid, join(directory, "backups"));
  function proposal(id: string) {
    const path = `projects/shared~test/facts/${id}.md`;
    const inbox = `inbox/${id}.json`;
    const proposalContent = "{}";
    const content = "# 自动批准记录\n";
    writeFileSync(join(root, inbox), proposalContent);
    const plan = {
      file: { path, expectedEtag: null, content, createOnly: true },
      remove: { path: inbox, expectedEtag: bytesHash(proposalContent) },
      resources: [path, inbox, `proposal:${id}`],
      inbox: { proposalId: id, decision: "approve" },
      receipt: { status: 200, body: { path, proposalEtag: bytesHash(proposalContent) } },
    } satisfies WritePlan;
    return { plan, filename: join(root, path), inbox: join(root, inbox),
      run: (dailyLimit = 1) => intents.run(auto, id, id, "decide", root, rootUuid, () => plan, undefined, { dailyLimit }),
      slot: () => db.prepare("SELECT quota_day AS day, state FROM memory_auto_approve_quota WHERE request_id = ?").get(id),
      restore: () => intents.recover(root, rootUuid, error => { throw error; }),
      state: () => inspectMemoryWrite(db, auto, id, id).state,
      settle: (resolution: "applied" | "keep_current") =>
        intents.resolve("owner", `resolve-${id}`, "digest", id, resolution, root, rootUuid, auto),
      interruptBeforePublishing: () => {
        db.exec(`CREATE TRIGGER stop_publish BEFORE UPDATE ON memory_write_intents WHEN NEW.state = 'applying'
          BEGIN SELECT RAISE(ABORT, 'test interrupted before publishing'); END;`);
        assert.throws(() => intents.run(auto, id, id, "decide", root, rootUuid, () => plan, undefined, { dailyLimit: 1 }),
          /test interrupted before publishing/);
        db.exec("DROP TRIGGER stop_publish");
        const raw = db.prepare("SELECT plan FROM memory_write_intents WHERE request_id = ?").get(id);
        const saved = JSON.parse(String(raw?.plan)) as WritePlan;
        assert.ok(saved.file?.stagingPath);
        const staging = join(root, saved.file.stagingPath);
        mkdirSync(dirname(staging), { recursive: true });
        writeFileSync(staging, saved.file.content, { flag: "wx" });
        db.prepare("UPDATE memory_write_intents SET state = 'applying' WHERE request_id = ?").run(id);
        return staging;
      },
    };
  }
  return { db, root, proposal };
}

test("落盘后回执中断仍占额，次日恢复归原受理日", t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-09T23:59:00Z") });
  const { db, proposal } = fixture(t);
  const first = proposal("first");
  const second = proposal("second");
  db.exec(`CREATE TRIGGER stop_receipt BEFORE INSERT ON command_receipts WHEN NEW.request_id = 'first'
    BEGIN SELECT RAISE(ABORT, 'test interrupted before receipt'); END;`);
  assert.throws(() => first.run(), /test interrupted before receipt/);
  assert.equal(readFileSync(first.filename, "utf8"), first.plan.file.content);
  assert.equal(second.run().body.errorCode, "MEMORY_AUTO_APPROVE_QUOTA_FULL");
  assert.equal(second.state(), "unconfirmed");
  assert.equal(second.slot(), undefined);
  db.exec("DROP TRIGGER stop_receipt");
  t.mock.timers.setTime(Date.parse("2026-12-10T00:01:00Z"));
  first.restore();
  assert.equal(first.slot()?.state, "committed");
  assert.equal(first.slot()?.day, "2026-12-09");
  assert.equal(second.run().status, 200);
  assert.equal(second.slot()?.day, "2026-12-10");
});

test("硬链接已发布时启动恢复单链接并完成", t => {
  const { proposal } = fixture(t);
  const first = proposal("first");
  const staging = first.interruptBeforePublishing();
  mkdirSync(dirname(first.filename), { recursive: true });
  linkSync(staging, first.filename);
  assert.equal(lstatSync(first.filename).nlink, 2);
  first.restore();
  assert.equal(lstatSync(first.filename).nlink, 1);
  assert.equal(readFileSync(first.filename, "utf8"), first.plan.file.content);
  assert.equal(existsSync(staging), false);
  assert.equal(existsSync(first.inbox), false);
  assert.equal(first.slot()?.state, "committed");
});

for (const published of [false, true]) {
  test(`保留现状仅按已验证的目标发布结果结算（published=${published}）`, t => {
    const { db, proposal } = fixture(t);
    const first = proposal("first");
    const second = proposal("second");
    const staging = first.interruptBeforePublishing();
    if (published) {
      mkdirSync(dirname(first.filename), { recursive: true });
      linkSync(staging, first.filename);
    }
    writeFileSync(first.inbox, "{\"changed\":true}");
    first.restore();
    assert.equal(first.state(), "needs_review");
    assert.equal(existsSync(staging), false);
    assert.equal(existsSync(first.filename), published);
    assert.equal(second.run().body.errorCode, "MEMORY_AUTO_APPROVE_QUOTA_FULL");
    const settled = first.settle("keep_current");
    assert.equal(settled.status, 200);
    const original = settled.body.originalReceipt as { body: Record<string, unknown> };
    assert.equal(original.body.autoAdmissionRetained, published ? true : undefined);
    assert.equal(original.body.path, published ? first.plan.file.path : undefined);
    assert.equal(existsSync(first.filename), published);
    assert.equal(first.slot()?.state, published ? "committed" : "released");
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memory_write_resources WHERE request_id = 'first'").get()?.count, 0);
    assert.equal(second.run().status, published ? 409 : 200);
  });
}

test("人工确认已落盘或保留现状都不会发布仅存的暂存文件", t => {
  const { db, proposal } = fixture(t);
  const first = proposal("first");
  const staging = first.interruptBeforePublishing();
  db.prepare("UPDATE memory_write_intents SET state = 'needs_review' WHERE request_id = ?").run("first");

  assert.throws(() => first.settle("applied"), { errorCode: "MEMORY_INTENT_NOT_APPLIED" });
  assert.equal(existsSync(staging), false);
  assert.equal(existsSync(first.filename), false);
  assert.equal(first.slot()?.state, "reserved");
  assert.equal(first.settle("keep_current").status, 200);
  assert.equal(existsSync(first.inbox), true);
  assert.equal(existsSync(first.filename), false);
  assert.equal(first.slot()?.state, "released");
});

test("保留已完成发布的文件在冲突回执中仍提供入库审计信息", t => {
  const { db, proposal } = fixture(t);
  const first = proposal("first");
  const staging = first.interruptBeforePublishing();
  mkdirSync(dirname(first.filename), { recursive: true });
  linkSync(staging, first.filename);
  rmSync(first.inbox);
  db.prepare("UPDATE memory_write_intents SET state = 'needs_review' WHERE request_id = ?").run("first");
  const { body } = first.settle("keep_current");
  assert.deepEqual(body.originalReceipt, { status: 409, body: {
    ...first.plan.receipt.body, error: "记忆文件已变化，请重新读取后确认", errorCode: "MEMORY_FILE_CONFLICT", requestId: "first",
    autoAdmissionRetained: true,
  } });
  assert.equal(db.prepare("SELECT decision FROM memory_inbox_decisions WHERE proposal_id = ?").get("first")?.decision, "approve");
  assert.equal(first.slot()?.state, "committed");
});

test("独占发布前崩溃后遇到外部目标，恢复按冲突退额并保留 Inbox", t => {
  const { db, proposal } = fixture(t);
  const first = proposal("first");
  const second = proposal("second");
  const staging = first.interruptBeforePublishing();
  mkdirSync(dirname(first.filename), { recursive: true });
  writeFileSync(first.filename, first.plan.file.content);
  assert.notEqual(lstatSync(staging).ino, lstatSync(first.filename).ino);
  db.exec(`CREATE TRIGGER fail_conflict_receipt BEFORE INSERT ON command_receipts WHEN NEW.request_id = 'first'
    BEGIN SELECT RAISE(ABORT, 'test interrupted while settling conflict'); END;`);
  assert.throws(first.restore, /test interrupted while settling conflict/);
  assert.equal(first.slot()?.state, "reserved");
  assert.equal(existsSync(staging), false);
  db.exec("DROP TRIGGER fail_conflict_receipt");
  first.restore();
  assert.equal(first.state(), "settled");
  assert.equal(first.slot()?.state, "released");
  assert.equal(existsSync(first.inbox), true);
  assert.equal(existsSync(staging), false);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memory_inbox_decisions").get()?.count, 0);
  assert.equal(second.run().status, 200);
});

test("独占创建返回 EEXIST 后回执失败，恢复不能认领字节相同的外部目标", t => {
  const { db, proposal } = fixture(t);
  const first = proposal("first");
  const mock = t.mock.method(fs, "linkSync", (_staging, target) => {
    writeFileSync(target, first.plan.file.content);
    throw Object.assign(new Error("injected link failure"), { code: "EEXIST" });
  });
  syncBuiltinESMExports();
  db.exec(`CREATE TRIGGER fail_conflict_receipt BEFORE INSERT ON command_receipts WHEN NEW.request_id = 'first'
    BEGIN SELECT RAISE(ABORT, 'test interrupted while settling conflict'); END;`);
  try { assert.throws(() => first.run(), /test interrupted while settling conflict/); }
  finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  db.exec("DROP TRIGGER fail_conflict_receipt");
  first.restore();
  assert.equal(existsSync(first.inbox), true);
  assert.equal(first.slot()?.state, "released");
  assert.equal(first.run().body.linkError, "EEXIST");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memory_inbox_decisions").get()?.count, 0);
});

test("人工确认被拒后重试保留现状，仍能辨别外部创建的同名文件", t => {
  const { db, proposal } = fixture(t);
  const first = proposal("first");
  const staging = first.interruptBeforePublishing();
  mkdirSync(dirname(first.filename), { recursive: true });
  writeFileSync(first.filename, first.plan.file.content);
  db.prepare("UPDATE memory_write_intents SET state = 'needs_review' WHERE request_id = ?").run("first");
  assert.throws(() => first.settle("applied"), { errorCode: "MEMORY_INTENT_NOT_APPLIED" });
  assert.equal(existsSync(staging), false);
  assert.equal(first.settle("keep_current").status, 200);
  assert.equal(first.slot()?.state, "released");
  assert.equal(existsSync(first.filename), true);
});

test("主库副本离线重签后不继承原工作机当天占额", t => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-dream-rekey-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const database = join(directory, "workstation.db");
  const original = new Store(database);
  const originalUuid = original.memoryIdentity().workstationUuid;
  try {
    original.memoryWriteDatabase().prepare("INSERT INTO memory_auto_approve_quota VALUES (?, ?, 'committed', ?)")
      .run("original-request", "2026-12-09", "2026-12-09T00:00:00.000Z");
  } finally { original.close(); }
  const identity = rekeyWorkstation(database);
  assert.notEqual(identity.workstationUuid, originalUuid);
  const rekeyed = new Store(database);
  try {
    const intents = new MemoryWriteIntents(rekeyed.memoryWriteDatabase(), identity.dbUuid, join(directory, "backups"));
    assert.equal(intents.autoApprovalQuotaFull(1, "2026-12-09"), false);
  } finally { rekeyed.close(); }
});

for (const code of ["EEXIST", "ENOTSUP"]) {
  test(`独占创建失败时释放资源和当日占额（${code}）`, t => {
    const { db, root, proposal } = fixture(t);
    const first = proposal("first");
    const second = proposal("second");
    const mock = t.mock.method(fs, "linkSync", (_staging, target) => {
      if (code === "EEXIST") writeFileSync(target, "外部文件");
      throw Object.assign(new Error("injected link failure"), { code });
    });
    syncBuiltinESMExports();
    try {
      assert.equal(first.run().body.errorCode, "MEMORY_FILE_CONFLICT");
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(first.state(), "settled");
    assert.equal(first.slot()?.state, "released");
    assert.equal(existsSync(first.inbox), true);
    assert.deepEqual(readdirSync(join(root, ".windrose-local/staging")), []);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memory_inbox_decisions").get()?.count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memory_write_resources").get()?.count, 0);
    if (code === "EEXIST") assert.equal(readFileSync(first.filename, "utf8"), "外部文件");
    else assert.equal(existsSync(first.filename), false);
    assert.equal(second.run().status, 200);
  });
}
