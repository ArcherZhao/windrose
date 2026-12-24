import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, truncateSync,
  symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate as settle, setTimeout as sleep } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { rekeyWorkstation } from "../../scripts/memory-rekey-workstation.ts";
import { acquireProcessLock } from "../process-lock.ts";
import { RequestError } from "../server/request-error.ts";
import { Store } from "../server/store.ts";
import { effectiveMemoryConfig, readMemoryConfig } from "./config.ts";
import { Dreamer } from "./dreamer.ts";
import { parseIntentions, parseMemoryMarkdown } from "./markdown-store.ts";
import { getProjectIdentity } from "./project-key.ts";
import { rootOwner } from "./root-owner.ts";
import { MemoryService } from "./service.ts";
import { abandonMemoryWrite, bytesHash, inspectMemoryWrite, requestDigest } from "./write-intent.ts";
import { MemoryWriteService } from "./write-service.ts";
import type { TasteDraft, TasteTask } from "./trajectory-types.ts";

const actor = "owner";
const items = "/api/memory/items";
const clips = "/api/memory/evidence/clip";
const user = "system/USER.md";
const projectPath = "projects/shared~phase2/facts/current.md";
function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "windrose-memory-write-"));
  const database = join(directory, "main.sqlite");
  const root = join(directory, "memory");
  const backupRoot = join(directory, "backups");
  const store = new Store(database);
  const db = store.memoryWriteDatabase();
  const identity = store.memoryIdentity();
  const project = getProjectIdentity({ id: "project", cwd: directory, memoryKey: "phase2" }, identity.workstationUuid);
  const errors: unknown[] = [];
  const baseOptions = {
    db, root, backupRoot, identity, readOnly: false, isIdle: () => true,
    dreaming: readMemoryConfig(undefined, directory).dreaming,
    project: (key: string) => key === project.key ? project : undefined,
    evidence: () => [], onError: (error: unknown) => errors.push(error),
  };
  const services: MemoryWriteService[] = [];
  t.after(async () => {
    await Promise.all(services.map(service => service.close()));
    store.close();
    rmSync(directory, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  function open(options: Partial<ConstructorParameters<typeof MemoryWriteService>[0]> = {}) {
    const service = new MemoryWriteService({ ...baseOptions, ...options });
    services.push(service);
    return service;
  }
  return { directory, database, root, backupRoot, store, db, identity, project, baseOptions, open };
}

function file(root: string, path: string) {
  return readFileSync(join(root, path), "utf8");
}

function blocked(code: string) {
  return (error: unknown) => error instanceof RequestError && error.errorCode === code;
}

function abortReceipt(db: ReturnType<Store["memoryWriteDatabase"]>, requestId: string) {
  db.exec(`CREATE TRIGGER hold_receipt BEFORE INSERT ON command_receipts
    WHEN NEW.request_id = '${requestId}' BEGIN SELECT RAISE(ABORT, 'interrupted before receipt'); END;`);
}

function record(id: string, ref?: string) {
  return `---\nid: ${id}\nkind: fact\nscope: project:shared~phase2\nstatus: active\ntrust: ${ref ? "tool_output" : "user_explicit"}\n` +
    (ref ? `confidence: 0.7\nevidence_refs:\n  - "${ref}"\n` : "") + "---\n# 项目事实\n\n保存已有证据。\n";
}

function tasteFixture(f: ReturnType<typeof fixture>) {
  const task: TasteTask = {
    taskId: "taste-task", revision: 4, projectId: "project", project: f.project,
    turns: [
      { id: "first", rowid: 1, instruction: "检查本次修改", files: ["src/main.ts"] },
      { id: "correction", rowid: 2, instruction: "以后提交前都跑测试", files: ["src/main.ts"] },
    ],
  };
  let readable = true;
  const taste = {
    candidates: () => [],
    read: (taskId: string) => readable && taskId === task.taskId ? task : undefined,
  };
  const draft = (suffix: string, title = "测试惯例"): TasteDraft => {
    const id = "dream-taste-" + suffix.repeat(32);
    const ref = `wr://${f.identity.workstationUuid}/task/${task.taskId}/assignment/correction`;
    return {
      proposalId: id, requestId: "request-" + id, path: `projects/${f.project.key}/facts/${id}.md`,
      content: record(id, ref).replace("kind: fact", "kind: preference")
        .replace("# 项目事实", "# " + title).replace("保存已有证据。", "提交前跑测试。"),
      sourceWorkstationUuid: f.identity.workstationUuid, evidenceRefs: [ref], createdAt: new Date().toISOString(),
      directId: "correction", reviewIds: [],
    };
  };
  const removeEvidence = () => { readable = false; };
  return { taste, draft, removeEvidence };
}

test("轨迹偏好仅在本地去重，关闭提取后仍可审批并要求直接证据及原偏好类型", t => {
  const f = fixture(t);
  const { taste, draft, removeEvidence } = tasteFixture(f);
  const memory = new MemoryService(effectiveMemoryConfig(readMemoryConfig({ root: f.root }, f.directory), f.database), f.store);
  t.after(() => memory.close());
  const writer = f.open({ taste, review: {
    resolveProject: () => f.project, evidence: () => undefined, candidates: () => [],
    duplicateLookup: project => memory.duplicateLookup(project),
  } });
  const first = draft("a");
  assert.equal(writer["publishTaste"](first, f.project), "done");
  assert.equal(writer["publishTaste"](first, f.project), "done");
  assert.equal(writer["publishTaste"](draft("b"), f.project), "skip");
  assert.equal(writer.inbox().items.length, 1);
  const [item] = writer.inbox(first.proposalId).items;
  const json = JSON.parse(file(f.root, `inbox/${first.proposalId}.json`));
  assert.equal(json.directId, undefined);
  assert.equal(json.reviewIds, undefined);
  assert.ok("review" in item && item.review?.status === "ready");
  assert.equal(item.review.recommendation, "confirm");
  assert.match(item.review.reason, /纠偏指令/);
  const route = `/api/memory/inbox/${first.proposalId}/decide`;
  const input = { decision: "approve", expectedProposalEtag: item.etag, expectedTargetEtag: null };
  assert.equal(writer.execute(actor, "change-kind", route, { ...input,
    content: first.content.replace("kind: preference", "kind: fact") }).status, 422);
  assert.equal(writer.execute(actor, "approve-taste", route, input).status, 200);
  assert.equal(parseMemoryMarkdown(first.path, file(f.root, first.path)).kind, "preference");
  assert.equal(writer["publishTaste"](draft("b"), f.project), "skip");
  const different = draft("c", "另一个表达");
  assert.equal(writer["publishTaste"](different, f.project), "done");
  const pending = writer.inbox(different.proposalId).items[0];
  removeEvidence();
  const pendingRoute = `/api/memory/inbox/${different.proposalId}/decide`;
  const approval = writer.execute(actor, "approve-missing", pendingRoute,
    { ...input, expectedProposalEtag: pending.etag });
  assert.equal(approval.status, 409);
  assert.equal(approval.body.errorCode, "MEMORY_EVIDENCE_MISSING");
  assert.equal(existsSync(join(f.root, different.path)), false);
  assert.equal(writer.execute(actor, "reject-missing", pendingRoute,
    { decision: "reject", expectedProposalEtag: pending.etag }).status, 200);
});

test("纠偏会话移到其他任务后，轨迹偏好提案按派发当前所在任务核对证据", t => {
  const f = fixture(t);
  const { taste, draft } = tasteFixture(f);
  const original = taste.read;
  const moved = { ...taste, read: (taskId: string) => taskId === "moved-task" ? original("taste-task") : undefined,
    locate: (assignmentId: string) => assignmentId === "correction" ? "moved-task" : undefined };
  const memory = new MemoryService(effectiveMemoryConfig(readMemoryConfig({ root: f.root }, f.directory), f.database), f.store);
  t.after(() => memory.close());
  const writer = f.open({ taste: moved, review: {
    resolveProject: () => f.project, evidence: () => undefined, candidates: () => [],
    duplicateLookup: project => memory.duplicateLookup(project),
  } });
  const proposal = draft("d");
  assert.equal(writer["publishTaste"](proposal, f.project), "done");
  const [item] = writer.inbox(proposal.proposalId).items;
  assert.equal(writer.execute(actor, "approve-moved", `/api/memory/inbox/${proposal.proposalId}/decide`,
    { decision: "approve", expectedProposalEtag: item.etag, expectedTargetEtag: null }).status, 200);
});

test("轨迹发布批次内复用本地去重，新增提案参与后续检查且下批重新读取", t => {
  const f = fixture(t);
  const { taste, draft } = tasteFixture(f);
  const memory = new MemoryService(effectiveMemoryConfig(readMemoryConfig({ root: f.root }, f.directory), f.database), f.store);
  t.after(() => memory.close());
  const lookup = t.mock.method(memory, "duplicateLookup");
  const writer = f.open({ taste, review: {
    resolveProject: () => f.project, evidence: () => undefined, candidates: () => [],
    duplicateLookup: project => memory.duplicateLookup(project),
  } });
  const release = writer["beginTasteBatch"]();
  const first = draft("a");
  const second = draft("b", "不同标题");
  try {
    assert.equal(writer["publishTaste"](first, f.project), "done");
    assert.equal(writer["publishTaste"](second, f.project), "done");
    assert.equal(writer["publishTaste"](draft("c", "不同标题"), f.project), "skip");
    assert.equal(lookup.mock.callCount(), 1);
    assert.equal(writer.inbox().items.length, 2);
  } finally { release(); }
  const [pending] = writer.inbox(first.proposalId).items;
  assert.equal(writer.execute(actor, "reject-first", `/api/memory/inbox/${first.proposalId}/decide`, {
    decision: "reject", expectedProposalEtag: pending.etag,
  }).status, 200);
  const next = writer["beginTasteBatch"]();
  try {
    assert.equal(writer["publishTaste"](draft("d"), f.project), "done");
    assert.equal(lookup.mock.callCount(), 2);
  } finally { next(); }
});

test("轨迹批次缓存中的重复提案被外部移走后不再拦截新提案", t => {
  const f = fixture(t);
  const { taste, draft } = tasteFixture(f);
  const memory = new MemoryService(effectiveMemoryConfig(readMemoryConfig({ root: f.root }, f.directory), f.database), f.store);
  t.after(() => memory.close());
  const writer = f.open({ taste, review: {
    resolveProject: () => f.project, evidence: () => undefined, candidates: () => [],
    duplicateLookup: project => memory.duplicateLookup(project),
  } });
  const release = writer["beginTasteBatch"]();
  const first = draft("a");
  try {
    assert.equal(writer["publishTaste"](first, f.project), "done");
    assert.equal(writer["publishTaste"](draft("b"), f.project), "skip");
    unlinkSync(join(f.root, "inbox", first.proposalId + ".json"));
    assert.equal(writer["publishTaste"](draft("c"), f.project), "done");
    assert.equal(writer.inbox().items.length, 1);
  } finally { release(); }
});

test("轨迹偏好审批遇项目暂不可用时保留提案和原请求供重试", t => {
  const f = fixture(t);
  const { taste, draft } = tasteFixture(f);
  const memory = new MemoryService(effectiveMemoryConfig(readMemoryConfig({ root: f.root }, f.directory), f.database), f.store);
  t.after(() => memory.close());
  const writer = f.open({ taste, review: {
    resolveProject: () => f.project, evidence: () => undefined, candidates: () => [],
    duplicateLookup: project => memory.duplicateLookup(project),
  } });
  const proposal = draft("f");
  assert.equal(writer["publishTaste"](proposal, f.project), "done");
  const [pending] = writer.inbox(proposal.proposalId).items;
  const route = `/api/memory/inbox/${proposal.proposalId}/decide`;
  const input = { decision: "approve", expectedProposalEtag: pending.etag, expectedTargetEtag: null };
  const initialRead = taste.read;
  taste.read = () => { throw new RequestError(503, "暂不可用", "MEMORY_PROJECT_UNAVAILABLE"); };
  assert.throws(() => writer.execute(actor, "retry", route, input), blocked("MEMORY_PROJECT_UNAVAILABLE"));
  assert.equal(writer.decision(proposal.proposalId), undefined);
  assert.equal(writer.inbox().items.length, 1);
  taste.read = initialRead;
  assert.equal(writer.execute(actor, "retry", route, input).status, 200);
});

test("轨迹偏好重放已有写意图优先于去重且保留人工结清冲突", t => {
  const f = fixture(t);
  const { taste, draft } = tasteFixture(f);
  const memory = new MemoryService(effectiveMemoryConfig(readMemoryConfig({ root: f.root }, f.directory), f.database), f.store);
  t.after(() => memory.close());
  const writer = f.open({ taste, review: {
    resolveProject: () => f.project, evidence: () => undefined, candidates: () => [],
    duplicateLookup: project => memory.duplicateLookup(project),
  } });
  const proposal = draft("d");
  abortReceipt(f.db, proposal.requestId);
  assert.throws(() => writer["publishTaste"](proposal, f.project), /interrupted before receipt/);
  assert.equal(existsSync(join(f.root, `inbox/${proposal.proposalId}.json`)), true);
  f.db.exec("DROP TRIGGER hold_receipt");
  // A refresh with the same request ID must settle the already submitted write.
  assert.equal(writer["publishTaste"](proposal, f.project), "done");
  assert.equal(writer.overview().writeIntents.length, 0);
  const conflicting = draft("e", "不同标题");
  abortReceipt(f.db, conflicting.requestId);
  assert.throws(() => writer["publishTaste"](conflicting, f.project), /interrupted before receipt/);
  f.db.exec("DROP TRIGGER hold_receipt");
  const inboxPath = join(f.root, `inbox/${conflicting.proposalId}.json`);
  writeFileSync(inboxPath, "外部内容");
  assert.equal(writer["publishTaste"](conflicting, f.project), "review");
  assert.equal(writer.execute(actor, "keep-taste", `/api/memory/write-intents/${conflicting.requestId}/resolve`,
    { resolution: "keep_current" }).status, 200);
  assert.equal(writer["publishTaste"](conflicting, f.project), "skip");
  assert.equal(readFileSync(inboxPath, "utf8"), "外部内容");
  assert.equal(writer.overview().writeIntents.length, 0);
});

test("轨迹偏好即使开启自动审批和重复驳回也不进入审核队列", async t => {
  const f = fixture(t);
  const { taste, draft } = tasteFixture(f);
  const config = automaticDreamFixture(f);
  const memory = new MemoryService(effectiveMemoryConfig(readMemoryConfig({ root: f.root }, f.directory), f.database), f.store);
  t.after(() => memory.close());
  const writer = f.open({ taste, dreaming: { ...config.dreaming, autoDismissDuplicates: true },
    review: {
      ...config.review,
      duplicateLookup: project => memory.duplicateLookup(project),
      evidence: () => { throw new Error("轨迹偏好不应进入自动审核"); },
    },
  });
  const proposal = draft("f");
  assert.equal(writer["publishTaste"](proposal, f.project), "done");
  const duplicateContent = proposal.content.replace(`id: ${proposal.proposalId}`, "id: existing");
  assert.equal(writer.execute(actor, "duplicate", items,
    { path: projectPath, content: duplicateContent, expectedEtag: null }).status, 201);
  assert.ok(memory.duplicateLookup(f.project)(parseMemoryMarkdown(proposal.path, proposal.content)));
  assert.equal(writer["publishTaste"](draft("9"), f.project), "skip");
  assert.equal(writer.autoDismissDuplicatesEnabled, true);
  await writer["advanceDreamReview"](AbortSignal.timeout(1000));
  assert.equal(writer.decision(proposal.proposalId), undefined);
  assert.ok(writer.inbox(proposal.proposalId).items.length);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM memory_dream_reviews").get()?.n, 0);
});

test("Dreaming 自动批准默认关闭，校验审核项目子集与日配额", () => {
  const defaults = readMemoryConfig(undefined, process.cwd()).dreaming;
  assert.deepEqual(defaults.autoApproveProjectIds, []);
  assert.equal(defaults.autoApproveRevised, false);
  assert.equal(defaults.autoDismissDuplicates, false);
  assert.equal(defaults.autoApproveDailyLimit, 12);
  const read = (dreaming: Record<string, unknown>) => readMemoryConfig({ dreaming: { provider: "openai-compatible", ...dreaming } }, process.cwd()).dreaming;
  assert.throws(() => read({ autoApproveProjectIds: ["a"] }), /reviewProjectIds/);
  assert.throws(() => read({ autoApproveDailyLimit: 0 }), /autoApproveDailyLimit/);
  assert.throws(() => read({ autoApproveDailyLimit: 3.5 }), /autoApproveDailyLimit/);
  assert.throws(() => read({ autoApproveRevised: "true" }), /autoApproveRevised/);
  assert.throws(() => read({ autoDismissDuplicates: 1 }), /autoDismissDuplicates/);
  assert.deepEqual(read({ reviewProjectIds: ["a"], autoApproveProjectIds: ["a", "a"] }).autoApproveProjectIds, ["a"]);
  assert.deepEqual(read({ reviewProjectIds: ["*"] }).autoApproveProjectIds, []);
  assert.deepEqual(read({ reviewProjectIds: ["*"], autoApproveProjectIds: ["new-project"] }).autoApproveProjectIds, ["new-project"]);
  assert.throws(() => read({ reviewProjectIds: ["*"], autoApproveProjectIds: ["*"] }), /autoApproveProjectIds/);
});

function seededDreamReview(f: ReturnType<typeof fixture>, id: string, projectIds: string[], {
  title = "稳定的项目事实", legacy = false, revise, recommendation = "approve", expectedTargetEtag = null,
}: { title?: string; legacy?: boolean; revise?: (content: string) => string; recommendation?: "approve" | "defer";
  expectedTargetEtag?: string | null;
} = {}) {
  const { root, identity, db, project } = f;
  const path = `projects/${project.key}/facts/${id}.md`;
  const refs = projectIds.map(projectId => `wr://${identity.workstationUuid}/result/${projectId}#chars=0-2`);
  const content = record(id, refs[0]).replace("evidence_refs:\n  - " + JSON.stringify(refs[0]),
    "evidence_refs: " + JSON.stringify(refs)).replace("# 项目事实", "# " + title);
  const proposal = JSON.stringify({ proposalId: id, sourceWorkstationUuid: identity.workstationUuid, path, content,
    evidenceRefs: refs, expectedTargetEtag, createdAt: new Date().toISOString() });
  mkdirSync(join(root, "inbox"), { recursive: true });
  writeFileSync(join(root, "inbox", `${id}.json`), proposal);
  const review = { status: "ready", recommendation: revise ? "revise" : recommendation, reason: "原审核建议", createdAt: new Date().toISOString(),
    ...(revise ? { suggestedContent: revise(content) } : {}),
    ...(legacy ? {} : { riskTier: "low" }), citations: [{ claim: title, ref: refs[0] }], related: [], compared: [] };
  const etag = bytesHash(proposal);
  db.prepare("INSERT INTO memory_dream_reviews VALUES (?, ?, ?, 'old-model', ?)").run(identity.workstationUuid, id, etag, JSON.stringify(review));
  return { id, path, etag, requestId: `auto:${id}:${etag.slice(0, 16)}`, review };
}

function automaticDreamFixture(f: ReturnType<typeof fixture>) {
  return {
    dreaming: { ...f.baseOptions.dreaming, enabled: true, idleMinutes: 0.001, model: "new-model",
      reviewProjectIds: ["project", "foreign"], autoApproveProjectIds: ["project"], autoApproveDailyLimit: 1 },
    review: {
      resolveProject: () => f.project,
      evidence: (ref: string) => ({ text: "可回读证据", projectId: ref.includes("/result/foreign#") ? "foreign" : "project",
        projectName: "示例项目" }),
      candidates: () => [],
    },
  };
}

test("审核只核对本机普通待审提案，并在单轮复用来源项目身份", async t => {
  const f = fixture(t);
  const config = automaticDreamFixture(f);
  let resolutions = 0;
  let verifications = 0;
  let authorized = true;
  const resolveProject = (_refs: string[], _key: string, cache: Map<string, typeof f.project | undefined>) => {
    resolutions++;
    if (!cache.has("project")) {
      verifications++;
      cache.set("project", authorized ? f.project : undefined);
    }
    return cache.get("project");
  };
  const writer = f.open({ ...config, dreaming: { ...config.dreaming, autoApproveProjectIds: [] },
    review: { ...config.review, resolveProject },
  });
  await writer["advanceDreamReview"](t.signal);
  assert.deepEqual(writer.inbox().items, []);
  assert.equal(verifications, 0);

  const { draft } = tasteFixture(f);
  const taste = draft("a");
  mkdirSync(join(f.root, "inbox"), { recursive: true });
  writeFileSync(join(f.root, "inbox", `${taste.proposalId}.json`), JSON.stringify({ ...taste, expectedTargetEtag: null }));
  const foreign = seededDreamReview(f, "review-foreign-machine", ["project"]);
  const foreignPath = join(f.root, "inbox", `${foreign.id}.json`);
  const foreignProposal = JSON.parse(readFileSync(foreignPath, "utf8"));
  foreignProposal.sourceWorkstationUuid = "12a56789-1234-4678-9012-345678901234";
  writeFileSync(foreignPath, JSON.stringify(foreignProposal));
  const decided = seededDreamReview(f, "review-decided", ["project"]);
  f.db.prepare("INSERT INTO memory_inbox_decisions VALUES (?, 'reject', ?, ?, ?)").run(
    decided.id, actor, "reviewed-request", new Date().toISOString());
  await writer["advanceDreamReview"](t.signal);
  const inactive = writer.inbox().items;
  assert.equal(inactive.length, 3);
  assert.equal(resolutions, 0);
  assert.equal(verifications, 0);
  for (const id of ["review-one", "review-two"]) seededDreamReview(f, id, ["project"]);
  const listed = writer.inbox().items.filter(item => ["review-one", "review-two"].includes(item.proposalId));
  assert.equal(listed.length, 2);
  assert.equal(resolutions, 2);
  assert.equal(verifications, 1);
  assert.ok(listed.every(item => item.review?.status === "ready" && item.review.recommendation === "approve"));
  await writer["advanceDreamReview"](t.signal);
  assert.equal(verifications, 1, "已有审核建议，不重复进行身份核对");
  authorized = false;
  const denied = writer.inbox().items.filter(item => ["review-one", "review-two"].includes(item.proposalId));
  assert.ok(denied.every(item => item.review?.status === "ready" && item.review.recommendation === "check"));
  assert.equal(verifications, 2, "下一次请求不继承项目身份缓存");
  assert.equal(writer.decision("review-one"), undefined);
});

async function waitForDreamReview(writer: MemoryWriteService, signal: AbortSignal) {
  while (writer.overview().dreaming.running) await sleep(5, undefined, { signal });
}

test("Dreaming 自动准入沿用人审的四条对照，已有第五条相关记忆不阻塞", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.UTC(2026, 11, 5) });
  const f = fixture(t);
  const { root, db, open, directory, database, store, project } = f;
  const memory = new MemoryService(effectiveMemoryConfig(readMemoryConfig({ root }, directory), database), store);
  t.after(() => memory.close());
  const config = automaticDreamFixture(f);
  const writer = open({ ...config, review: { ...config.review,
    candidates: (scope, proposal, relatedOnly) => memory.reviewCandidates(scope, proposal, relatedOnly) } });

  // All five records match the same evidence terms. The stored review only saw the first four.
  for (let index = 1; index <= 5; index++) {
    const id = `previous-${index}`;
    const path = `projects/${project.key}/facts/${id}.md`;
    assert.equal(writer.execute(actor, id, items, { path, expectedEtag: null,
      content: record(id).replace("保存已有证据。", `保存已有证据。条目 ${index} 只涉及本模块。`) }).status, 201);
  }
  const candidate = seededDreamReview(f, "reviewed-four", ["project"]);
  const [pending] = writer.inbox(candidate.id).items;
  const proposal = parseMemoryMarkdown(pending.path, pending.content);
  const compared = memory.reviewCandidates(project, proposal).map(({ id, title, path, etag }) => ({ id, title, path, etag }));
  assert.equal(compared.length, 4);
  db.prepare("UPDATE memory_dream_reviews SET result = ? WHERE proposal_id = ?")
    .run(JSON.stringify({ ...candidate.review, compared }), candidate.id);

  writer.start();
  t.mock.timers.tick(1_000);
  await waitForDreamReview(writer, t.signal);
  assert.equal(writer.decision(candidate.id)?.decision, "approve");
});

for (const reason of ["符号链接", "无读取权限"]) {
  test(`Dreaming 自动准入遇到旧对照${reason}时留箱并继续处理后续 ready 提案`, {
    timeout: 5_000, skip: reason === "无读取权限" && (process.platform === "win32" || process.getuid?.() === 0),
  }, async t => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.UTC(2026, 11, 5) });
    const f = fixture(t);
    const { root, db, open, project } = f;
    const writer = open(automaticDreamFixture(f));
    writer.execute(actor, "register", items, { path: projectPath, expectedEtag: null, content: record("registered") });
    const first = seededDreamReview(f, "a-old-comparison", ["project"]);
    const second = seededDreamReview(f, "b-safe", ["project"]);
    const unsafePath = `projects/${project.key}/facts/old-comparison.md`;
    const filename = join(root, unsafePath);
    const original = record("old-comparison");
    if (reason === "符号链接") {
      symlinkSync(join(root, projectPath), filename);
    } else {
      writeFileSync(filename, original);
      chmodSync(filename, 0o000);
      assert.throws(() => readFileSync(filename), { code: "EACCES" });
    }
    db.prepare("UPDATE memory_dream_reviews SET result = ? WHERE proposal_id = ?").run(JSON.stringify({ ...first.review,
      compared: [{ id: "old-comparison", title: "此前已对照", path: unsafePath, etag: bytesHash(original) }],
    }), first.id);

    writer.start();
    t.mock.timers.tick(1_000);
    await waitForDreamReview(writer, t.signal);
    assert.equal(writer.inbox(first.id).items.length, 1);
    assert.equal(existsSync(join(root, first.path)), false);
    assert.equal(writer.decision(second.id)?.decision, "approve");
  });
}

test("Dreaming 自动准入跳过持久冲突，配额满留箱且跨日继续", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.UTC(2026, 11, 5, 23, 57) });
  const f = fixture(t);
  const { root, db, open } = f;
  const config = automaticDreamFixture(f);
  let writer = open(config);
  writer.execute(actor, "register", items, { path: projectPath, expectedEtag: null, content: record("registered") });
  const a = seededDreamReview(f, "a-conflicted", ["project"]);
  const b = seededDreamReview(f, "b-eligible", ["project"]);
  const c = seededDreamReview(f, "c-waiting", ["project"]);
  writeFileSync(join(root, a.path), "外部文件");

  writer.start();
  t.mock.timers.tick(1_000);
  await waitForDreamReview(writer, t.signal);
  assert.equal(file(root, a.path), "外部文件");
  assert.equal(writer.decision(a.id), undefined);
  assert.equal(db.prepare("SELECT status FROM command_receipts WHERE actor = 'dream-auto' AND request_id = ?").get(a.requestId)?.status, 409);
  assert.equal(writer.decision(b.id)?.decision, "approve");
  assert.match(file(root, b.path), /admitted_model: old-model/);
  assert.equal(writer.recentAutoAdmissions()[0]?.reviewReason, "原审核建议");

  t.mock.timers.tick(60_000);
  await waitForDreamReview(writer, t.signal);
  assert.equal(writer.decision(c.id), undefined);
  assert.equal(db.prepare("SELECT 1 FROM command_receipts WHERE actor = 'dream-auto' AND request_id = ?").get(c.requestId), undefined);
  assert.equal(db.prepare("SELECT 1 FROM memory_write_intents WHERE actor = 'dream-auto' AND request_id = ?").get(c.requestId), undefined);

  await writer.close();
  writer = open(config);
  writer.start();
  t.mock.timers.tick(120_000);
  await waitForDreamReview(writer, t.signal);
  assert.equal(writer.decision(a.id), undefined);
  assert.equal(writer.decision(c.id)?.decision, "approve");
});

test("Dreaming 自动准入拦截共享键的未授权和混合证据，以及模型错误标低的高风险内容", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.UTC(2026, 11, 5) });
  const f = fixture(t);
  const { root, open, db } = f;
  const writer = open(automaticDreamFixture(f));
  writer.execute(actor, "register", items, { path: projectPath, expectedEtag: null, content: record("registered") });
  const foreign = seededDreamReview(f, "a-foreign", ["foreign"]);
  const mixed = seededDreamReview(f, "b-mixed", ["project", "foreign"]);
  const sensitive = seededDreamReview(f, "c-sensitive", ["project"], { title: "生产验收通过" });
  const safe = seededDreamReview(f, "d-safe", ["project"]);
  writer.start();
  t.mock.timers.tick(1_000);
  await waitForDreamReview(writer, t.signal);
  for (const candidate of [foreign, mixed, sensitive]) {
    assert.equal(existsSync(join(root, candidate.path)), false);
    assert.equal(writer.inbox(candidate.id).items.length, 1);
  }
  const original = parseMemoryMarkdown(safe.path, file(root, safe.path));
  assert.equal(original.trust, "tool_output");
  assert.equal(original.confidence, 0.65);
  assert.match(original.content, /admitted_by: auto_review/);
  const edit = writer.execute(actor, "edit-auto", items, { path: safe.path, expectedEtag: original.etag,
    content: original.content.replace("tool_output", "user_explicit").replace("admitted_by: auto_review\n", "")
      .replace("0.65", "1").replace(`id: ${safe.id}`, "id: renamed").replace("kind: fact", "kind: decision") });
  assert.equal(edit.status, 200);
  const edited = parseMemoryMarkdown(safe.path, file(root, safe.path));
  assert.equal(edited.trust, "tool_output");
  assert.equal(edited.confidence, 0.65);
  assert.match(edited.content, /admitted_by: auto_review/);
  assert.equal(edited.id, safe.id);
  assert.equal(edited.kind, "decision");
  assert.equal(writer.recentAutoAdmissions()[0]?.id, safe.id);
  assert.equal(writer.recentAutoAdmissions()[0]?.kind, "decision");
  db.prepare("UPDATE memory_inbox_decisions SET decision = 'abandoned' WHERE proposal_id = ?").run(safe.id);
  assert.equal(writer.recentAutoAdmissions().length, 0);
  db.prepare(`UPDATE command_receipts SET body = json_set(body, '$.autoAdmissionRetained', json('true'))
    WHERE actor = 'dream-auto' AND request_id = ?`).run(safe.requestId);
  assert.equal(writer.recentAutoAdmissions()[0]?.id, safe.id);
  assert.equal(writer.execute(actor, "endorse-auto", items, { path: safe.path, expectedEtag: edited.etag,
    content: edited.content, endorseAutoAdmission: true }).status, 200);
  const endorsed = parseMemoryMarkdown(safe.path, file(root, safe.path));
  assert.equal(endorsed.trust, "user_explicit");
  assert.equal(endorsed.confidence, 1);
  assert.doesNotMatch(endorsed.content, /admitted_by:/);
  assert.match(endorsed.content, /admitted_model: old-model/);
});

test("自动批准仅在同次证据核验中复用项目身份，锁内重新核对", async t => {
  const f = fixture(t);
  const config = automaticDreamFixture(f);
  let checks = 0;
  const writer = f.open({ ...config, review: { ...config.review,
    evidence: (ref, project, _allowed, cache) => {
      assert.ok(cache);
      if (!cache.has("project")) {
        checks++;
        cache.set("project", checks === 1 ? project : undefined);
      }
      return cache.get("project") && config.review.evidence(ref);
    },
  } });
  writer.execute(actor, "register", items, { path: projectPath, expectedEtag: null, content: record("registered") });
  const candidate = seededDreamReview(f, "recheck", ["first", "second"]);
  await writer["advanceDreamReview"](t.signal);
  assert.equal(checks, 2);
  assert.equal(writer.decision(candidate.id), undefined);
  assert.equal(writer.inboxCount(), 1);
});

test("Dreaming 准入多份已授权项目证据时保留共享作用域，不误标首个项目归属", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.UTC(2026, 11, 5) });
  const f = fixture(t);
  const { open, project } = f;
  const config = automaticDreamFixture(f);
  config.dreaming.autoApproveProjectIds = ["project", "foreign"];
  const writer = open(config);
  writer.execute(actor, "register", items, { path: projectPath, expectedEtag: null, content: record("registered") });
  const candidate = seededDreamReview(f, "mixed", ["project", "foreign"]);
  writer.start();
  t.mock.timers.tick(1_000);
  await waitForDreamReview(writer, t.signal);
  assert.equal(writer.decision(candidate.id)?.decision, "approve");
  const [recent] = writer.recentAutoAdmissions();
  assert.equal(recent?.scope, `project:${project.key}`);
  assert.equal(Object.hasOwn(recent, "projectId"), false);
  assert.equal(Object.hasOwn(recent, "projectName"), false);
});

test("Dreaming 旧版 ready 失败保留人工建议，新的审核补齐风险后才自动结算", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.UTC(2026, 11, 5) });
  const f = fixture(t);
  const { root, open } = f;
  const reviewed: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks).toString());
    const { title } = JSON.parse(messages[1].content).proposal;
    reviewed.push(title);
    if (title === "需要保留人工建议") {
      response.writeHead(422).end();
      return;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      recommendation: "approve", riskTier: "low", reason: "新版通过", citations: [{ claim: "可长期复用", evidence: 1 }],
    }) } }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const config = automaticDreamFixture(f);
  config.dreaming.baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const writer = open(config);
  writer.execute(actor, "register", items, { path: projectPath, expectedEtag: null, content: record("registered") });
  const bad = seededDreamReview(f, "a-legacy-bad", ["project"], { title: "需要保留人工建议", legacy: true });
  const good = seededDreamReview(f, "b-legacy-good", ["project"], { title: "补齐风险分级", legacy: true });
  writer.start();
  t.mock.timers.tick(1_000);
  await waitForDreamReview(writer, t.signal);
  assert.deepEqual(writer.inbox(bad.id).items[0]?.review, bad.review);
  assert.equal(writer.decision(good.id), undefined);

  t.mock.timers.tick(60_000);
  await waitForDreamReview(writer, t.signal);
  assert.equal(writer.inbox(good.id).items[0]?.review?.status, "ready");
  assert.equal(writer.decision(good.id), undefined);

  t.mock.timers.tick(60_000);
  await waitForDreamReview(writer, t.signal);
  assert.equal(writer.decision(good.id)?.decision, "approve");
  assert.match(file(root, good.path), /admitted_model: new-model/);
  assert.equal(writer.decision(bad.id), undefined);
  assert.deepEqual(reviewed, ["需要保留人工建议", "补齐风险分级"]);
});

test("Dreaming 修订稿二审只请求一次，保留初审并按二审模型和理由入库", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.UTC(2026, 11, 5) });
  const f = fixture(t);
  const { root, db, open } = f;
  const requests: { title: string; model: string }[] = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages, model } = JSON.parse(Buffer.concat(chunks).toString());
    const { proposal, evidence } = JSON.parse(messages[1].content);
    requests.push({ title: proposal.title, model });
    if (evidence.length !== 1 || evidence[0].text !== "可回读证据") {
      response.writeHead(400).end();
      return;
    }
    if (proposal.title === "二审暂时不可用") {
      response.writeHead(503).end();
      return;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      recommendation: proposal.title === "模型复审搁置" ? "defer" : "approve",
      riskTier: proposal.title === "模型复审标高" ? "high" : "low",
      reason: "二审实际理由", citations: [{ claim: "可长期复用", evidence: 1 }],
    }) } }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const config = automaticDreamFixture(f);
  config.dreaming.baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const revise = (title: string) => (content: string) => content.replace("# 稳定的项目事实", `# ${title}`);
  let writer = open(config);
  writer.execute(actor, "register", items, { path: projectPath, expectedEtag: null, content: record("registered") });
  const foreign = seededDreamReview(f, "a-foreign", ["project", "foreign"], { revise: revise("不许发送给二审") });
  const tampered = seededDreamReview(f, "b-tampered", ["project"], {
    revise: content => revise("已篡改标签")(content).replace("status: active", "status: active\ntags: [unexpected]"),
  });
  const failed = seededDreamReview(f, "c-failed", ["project"], { revise: revise("二审暂时不可用") });
  const high = seededDreamReview(f, "d-high", ["project"], { revise: revise("模型复审标高") });
  const deferred = seededDreamReview(f, "e-deferred", ["project"], { revise: revise("模型复审搁置") });
  const allowed = seededDreamReview(f, "f-allowed", ["project"], { revise: revise("修订后可长期复用") });
  writer.start();
  const advance = async (time = 60_000) => {
    t.mock.timers.tick(time);
    await waitForDreamReview(writer, t.signal);
  };
  await advance(1_000);
  assert.deepEqual(requests, []);
  assert.deepEqual(writer.inbox(allowed.id).items[0]?.review, allowed.review);

  await writer.close();
  writer = open({ ...config, dreaming: { ...config.dreaming, autoApproveRevised: true } });
  writer.start();
  await advance(1_000);
  await advance();
  await advance();
  await advance();
  assert.deepEqual(requests, ["二审暂时不可用", "模型复审标高", "模型复审搁置", "修订后可长期复用"]
    .map(title => ({ title, model: "new-model" })));
  for (const candidate of [foreign, tampered, failed, high, deferred, allowed]) {
    assert.deepEqual(writer.inbox(candidate.id).items[0]?.review, candidate.review);
    assert.equal(writer.decision(candidate.id), undefined);
  }

  await writer.close();
  writer = open({ ...config, dreaming: { ...config.dreaming, model: "after-restart", autoApproveRevised: true } });
  writer.start();
  await advance(1_000);
  assert.equal(writer.decision(allowed.id)?.decision, "approve");
  const stored = parseMemoryMarkdown(allowed.path, file(root, allowed.path));
  assert.equal(stored.title, "修订后可长期复用");
  assert.equal(stored.admittedModel, "new-model");
  assert.equal(stored.confidence, 0.65);
  assert.equal(stored.trust, "tool_output");
  assert.equal(writer.recentAutoAdmissions()[0]?.reviewReason, "二审实际理由");
  assert.equal(db.prepare("SELECT model FROM memory_dream_reviews WHERE proposal_id = ?").get(allowed.id)?.model, "old-model");
  await advance();
  assert.equal(requests.length, 4);
});

test("Dreaming 重复清理仅驳回已授权的有效重复提案，已有更新和未授权保留，配额用满仍执行", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.UTC(2026, 11, 5) });
  const f = fixture(t);
  const { root, db, open, directory, database, store } = f;
  const config = automaticDreamFixture(f);
  const memory = new MemoryService(effectiveMemoryConfig(readMemoryConfig({ root }, directory), database), store);
  t.after(() => memory.close());
  let scans = 0;
  const examinedEvidence: string[] = [];
  const review = { ...config.review, evidence: (ref: string) => {
    examinedEvidence.push(ref);
    return config.review.evidence(ref);
  }, duplicateLookup: (project: typeof f.project) => {
    scans++;
    return memory.duplicateLookup(project);
  } };
  let writer = open({ ...config, review });
  const base = record("anchor");
  assert.equal(writer.execute(actor, "register", items, { path: projectPath, expectedEtag: null, content: base }).status, 201);
  // Human-managed notes can exceed the Inbox size limit. Trailing whitespace leaves deterministic content equal.
  const anchor = base + " ".repeat(264 * 1024);
  writeFileSync(join(root, projectPath), anchor);
  const stalePath = `projects/${f.project.key}/facts/stale.md`;
  assert.equal(writer.execute(actor, "old-anchor", items, { path: stalePath, expectedEtag: null,
    content: record("expired").replace("# 项目事实", "# 已过有效期").replace("status: active", "status: active\nvalid_until: 2026-12-04T00:00:00.000Z") }).status, 201);
  const fill = seededDreamReview(f, "fill-quota", ["project"], { title: "另外一条事实" });
  const wrongText = seededDreamReview(f, "a-different", ["project"], { title: "相似但不同", recommendation: "defer" });
  const inactive = seededDreamReview(f, "b-stale", ["project"], { title: "已过有效期", recommendation: "defer" });
  const unauthorized = seededDreamReview(f, "c-foreign", ["project", "foreign"], { title: "项目事实", recommendation: "defer" });
  const update = seededDreamReview(f, "d-update", ["project"], { title: "项目事实", recommendation: "defer",
    expectedTargetEtag: bytesHash(anchor) });
  const duplicate = seededDreamReview(f, "e-duplicate", ["project"], { title: "项目事实", recommendation: "defer" });
  writer.start();
  t.mock.timers.tick(1_000);
  await waitForDreamReview(writer, t.signal);
  assert.equal(writer.decision(fill.id)?.decision, "approve");
  assert.equal(writer.autoDismissDuplicatesEnabled, false);
  assert.equal(writer.decision(duplicate.id), undefined);
  assert.equal(scans, 0);

  await writer.close();
  examinedEvidence.length = 0;
  writer = open({ ...config, review, dreaming: { ...config.dreaming, autoDismissDuplicates: true } });
  writer.start();
  t.mock.timers.tick(1_000);
  await waitForDreamReview(writer, t.signal);
  assert.equal(scans, 1);
  assert.deepEqual(examinedEvidence, [unauthorized.review.citations[0].ref,
    `wr://${f.identity.workstationUuid}/result/foreign#chars=0-2`, duplicate.review.citations[0].ref]);
  assert.equal(writer.autoDismissDuplicatesEnabled, true);
  assert.equal(writer.autoDismissedDuplicatesCount(), 1);
  assert.equal(writer.decision(duplicate.id)?.decision, "reject");
  assert.equal(writer.inbox(duplicate.id).items.length, 0);
  assert.equal(file(root, projectPath), anchor);
  assert.equal(existsSync(join(root, duplicate.path)), false);
  assert.deepEqual(db.prepare("SELECT request_id FROM memory_auto_approve_quota").all().map(row => row.request_id), [fill.requestId]);
  for (const candidate of [wrongText, inactive, unauthorized, update]) {
    assert.equal(writer.inbox(candidate.id).items.length, 1);
    assert.equal(writer.decision(candidate.id), undefined);
  }
});

for (const changed of ["对照已到期", "项目身份已变化", "对照不可读取", "原提案与对照均不可读取"]) {
  const inaccessible = changed.endsWith("不可读取");
  test(`Dreaming 恢复重复驳回时${changed}，保留原提案且不计入清理`, {
    timeout: 5_000, skip: inaccessible && (process.platform === "win32" || process.getuid?.() === 0),
  }, async t => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.UTC(2026, 11, 5) });
    const f = fixture(t);
    const { root, db, open, directory, database, store } = f;
    const config = automaticDreamFixture(f);
    config.dreaming.autoDismissDuplicates = true;
    const memory = new MemoryService(effectiveMemoryConfig(readMemoryConfig({ root }, directory), database), store);
    t.after(() => memory.close());
    const errors: unknown[] = [];
    const options = { ...config, onError: (error: unknown) => errors.push(error),
      review: { ...config.review, duplicateLookup: (project: typeof f.project) => memory.duplicateLookup(project) } };
    let writer = open(options);
    const anchor = record("anchor").replace("status: active", "status: active\nvalid_until: 2026-12-05T00:01:00.000Z");
    assert.equal(writer.execute(actor, "register", items, { path: projectPath, expectedEtag: null, content: anchor }).status, 201);
    const duplicate = seededDreamReview(f, "duplicate", ["project"], { title: "项目事实", recommendation: "defer" });
    db.exec(`CREATE TRIGGER hold_duplicate BEFORE UPDATE OF state ON memory_write_intents
      WHEN NEW.request_id = '${duplicate.requestId}' AND NEW.state = 'applying'
      BEGIN SELECT RAISE(ABORT, 'interrupted before removal'); END;`);
    writer.start();
    t.mock.timers.tick(1_000);
    await waitForDreamReview(writer, t.signal);
    assert.equal(db.prepare("SELECT state FROM memory_write_intents WHERE request_id = ?").get(duplicate.requestId)?.state, "pending");
    assert.equal(errors.length, 1);

    await writer.close();
    db.exec("DROP TRIGGER hold_duplicate");
    const inboxFilename = join(root, "inbox", `${duplicate.id}.json`);
    const anchorFilename = join(root, projectPath);
    const inboxInaccessible = changed === "原提案与对照均不可读取";
    if (changed === "项目身份已变化") {
      // Persisted crash boundary after the state transition, before the guarded Inbox removal.
      db.prepare("UPDATE memory_write_intents SET state = 'applying' WHERE request_id = ?").run(duplicate.requestId);
      writeFileSync(join(root, "projects", f.project.key, "project.meta.json"), "{}");
    } else if (inaccessible) {
      chmodSync(anchorFilename, 0o000);
      assert.throws(() => readFileSync(anchorFilename), { code: "EACCES" });
      if (inboxInaccessible) {
        chmodSync(inboxFilename, 0o000);
        assert.throws(() => readFileSync(inboxFilename), { code: "EACCES" });
      }
    } else {
      t.mock.timers.tick(60_000);
    }
    writer = open(options);
    writer.start();
    assert.equal(db.prepare("SELECT state FROM memory_write_intents WHERE request_id = ?").get(duplicate.requestId)?.state,
      inboxInaccessible ? "pending" : "conflict");
    assert.equal(db.prepare("SELECT count(*) AS count FROM memory_write_resources WHERE request_id = ?")
      .get(duplicate.requestId)?.count, inboxInaccessible ? 3 : 0);
    assert.deepEqual(errors.map(error => (error as NodeJS.ErrnoException).code),
      inboxInaccessible ? ["ERR_SQLITE_ERROR", "EACCES"] : ["ERR_SQLITE_ERROR"]);
    if (inboxInaccessible) chmodSync(inboxFilename, 0o600);
    if (inaccessible) chmodSync(anchorFilename, 0o600);
    assert.equal(writer.autoDismissedDuplicatesCount(), 0);
    assert.equal(writer.inbox(duplicate.id).items.length, 1);
    assert.equal(file(root, projectPath), anchor);
  });
}

for (const removal of ["外部移走", "后台已移除", "人工结清缺少凭据"]) {
  test(`Dreaming 重复驳回恢复核验私有移除凭据：${removal}`, { timeout: 5_000 }, async t => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.UTC(2026, 11, 5) });
    const f = fixture(t);
    const { root, db, open, directory, database, store } = f;
    const config = automaticDreamFixture(f);
    config.dreaming.autoDismissDuplicates = true;
    const memory = new MemoryService(effectiveMemoryConfig(readMemoryConfig({ root }, directory), database), store);
    t.after(() => memory.close());
    const errors: unknown[] = [];
    const options = { ...config, onError: (error: unknown) => errors.push(error),
      review: { ...config.review, duplicateLookup: (project: typeof f.project) => memory.duplicateLookup(project) } };
    let writer = open(options);
    assert.equal(writer.execute(actor, "register", items, { path: projectPath, expectedEtag: null, content: record("anchor") }).status, 201);
    const duplicate = seededDreamReview(f, "duplicate", ["project"], { title: "项目事实", recommendation: "defer" });
    assert.equal(writer.inboxDecisionRevision(), 0);
    const automatic = removal === "后台已移除";
    const inboxFilename = join(root, "inbox", `${duplicate.id}.json`);
    const proofFilename = join(root, ".windrose-local", "inbox-removals", `${duplicate.id}.${duplicate.etag.slice(0, 16)}.json`);
    const movedFilename = join(directory, "moved-proposal.json");
    if (automatic) {
      abortReceipt(db, duplicate.requestId);
    } else {
      db.exec(`CREATE TRIGGER hold_receipt BEFORE UPDATE OF state ON memory_write_intents
        WHEN NEW.request_id = '${duplicate.requestId}' AND NEW.state = 'applying'
        BEGIN SELECT RAISE(ABORT, 'interrupted before removal'); END;`);
    }
    writer.start();
    t.mock.timers.tick(1_000);
    await waitForDreamReview(writer, t.signal);
    assert.equal(errors.length, 1);
    assert.equal(writer.inboxDecisionRevision(), 0);
    assert.equal(existsSync(inboxFilename), !automatic);
    assert.equal(existsSync(proofFilename), automatic);
    if (automatic) assert.equal(bytesHash(readFileSync(proofFilename, "utf8")), duplicate.etag);
    assert.equal(db.prepare("SELECT state FROM memory_write_intents WHERE request_id = ?").get(duplicate.requestId)?.state,
      automatic ? "applying" : "pending");
    await writer.close();
    db.exec("DROP TRIGGER hold_receipt");
    if (!automatic) {
      renameSync(inboxFilename, movedFilename);
      // Restore the durable state after the transition and before the first removal action.
      db.prepare("UPDATE memory_write_intents SET state = ? WHERE request_id = ?")
        .run(removal === "外部移走" ? "applying" : "needs_review", duplicate.requestId);
    }
    writeFileSync(join(root, projectPath), record("anchor").replace("# 项目事实", "# 对照后来已改变"));

    writer = open(options);
    writer.start({ dream: false });
    if (removal === "人工结清缺少凭据") {
      const resolve = `/api/memory/write-intents/${duplicate.requestId}/resolve`;
      assert.throws(() => writer.execute(actor, "applied", resolve, { originalActor: "dream-auto", resolution: "applied" }),
        blocked("MEMORY_INTENT_NOT_APPLIED"));
      assert.equal(writer.decision(duplicate.id), undefined);
      assert.equal(writer.execute(actor, "keep", resolve, { originalActor: "dream-auto", resolution: "keep_current" }).status, 200);
      assert.equal(writer.decision(duplicate.id), undefined);
      assert.equal(writer.autoDismissedDuplicatesCount(), 0);
      return;
    }
    assert.equal(db.prepare("SELECT state FROM memory_write_intents WHERE request_id = ?").get(duplicate.requestId)?.state,
      automatic ? "completed" : "conflict");
    assert.equal(db.prepare("SELECT count(*) AS count FROM memory_write_resources WHERE request_id = ?")
      .get(duplicate.requestId)?.count, 0);
    assert.equal(writer.autoDismissedDuplicatesCount(), automatic ? 1 : 0);
    assert.equal(writer.inboxDecisionRevision(), automatic ? 1 : 0);
    if (automatic) {
      assert.equal(writer.decision(duplicate.id)?.decision, "reject");
      assert.equal(existsSync(proofFilename), false);
      await writer.close();
      writer = open(options);
      writer.start({ dream: false });
      assert.equal(writer.autoDismissedDuplicatesCount(), 1);
      assert.equal(writer.inboxDecisionRevision(), 1);
    } else {
      renameSync(movedFilename, inboxFilename);
      assert.equal(writer.inbox(duplicate.id).items[0]?.decision, undefined);
      const result = writer.execute(actor, "reject-manually", `/api/memory/inbox/${duplicate.id}/decide`,
        { decision: "reject", expectedProposalEtag: duplicate.etag });
      assert.equal(result.status, 200);
      assert.equal(writer.decision(duplicate.id)?.decision, "reject");
      assert.equal(writer.inboxDecisionRevision(), 1);
      assert.equal(writer.autoDismissedDuplicatesCount(), 0);
    }
  });
}

function duplicateRemovalScenario(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.UTC(2026, 11, 5) });
  const f = fixture(t);
  const { root, directory, database, store, db } = f;
  const config = automaticDreamFixture(f);
  config.dreaming.autoDismissDuplicates = true;
  const memory = new MemoryService(effectiveMemoryConfig(readMemoryConfig({ root }, directory), database), store);
  t.after(() => memory.close());
  const errors: unknown[] = [];
  const open = () => f.open({ ...config, onError: (error: unknown) => errors.push(error),
    review: { ...config.review, duplicateLookup: project => memory.duplicateLookup(project) } });
  const writer = open();
  assert.equal(writer.execute(actor, "register", items, { path: projectPath, expectedEtag: null, content: record("anchor") }).status, 201);
  const proposal = seededDreamReview(f, "duplicate", ["project"], { title: "项目事实", recommendation: "defer" });
  const inbox = join(root, "inbox", `${proposal.id}.json`);
  const contents = readFileSync(inbox, "utf8");
  const proofPath = `.windrose-local/inbox-removals/${proposal.id}.${proposal.etag.slice(0, 16)}.json`;
  const proof = join(root, proofPath);
  const state = () => db.prepare("SELECT state FROM memory_write_intents WHERE actor = 'dream-auto' AND request_id = ?")
    .get(proposal.requestId)?.state;
  const start = async () => {
    writer.start();
    t.mock.timers.tick(1_000);
    await waitForDreamReview(writer, t.signal);
  };
  const replace = () => writeFileSync(inbox, contents.replace("保存已有证据。", "替代版本仍须审核。"));
  return { ...f, open, writer, errors, proposal, inbox, proof, contents, proofPath, state, start, replace };
}

function interceptDirectorySync(t: TestContext, directory: string, intercept: () => void) {
  const { openSync, fsyncSync } = fs;
  const paths = new Map<number, fs.PathLike>();
  const open = t.mock.method(fs, "openSync", (path: fs.PathLike, flags: string | number, mode?: fs.Mode) => {
    const descriptor = openSync(path, flags, mode);
    paths.set(descriptor, path);
    return descriptor;
  });
  const sync = t.mock.method(fs, "fsyncSync", (descriptor: number) => {
    if (String(paths.get(descriptor)).endsWith(directory)) intercept();
    fsyncSync(descriptor);
  });
  syncBuiltinESMExports();
  return () => {
    open.mock.restore();
    sync.mock.restore();
    syncBuiltinESMExports();
  };
}

for (const boundary of ["凭据父目录", "移动后私有目录"]) {
  test(`Dreaming ${boundary}同步故障留待恢复，成功后只记一次`, { skip: process.platform === "win32" }, async t => {
    const f = duplicateRemovalScenario(t);
    const beforeMove = boundary === "凭据父目录";
    const syncPath = beforeMove ? "/.windrose-local" : "/.windrose-local/inbox-removals";
    let failures = 0;
    const restore = interceptDirectorySync(t, syncPath, () => {
      failures++;
      throw Object.assign(new Error("目录同步中断"), { code: "EIO" });
    });
    try { await f.start(); }
    finally { restore(); }
    assert.equal(failures, 1);
    assert.equal(f.state(), "applying");
    assert.equal(f.writer.autoDismissedDuplicatesCount(), 0);
    assert.equal(existsSync(f.inbox), beforeMove);
    assert.equal(existsSync(f.proof), !beforeMove);
    await f.writer.close();
    if (!beforeMove) {
      writeFileSync(join(f.root, projectPath), record("anchor").replace("# 项目事实", "# 对照已经变化"));
    }
    const recovered = f.open();
    if (beforeMove) {
      // Still retry the parent sync even though the failed attempt already created the directory.
      const failAgain = interceptDirectorySync(t, syncPath, () => {
        failures++;
        throw Object.assign(new Error("父目录再次无法同步"), { code: "EIO" });
      });
      try { recovered.start({ dream: false }); }
      finally { failAgain(); }
      assert.equal(failures, 2);
      assert.equal(f.state(), "applying");
      assert.equal(existsSync(f.inbox), true);
      t.mock.timers.tick(30_000);
    } else {
      recovered.start({ dream: false });
    }
    assert.equal(f.state(), "completed");
    assert.equal(recovered.autoDismissedDuplicatesCount(), 1);
    assert.equal(existsSync(f.inbox), false);
    assert.equal(existsSync(f.proof), false);
  });
}

for (const reinstate of [true, false]) {
  test(`Dreaming 同步时 Inbox 重现，人工保持现状${reinstate ? "保留两份" : "确认已完成移除"}`, {
    skip: process.platform === "win32",
  }, async t => {
    const f = duplicateRemovalScenario(t);
    const restore = interceptDirectorySync(t, "/.windrose-local/inbox-removals", () => {
      if (!existsSync(f.inbox)) f.replace();
    });
    try { await f.start(); }
    finally { restore(); }
    assert.equal(f.state(), "needs_review");
    assert.equal(f.writer.overview().writeIntents.find(intent => intent.requestId === f.proposal.requestId)?.resources.includes(f.proofPath), true);
    assert.equal(readFileSync(f.proof, "utf8"), f.contents);
    assert.match(readFileSync(f.inbox, "utf8"), /替代版本仍须审核/);
    assert.equal(f.writer.autoDismissedDuplicatesCount(), 0);
    if (!reinstate) unlinkSync(f.inbox);
    const resolve = `/api/memory/write-intents/${f.proposal.requestId}/resolve`;
    const operation = f.writer.execute(actor, "keep", resolve, { originalActor: "dream-auto", resolution: "keep_current" });
    assert.equal(operation.body.resolution, "keep_current");
    assert.equal((operation.body.originalReceipt as { status: number }).status, reinstate ? 409 : 200);
    const receipts = f.db.prepare("SELECT actor, status, body FROM command_receipts WHERE request_id IN (?, 'keep') ORDER BY actor")
      .all(f.proposal.requestId);
    assert.deepEqual(receipts.map(row => [row.actor, row.status]), [["dream-auto", reinstate ? 409 : 200], ["owner", 200]]);
    if (!reinstate) assert.equal(JSON.parse(String(receipts[0].body)).proposalEtag, f.proposal.etag);
    assert.equal(f.state(), reinstate ? "conflict" : "completed");
    assert.equal(f.writer.autoDismissedDuplicatesCount(), reinstate ? 0 : 1);
    await f.writer.close();
    const recovered = f.open();
    recovered.start({ dream: false });
    assert.equal(existsSync(f.proof), reinstate);
    if (reinstate) {
      const [{ etag }] = recovered.inbox(f.proposal.id).items;
      assert.equal(recovered.execute(actor, "manual", `/api/memory/inbox/${f.proposal.id}/decide`,
        { decision: "reject", expectedProposalEtag: etag }).status, 200);
      assert.equal(recovered.autoDismissedDuplicatesCount(), 0);
    }
  });
}

test("Dreaming 已移动凭据短时不可读仍留待恢复", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async t => {
  const f = duplicateRemovalScenario(t);
  abortReceipt(f.db, f.proposal.requestId);
  await f.start();
  await f.writer.close();
  f.db.exec("DROP TRIGGER hold_receipt");
  chmodSync(f.proof, 0o000);
  assert.throws(() => readFileSync(f.proof), { code: "EACCES" });
  const recovered = f.open();
  recovered.start({ dream: false });
  assert.equal(f.state(), "applying");
  assert.equal(recovered.autoDismissedDuplicatesCount(), 0);
  assert.equal(existsSync(f.inbox), false);
  assert.equal(existsSync(f.proof), true);
  chmodSync(f.proof, 0o600);
  t.mock.timers.tick(30_000);
  assert.equal(f.state(), "completed");
  assert.equal(recovered.autoDismissedDuplicatesCount(), 1);
  assert.equal(existsSync(f.proof), false);
});

test("Dreaming 提案完成移动后空 Inbox 目录被移除，同步记忆根后只计一次", {
  skip: process.platform === "win32",
}, async t => {
  const f = duplicateRemovalScenario(t);
  abortReceipt(f.db, f.proposal.requestId);
  await f.start();
  assert.equal(f.state(), "applying");
  assert.equal(readFileSync(f.proof, "utf8"), f.contents);
  await f.writer.close();
  f.db.exec("DROP TRIGGER hold_receipt");
  const inboxDirectory = dirname(f.inbox);
  fs.rmdirSync(inboxDirectory);
  const recovered = f.open();
  let syncAttempts = 0;
  const restore = interceptDirectorySync(t, f.root, () => {
    syncAttempts++;
    throw Object.assign(new Error("同步记忆根暂时失败"), { code: "EIO" });
  });
  try { recovered.start({ dream: false }); }
  finally { restore(); }
  assert.equal(syncAttempts, 1);
  assert.equal(f.state(), "applying");
  assert.equal(recovered.autoDismissedDuplicatesCount(), 0);
  assert.equal(existsSync(inboxDirectory), false);
  assert.equal(existsSync(f.proof), true);

  t.mock.timers.tick(30_000);
  assert.equal(f.state(), "completed");
  assert.equal(recovered.autoDismissedDuplicatesCount(), 1);
  assert.equal(existsSync(inboxDirectory), false);
  assert.equal(existsSync(f.proof), false);
  t.mock.timers.tick(30_000);
  assert.equal(recovered.autoDismissedDuplicatesCount(), 1);
});

test("Dreaming 已完成回执的恢复只回收匹配完整 ETag 的凭据", async t => {
  const f = duplicateRemovalScenario(t);
  await f.start();
  assert.equal(f.state(), "completed");
  assert.equal(f.writer.autoDismissedDuplicatesCount(), 1);
  assert.equal(readFileSync(f.proof, "utf8"), f.contents);
  await f.writer.close();
  const receiptBefore = f.db.prepare("SELECT body FROM command_receipts WHERE actor = 'dream-auto' AND request_id = ?")
    .get(f.proposal.requestId)?.body;
  assert.equal(JSON.parse(String(receiptBefore)).proposalEtag, f.proposal.etag);
  writeFileSync(f.proof, "同一凭据路径上的外部内容");
  const recovered = f.open();
  recovered.start({ dream: false });
  assert.equal(readFileSync(f.proof, "utf8"), "同一凭据路径上的外部内容");
  writeFileSync(f.proof, f.contents);
  t.mock.timers.tick(30_000);
  assert.equal(existsSync(f.proof), false);
  assert.equal(recovered.autoDismissedDuplicatesCount(), 1);
  assert.equal(f.db.prepare("SELECT body FROM command_receipts WHERE actor = 'dream-auto' AND request_id = ?")
    .get(f.proposal.requestId)?.body, receiptBefore);
});

for (const change of ["移动前替换", "移动期间替换", "文件系统拒绝移动"]) {
  test(`Dreaming 重复驳回遇到${change}保留现有内容`, { skip: change === "移动前替换" && process.platform === "win32" }, async t => {
    const f = duplicateRemovalScenario(t);
    let reached = false;
    let restore: () => void;
    if (change === "移动前替换") {
      restore = interceptDirectorySync(t, "/.windrose-local", () => {
        reached = true;
        f.replace();
      });
    } else {
      const { renameSync } = fs;
      const rename = t.mock.method(fs, "renameSync", (source: string, destination: string) => {
        if (destination.replaceAll("\\", "/").endsWith(f.proofPath)) {
          reached = true;
          if (change === "文件系统拒绝移动") throw Object.assign(new Error("无法在文件系统间移动"), { code: "EXDEV" });
          f.replace();
        }
        renameSync(source, destination);
      });
      syncBuiltinESMExports();
      restore = () => {
        rename.mock.restore();
        syncBuiltinESMExports();
      };
    }
    try { await f.start(); }
    finally { restore(); }
    assert.equal(reached, true);
    assert.equal(f.writer.autoDismissedDuplicatesCount(), 0);
    assert.equal(f.state(), change === "文件系统拒绝移动" ? "conflict" : "needs_review");
    if (change === "移动期间替换") {
      assert.equal(existsSync(f.inbox), false);
      assert.match(readFileSync(f.proof, "utf8"), /替代版本仍须审核/);
    } else {
      assert.equal(existsSync(f.proof), false);
      if (change === "移动前替换") assert.match(readFileSync(f.inbox, "utf8"), /替代版本仍须审核/);
      else assert.equal(readFileSync(f.inbox, "utf8"), f.contents);
    }
  });
}

for (const oldIntent of [true, false]) {
  test(`Dreaming ${oldIntent ? "旧版待恢复意图无凭据路径" : "pending 意图已有凭据文件"}转人工核对`, async t => {
    const f = duplicateRemovalScenario(t);
    f.db.exec(`CREATE TRIGGER hold_duplicate BEFORE UPDATE OF state ON memory_write_intents
      WHEN NEW.request_id = '${f.proposal.requestId}' AND NEW.state = 'applying'
      BEGIN SELECT RAISE(ABORT, 'interrupted before removal'); END;`);
    await f.start();
    await f.writer.close();
    f.db.exec("DROP TRIGGER hold_duplicate");
    assert.equal(f.state(), "pending");
    if (oldIntent) {
      f.db.prepare(`UPDATE memory_write_intents SET state = 'applying', plan = json_remove(plan, '$.inboxRemovalPath', '$.resources[2]')
        WHERE request_id = ?`).run(f.proposal.requestId);
      unlinkSync(f.inbox);
    } else {
      mkdirSync(dirname(f.proof));
      renameSync(f.inbox, f.proof);
    }
    const recovered = f.open();
    recovered.start({ dream: false });
    assert.equal(f.state(), "needs_review");
    assert.equal(recovered.autoDismissedDuplicatesCount(), 0);
    const resolve = `/api/memory/write-intents/${f.proposal.requestId}/resolve`;
    const apply = () => recovered.execute(actor, "applied", resolve, { originalActor: "dream-auto", resolution: "applied" });
    if (oldIntent) assert.throws(apply, blocked("MEMORY_INTENT_NOT_APPLIED"));
    else {
      assert.equal(readFileSync(f.proof, "utf8"), f.contents);
      assert.equal(apply().status, 200);
      assert.equal(recovered.autoDismissedDuplicatesCount(), 1);
    }
  });
}

for (const legacyPath of ["intentions/active.yaml", "skills/retained/SKILL.md"]) {
  test(`首次保存事实不会注册未认领条目 ${legacyPath}`, t => {
    const { root, open } = fixture(t);
    const service = open();
    const content = legacyPath.startsWith("intentions/")
      ? "- id: retained\n  scope: project:shared~phase2\n  intent: 仍需认领\n  trigger: {type: project_open}\n"
      : "---\nname: 仍需认领\nscope: project:shared~phase2\n---\n原技能。\n";
    const filename = join(root, legacyPath);
    mkdirSync(dirname(filename), { recursive: true });
    writeFileSync(filename, content);

    assert.throws(() => service.execute(actor, "initial-fact", items, {
      path: projectPath, expectedEtag: null, content: record("unrelated-fact"),
    }), blocked("MEMORY_PROJECT_MISMATCH"));
    assert.equal(file(root, legacyPath), content);
    assert.equal(existsSync(join(root, projectPath)), false);
    assert.equal(existsSync(join(root, "projects/shared~phase2/project.meta.json")), false);
  });
}

test("其他项目未认领的意图不阻止首次保存选中的项目技能", t => {
  const { root, open } = fixture(t);
  const service = open();
  const intentions = "- id: retained\n  scope: project:shared~other\n  intent: 其他项目\n  trigger: {type: project_open}\n";
  mkdirSync(join(root, "intentions"), { recursive: true });
  writeFileSync(join(root, "intentions/active.yaml"), intentions);

  const saved = service.execute(actor, "initial-skill", items, {
    path: "skills/selected/SKILL.md", expectedEtag: null,
    content: "---\nname: 本次选中\nscope: project:shared~phase2\n---\n新技能。\n",
  });
  assert.equal(saved.status, 201);
  assert.equal(file(root, "intentions/active.yaml"), intentions);
  assert.deepEqual(JSON.parse(file(root, "projects/shared~phase2/project.meta.json")), { kind: "shared", memoryKey: "phase2" });
});

test("同物理根单主库写入，Git 仅本地忽略所有权，OCC 与命令收据共用键", t => {
  const sample = fixture(t);
  const { root, directory, db, store, open } = sample;
  mkdirSync(root);
  execFileSync("git", ["-C", root, "init", "-q"]);
  const write = open();
  const alias = join(directory, "alias");
  symlinkSync(root, alias, "dir");
  const foreign = new Store(":memory:");
  t.after(() => foreign.close());
  const foreignOptions = { db: foreign.memoryWriteDatabase(), root: alias, identity: foreign.memoryIdentity() };
  assert.throws(() => open(foreignOptions), blocked("MEMORY_OWNER_MISMATCH"));
  assert.equal(open({ ...foreignOptions, readOnly: true }).writable, false);
  const status = execFileSync("git", ["-C", root, "status", "--short"], { encoding: "utf8" });
  assert.equal(status, "");
  assert.match(file(root, ".git/info/exclude"), /^\/\.windrose-local\/$/m);
  assert.equal(rootOwner(root)?.dbUuid, sample.identity.dbUuid);

  const create = { path: user, expectedEtag: null, content: "原版\n" };
  const response = write.execute(actor, "create", items, create);
  assert.equal(response.status, 201);
  const updated = { path: user, expectedEtag: response.body.etag, content: "新版\n" };
  assert.equal(write.execute(actor, "update", items, updated).status, 200);
  assert.deepEqual(write.execute(actor, "create", items, create), response);
  assert.equal(file(root, user), "新版\n");
  assert.throws(() => write.execute(actor, "create", items, updated), blocked("MEMORY_KEY_CONFLICT"));
  const conflict = write.execute(actor, "stale", items, { ...updated, content: "旧编辑\n" });
  assert.equal(conflict.body.errorCode, "MEMORY_FILE_CONFLICT");
  assert.deepEqual(write.execute(actor, "stale", items, { ...updated, content: "旧编辑\n" }), conflict);
  assert.throws(() => store.command(actor, "update", "/test", {}, () => ({ status: 200, body: {} })), RequestError);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memory_write_resources").get()?.count, 0);
});

test("项目首次写原子备齐身份元数据，失配和硬链接防覆盖，可标为过时", t => {
  const { root, open } = fixture(t);
  const service = open();
  const body = { path: projectPath, expectedEtag: null, content: record("fact-current") };
  const response = service.execute(actor, "new", items, body);
  assert.equal(response.status, 201);
  const metaPath = "projects/shared~phase2/project.meta.json";
  assert.deepEqual(JSON.parse(file(root, metaPath)), { kind: "shared", memoryKey: "phase2" });
  const supersede = service.execute(actor, "retire", "/api/memory/items/fact-current/supersede", {
    expectedEtag: response.body.etag,
  });
  assert.equal(supersede.status, 200);
  assert.match(file(root, projectPath), /status: superseded\n/);
  assert.match(file(root, projectPath), /valid_until: \d{4}-/);
  writeFileSync(join(root, metaPath), '{"kind":"shared","memoryKey":"other"}');
  assert.throws(() => service.execute(actor, "overwrite", items, {
    ...body, expectedEtag: supersede.body.etag,
  }), blocked("MEMORY_PROJECT_MISMATCH"));

  const privatePath = join(root, "private");
  writeFileSync(privatePath, "私密");
  mkdirSync(join(root, "system"));
  symlinkSync(privatePath, join(root, user));
  const conflict = service.execute(actor, "alias", items, { path: user, content: "改写", expectedEtag: bytesHash("私密") });
  assert.equal(conflict.body.errorCode, "MEMORY_FILE_CONFLICT");
  assert.equal(file(root, "private"), "私密");
  unlinkSync(join(root, user));
  linkSync(privatePath, join(root, user));
  const hardlinkConflict = service.execute(actor, "hardlink", items, { path: user, content: "改写", expectedEtag: bytesHash("私密") });
  assert.equal(hardlinkConflict.body.errorCode, "MEMORY_FILE_CONFLICT");
  assert.equal(file(root, "private"), "私密");
});

test("Phase A 持久化摘录后终止，过期源不参与重放，迁移同一物理根身份可恢复", async t => {
  const { root, directory, store, db, open } = fixture(t);
  const writer = open();
  let reads = 0;
  const input = { taskId: "task", resultId: "result", candidateId: "candidate" };
  const source = () => {
    reads++;
    if (reads > 1) throw new Error("候选过期");
    return { content: "已选 diff\n", trust: "local_code" as const };
  };
  db.exec(`CREATE TRIGGER hold_applying BEFORE UPDATE ON memory_write_intents
    WHEN NEW.state = 'applying' BEGIN SELECT RAISE(ABORT, 'interrupted before write'); END;`);
  assert.throws(() => writer.execute(actor, "clip-id", clips, input, source), /interrupted before write/);
  assert.equal(existsSync(join(root, "l0/external.jsonl")), false);
  assert.match(String(db.prepare("SELECT plan FROM memory_write_intents").get()?.plan), /已选 diff/);
  assert.throws(() => store.command(actor, "clip-id", "/test", {}, () => ({ status: 200, body: {} })),
    blocked("MEMORY_COMMAND_RESERVED"));
  db.exec("DROP TRIGGER hold_applying");
  const destination = join(directory, "relocated");
  renameSync(root, destination);
  const moved = open({ root: destination });
  moved.start();
  const receipt = moved.execute(actor, "clip-id", clips, input, source);
  assert.equal(receipt.status, 201);
  assert.equal(reads, 1);
  assert.equal(moved.clipText(String(receipt.body.evidenceRef)), "已选 diff\n");
  assert.equal(file(destination, "l0/external.jsonl").trim().split("\n").length, 1);
  assert.equal(db.prepare("SELECT plan FROM memory_write_intents").get()?.plan, null);
});

test("摘录候选到期前未受理时同键保存拒绝回执，后到原请求不再读取候选", t => {
  const { root, db, open } = fixture(t);
  const writer = open();
  const input = { taskId: "task", resultId: "result", candidateId: "candidate" };
  const digest = requestDigest(clips, input);
  assert.deepEqual(inspectMemoryWrite(db, actor, "expired", digest), { state: "unconfirmed" });
  const response = writer.execute(actor, "expired", clips, input, () => {
    throw new RequestError(404, "工具差异片段已失效", "MEMORY_EVIDENCE_MISSING");
  });
  assert.deepEqual(response, { status: 404, body: { error: "工具差异片段已失效", errorCode: "MEMORY_EVIDENCE_MISSING" } });
  assert.deepEqual(inspectMemoryWrite(db, actor, "expired", digest), { state: "settled", receipt: response });
  assert.deepEqual(writer.execute(actor, "expired", clips, input, () => assert.fail("不应再次读取候选")), response);
  assert.throws(() => inspectMemoryWrite(db, actor, "expired", requestDigest(clips, {})), blocked("MEMORY_KEY_CONFLICT"));
  assert.equal(existsSync(join(root, "l0/external.jsonl")), false);
});

test("显式终止先返回已有回执或活动意图，只有查无原键时原子留存终止回执", t => {
  const { root, db, open } = fixture(t);
  const writer = open();
  const input = { content: "唯一可保存的原文" };
  const digest = requestDigest(clips, input);
  abortReceipt(db, "active");
  assert.throws(() => writer.execute(actor, "active", clips, input), /interrupted before receipt/);
  const activeState = inspectMemoryWrite(db, actor, "active", digest);
  assert.deepEqual(activeState, { state: "applying" });
  assert.deepEqual(abandonMemoryWrite(db, actor, "active", digest), activeState);
  db.exec("DROP TRIGGER hold_receipt");
  const success = writer.execute(actor, "active", clips, input);
  assert.equal(success.status, 201);
  assert.deepEqual(abandonMemoryWrite(db, actor, "active", digest), { state: "settled", receipt: success });
  const terminal = abandonMemoryWrite(db, actor, "late", digest);
  assert.equal(terminal.state, "settled");
  assert.equal(terminal.receipt.body.errorCode, "MEMORY_WRITE_ABANDONED");
  assert.deepEqual(writer.execute(actor, "late", clips, input, () => assert.fail("终止后不应再开始写入")), terminal.receipt);
  assert.deepEqual(abandonMemoryWrite(db, actor, "late", digest), terminal);
  assert.equal(file(root, "l0/external.jsonl").trim().split("\n").length, 1);
});

test("同一主库切到只读后允许重放已结清回执，拒绝新写和未完成写入", t => {
  const { root, db, open } = fixture(t);
  const writer = open();
  const input = { content: "原文只写一次" };
  const settled = writer.execute(actor, "script-2026-01", clips, input);
  db.exec(`CREATE TRIGGER hold_readonly BEFORE UPDATE ON memory_write_intents
    WHEN NEW.state = 'applying' BEGIN SELECT RAISE(ABORT, 'interrupted before write'); END;`);
  const unfinished = { content: "仍待写入的正文" };
  assert.throws(() => writer.execute(actor, "original-pending", clips, unfinished), /interrupted before write/);
  db.exec("DROP TRIGGER hold_readonly");

  const readonly = open({ readOnly: true });
  assert.deepEqual(readonly.execute(actor, "script-2026-01", clips, input), settled);
  assert.throws(() => readonly.execute(actor, "script-2026-01", clips, unfinished), blocked("MEMORY_KEY_CONFLICT"));
  assert.throws(() => readonly.execute(actor, "original-pending", clips, unfinished), blocked("MEMORY_READ_ONLY"));
  assert.throws(() => readonly.execute(actor, "new", clips, unfinished), blocked("MEMORY_READ_ONLY"));
  assert.equal(inspectMemoryWrite(db, actor, "original-pending", requestDigest(clips, unfinished)).state, "pending");
  assert.deepEqual(file(root, "l0/external.jsonl").trim().split("\n").map(line => JSON.parse(line).content), [input.content]);
});

test("落盘后无法确认的外部抢写保留备份及资源，人工结清保存原回执", t => {
  const { root, open, db } = fixture(t);
  const writer = open();
  writer.execute(actor, "initial", items, { path: user, expectedEtag: null, content: "原始版本" });
  const body = { path: user, expectedEtag: bytesHash("原始版本"), content: "Windrose 版本" };
  abortReceipt(db, "interrupted");
  assert.throws(() => writer.execute(actor, "interrupted", items, body), /interrupted before receipt/);
  assert.equal(file(root, user), "Windrose 版本");
  db.exec("DROP TRIGGER hold_receipt");
  writeFileSync(join(root, user), "外部版本");
  const review = writer.execute(actor, "interrupted", items, body);
  assert.equal(review.body.errorCode, "MEMORY_WRITE_NEEDS_REVIEW");
  assert.deepEqual(writer.execute(actor, "interrupted", items, body), review);
  assert.equal(writer.overview().writeIntents[0].backupAvailable, true);
  assert.throws(() => writer.execute(actor, "compete", items, {
    path: user, expectedEtag: bytesHash("外部版本"), content: "竞争版本",
  }), blocked("MEMORY_RESOURCE_RESERVED"));
  const resolve = "/api/memory/write-intents/interrupted/resolve";
  assert.throws(() => writer.execute(actor, "verify", resolve, { resolution: "applied" }), blocked("MEMORY_INTENT_NOT_APPLIED"));
  const conclusion = writer.execute(actor, "resolve", resolve, { resolution: "keep_current" });
  assert.equal(conclusion.status, 200);
  assert.deepEqual(writer.execute(actor, "resolve", resolve, { resolution: "keep_current" }), conclusion);
  const original = writer.execute(actor, "interrupted", items, body);
  assert.equal(original.body.errorCode, "MEMORY_FILE_CONFLICT");
  assert.equal(file(root, user), "外部版本");
  assert.deepEqual(writer.overview().writeIntents, []);
});

test("摘录损坏尾行保持原样，跨机同请求键产生独立证据", t => {
  const { root, directory, open } = fixture(t);
  const writer = open();
  const first = writer.execute(actor, "same", clips, { content: "来源一" });
  const foreignStore = new Store(":memory:");
  t.after(() => foreignStore.close());
  const foreignRoot = join(directory, "foreign");
  mkdirSync(join(foreignRoot, "l0"), { recursive: true });
  copyFileSync(join(root, "l0/external.jsonl"), join(foreignRoot, "l0/external.jsonl"));
  const other = open({ root: foreignRoot, db: foreignStore.memoryWriteDatabase(), identity: foreignStore.memoryIdentity() });
  const second = other.execute(actor, "same", clips, { content: "来源二" });
  assert.notEqual(second.body.operationId, first.body.operationId);
  assert.equal(other.clipText(String(first.body.evidenceRef)), "来源一");
  assert.equal(other.clipText(String(second.body.evidenceRef)), "来源二");
  const broken = file(root, "l0/external.jsonl") + '{"partial":';
  writeFileSync(join(root, "l0/external.jsonl"), broken);
  const review = writer.execute(actor, "damaged", clips, { content: "稍后追加" });
  assert.equal(review.body.errorCode, "MEMORY_WRITE_NEEDS_REVIEW");
  assert.equal(file(root, "l0/external.jsonl"), broken);
  assert.equal(writer.execute(actor, "resolve-damaged", "/api/memory/write-intents/damaged/resolve",
    { resolution: "keep_current" }).status, 200);
  assert.equal(file(root, "l0/external.jsonl"), broken);
  const invalidUtf8 = Buffer.concat([Buffer.from(broken), Buffer.from([255])]);
  writeFileSync(join(root, "l0/external.jsonl"), invalidUtf8);
  assert.equal(writer.execute(actor, "damaged-utf8", clips, { content: "稍后追加" }).body.errorCode,
    "MEMORY_WRITE_NEEDS_REVIEW");
  assert.deepEqual(readFileSync(join(root, "l0/external.jsonl")), invalidUtf8);
});

test("意图列表按条目返回，完整文件和编辑前后的项目身份分别校验", t => {
  const { root, open } = fixture(t);
  const writer = open();
  const path = "intentions/active.yaml";
  const shared = [
    "- id: general",
    "  intent: 全局正文",
    "  trigger: { type: project_open }",
    "",
  ].join("\n");
  const original = shared + [
    "- id: confidential",
    "  scope: project:shared~phase2",
    "  intent: 私有项目正文",
    "  trigger: { type: project_open }",
    "",
  ].join("\n");
  const result = writer.execute(actor, "intent-create", items, { path, expectedEtag: null, content: original });
  assert.equal(result.status, 201);
  const [general, confidential] = parseIntentions(path, original);
  assert.equal(general.etag, bytesHash(original));
  assert.match(general.content, /全局正文/);
  assert.doesNotMatch(general.content, /私有项目正文/);
  assert.doesNotMatch(confidential.content, /全局正文/);
  assert.equal(writer.readFile(path)?.content, original);
  assert.throws(() => writer.readFile(path, "shared~other"), blocked("MEMORY_PROJECT_SCOPE"));
  assert.equal(open({ readOnly: true }).readFile(path, "shared~phase2")?.etag, general.etag);
  assert.equal(writer.readFile("system/USER.md"), undefined);
  assert.throws(() => writer.readFile(".windrose-local/owner.json"), blocked("MEMORY_CONTENT_INVALID"));
  const retired = writer.execute(actor, "intent-retire", "/api/memory/items/confidential/supersede",
    { path, expectedEtag: result.body.etag });
  assert.equal(retired.status, 200);
  const updated = file(root, path);
  assert.match(updated, /全局正文/);
  assert.match(updated, /status: superseded/);
  writeFileSync(join(root, "projects/shared~phase2/project.meta.json"), "{}");
  assert.throws(() => writer.readFile(path), blocked("MEMORY_PROJECT_MISMATCH"));
  assert.throws(() => writer.execute(actor, "intent-remove", items,
    { path, expectedEtag: retired.body.etag, content: shared }), blocked("MEMORY_PROJECT_MISMATCH"));
  assert.equal(file(root, path), updated);
});

test("同名意图跨项目共存，编辑和标为过时只改动指定作用域", t => {
  const { root, directory, identity, project, open } = fixture(t);
  const another = getProjectIdentity({ id: "another", cwd: directory, memoryKey: "another" }, identity.workstationUuid);
  const writer = open({ project: key => [project, another].find(item => item.key === key) });
  const path = "intentions/active.yaml";
  const intent = (idea: string, scope: string, id = "shared-id") =>
    `- id: ${id}\r\n  intent: ${idea}\r\n  scope: project:${scope}\r\n  trigger: {type: project_open}\r\n`;
  const current = intent("项目甲", project.key);
  const other = intent("项目乙", another.key);
  const unrelated = intent("可单独编辑", project.key, "unrelated");
  const oldScope = "git~historical~a1a1a1a1a1a1";
  const retained = "# 保留旧原件和注释\r\n" + intent("旧意图 # 保留行内注释", oldScope) +
    intent("另一个保留条目", oldScope, "old-only");
  const created = writer.execute(actor, "scoped-intents", items, {
    path, expectedEtag: null, content: current + other + unrelated,
  });
  assert.equal(created.status, 201);
  const globalConflict = "- id: shared-id\n  intent: 与项目冲突\n  trigger: {type: project_open}\n";
  assert.equal(writer.execute(actor, "global-intent-collision", items, {
    path, expectedEtag: created.body.etag, content: current + other + unrelated + globalConflict,
  }).body.errorCode, "MEMORY_CONTENT_INVALID");
  const original = current + other + unrelated + retained;
  writeFileSync(join(root, path), original);
  const raw = writer.readFile(path, project.key, "unrelated");
  assert.ok(raw);
  assert.match(raw.content, /可单独编辑/u);
  assert.doesNotMatch(raw.content, /项目乙|旧意图/u);
  assert.equal(raw.etag, bytesHash(original));
  const edited = writer.execute(actor, "edit-one-intent", items, {
    path, expectedEtag: raw.etag, intentionId: "unrelated", scope: `project:${project.key}`,
    content: raw.content.replace("可单独编辑", "已单独编辑"),
  });
  assert.equal(edited.status, 200);
  const updated = file(root, path);
  assert.ok(updated.startsWith(current + other));
  assert.ok(updated.endsWith(retained));
  assert.match(updated, /已单独编辑/u);
  const retirePath = "/api/memory/items/shared-id/supersede";
  const ambiguous = { path, expectedEtag: edited.body.etag };
  assert.throws(() => writer.execute(actor, "ambiguous-intent", retirePath, ambiguous), blocked("MEMORY_ITEM_AMBIGUOUS"));
  const retired = writer.execute(actor, "retire-scoped-intent", retirePath, {
    ...ambiguous, scope: `project:${project.key}`,
  });
  assert.equal(retired.status, 200);
  const final = file(root, path);
  assert.ok(final.includes(other));
  assert.ok(final.endsWith(retained));
  assert.deepEqual(parseIntentions(path, final).map(item => item.status), ["superseded", "active", "active", "active", "active"]);

  assert.throws(() => writer.execute(actor, "move-unregistered-intent", items, {
    path, expectedEtag: retired.body.etag, content: final.replace("旧意图", "修改未知旧意图"),
  }), blocked("MEMORY_PROJECT_MISMATCH"));
  assert.equal(file(root, path), final);
  const unchanged = writer.execute(actor, "stale-scoped-intent", items, {
    path, expectedEtag: raw.etag, intentionId: "unrelated", scope: `project:${project.key}`, content: raw.content,
  });
  assert.equal(unchanged.body.errorCode, "MEMORY_FILE_CONFLICT");
  assert.throws(() => writer.execute(actor, "rewrite-legacy-intent-comment", items, {
    path, expectedEtag: retired.body.etag, content: final.replace("保留行内注释", "覆盖旧注释"),
  }), blocked("MEMORY_PROJECT_MISMATCH"));
  assert.equal(file(root, path), final);

  const global = writer.execute(actor, "global-vs-unregistered", items, {
    path: "skills/old-only/SKILL.md", expectedEtag: null, content: "---\nid: old-only\nname: 通用技能\n---\n说明\n",
  });
  assert.equal(global.status, 201);
});

test("Markdown 与当前可见的意图双向检查 ID 冲突，不影响正文编辑和其他项目", t => {
  const { root, directory, identity, project, open } = fixture(t);
  const another = getProjectIdentity({ id: "another", cwd: directory, memoryKey: "another" }, identity.workstationUuid);
  const writer = open({ project: key => [project, another].find(item => item.key === key) });
  const path = "intentions/active.yaml";
  const initial = "- id: deploy\n  intent: 发布检查\n  scope: project:shared~phase2\n  trigger: { type: project_open }\n";
  const created = writer.execute(actor, "intent-first", items, { path, expectedEtag: null, content: initial });
  assert.equal(created.status, 201);
  const collision = writer.execute(actor, "fact-after-intent", items,
    { path: projectPath, expectedEtag: null, content: record("deploy") });
  assert.equal(collision.body.errorCode, "MEMORY_CONTENT_INVALID");
  assert.equal(existsSync(join(root, projectPath)), false);

  const otherPath = `projects/${another.key}/facts/current.md`;
  const other = writer.execute(actor, "fact-in-other-project", items,
    { path: otherPath, expectedEtag: null, content: record("deploy").replace(project.key, another.key) });
  assert.equal(other.status, 201);
  const fact = writer.execute(actor, "fact-first", items,
    { path: projectPath, expectedEtag: null, content: record("inspect") });
  assert.equal(fact.status, 201);
  assert.equal(writer.execute(actor, "intent-after-fact", items, {
    path, expectedEtag: created.body.etag, content: initial.replace("deploy", "inspect"),
  }).body.errorCode, "MEMORY_CONTENT_INVALID");
  assert.equal(writer.execute(actor, "change-id-to-intention", items, {
    path: projectPath, expectedEtag: fact.body.etag, content: record("deploy"),
  }).body.errorCode, "MEMORY_CONTENT_INVALID");
  assert.equal(writer.execute(actor, "edit-fact-body", items, {
    path: projectPath, expectedEtag: fact.body.etag, content: record("inspect").replace("已有证据", "新证据"),
  }).status, 200);
  assert.equal(writer.execute(actor, "stale-markdown", items, {
    path: projectPath, expectedEtag: fact.body.etag, content: record("inspect"),
  }).body.errorCode, "MEMORY_FILE_CONFLICT");
});

test("升级前缺少旧作用域核对的计划保留资源，允许按磁盘效果人工结清", t => {
  const { root, db, open } = fixture(t);
  const writer = open();
  const pending = "intentions/active.yaml";
  const applied = "skills/test/SKILL.md";
  const intention = "- id: decision\n  scope: project:shared~phase2\n  intent: 私有意图\n  trigger: { type: project_open }\n";
  const skill = "---\nname: 私有技能\nscope: project:shared~phase2\n---\n遵循私有规则。\n";
  assert.equal(writer.execute(actor, "new-intent", items, { path: pending, expectedEtag: null, content: intention }).status, 201);
  assert.equal(writer.execute(actor, "new-skill", items, { path: applied, expectedEtag: null, content: skill }).status, 201);
  const movePending = { path: pending, expectedEtag: bytesHash(intention), content: "[]\n" };
  db.exec(`CREATE TRIGGER hold_applying BEFORE UPDATE ON memory_write_intents
    WHEN NEW.state = 'applying' BEGIN SELECT RAISE(ABORT, 'interrupted before write'); END;`);
  assert.throws(() => writer.execute(actor, "legacy-scope-pending", items, movePending), /interrupted before write/);
  db.exec("DROP TRIGGER hold_applying");
  const newSkill = skill.replace("scope: project:shared~phase2", "scope: global");
  const moveApplied = { path: applied, expectedEtag: bytesHash(skill), content: newSkill };
  abortReceipt(db, "legacy-scope-applied");
  assert.throws(() => writer.execute(actor, "legacy-scope-applied", items, moveApplied), /interrupted before receipt/);
  db.exec("DROP TRIGGER hold_receipt");
  db.exec(`UPDATE memory_write_intents SET plan = json_remove(plan, '$.priorScopesVerified', '$.guards')
    WHERE request_id LIKE 'legacy-scope-%';`);
  writeFileSync(join(root, "projects/shared~phase2/project.meta.json"), "{}");
  writer.start();
  assert.deepEqual(writer.overview().writeIntents.map(item => item.state), ["needs_review", "needs_review"]);
  assert.equal(file(root, pending), intention);
  assert.equal(file(root, applied), newSkill);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memory_write_resources").get()?.count, 2);
  assert.equal(writer.execute(actor, "keep-legacy", "/api/memory/write-intents/legacy-scope-pending/resolve",
    { resolution: "keep_current" }).status, 200);
  assert.equal(writer.execute(actor, "affirm-legacy", "/api/memory/write-intents/legacy-scope-applied/resolve",
    { resolution: "applied" }).status, 200);
  assert.equal(writer.execute(actor, "legacy-scope-pending", items, movePending).body.errorCode, "MEMORY_FILE_CONFLICT");
  assert.equal(writer.execute(actor, "legacy-scope-applied", items, moveApplied).status, 200);
  assert.deepEqual(writer.overview().writeIntents, []);
});

test("历史未结清预留阻止同一文件改用其他拼写覆盖", t => {
  const { root, open, db } = fixture(t);
  const writer = open();
  const path = "projects/shared~phase2/facts/Name.md";
  const alternate = "projects/shared~phase2/facts/name.md";
  const original = record("original-case");
  const updated = record("updated-case");
  assert.equal(writer.execute(actor, "case-initial", items, { path, expectedEtag: null, content: original }).status, 201);
  const request = { path, expectedEtag: bytesHash(original), content: updated };
  abortReceipt(db, "case-interrupted");
  assert.throws(() => writer.execute(actor, "case-interrupted", items, request), /interrupted before receipt/);
  db.exec("DROP TRIGGER hold_receipt");
  // Previous versions stored the unchanged spelling as the resource key.
  db.prepare("UPDATE memory_write_resources SET resource = ? WHERE request_id = ?")
    .run(path, "case-interrupted");
  const external = record("external-case");
  writeFileSync(join(root, path), external);
  assert.equal(writer.execute(actor, "case-interrupted", items, request).body.errorCode, "MEMORY_WRITE_NEEDS_REVIEW");
  const alternateVersion = existsSync(join(root, alternate)) ? bytesHash(external) : null;
  assert.throws(() => writer.execute(actor, "case-alternate", items,
    { path: alternate, expectedEtag: alternateVersion, content: updated }), blocked("MEMORY_RESOURCE_RESERVED"));
  assert.equal(file(root, path), external);
});

test("恢复遇到两笔历史别名预留时不自动写入", t => {
  const { root, db, open } = fixture(t);
  const writer = open();
  const path = "projects/shared~phase2/facts/Reserve.md";
  const alias = "projects/shared~phase2/facts/reserve.md";
  db.exec(`CREATE TRIGGER hold_applying BEFORE UPDATE ON memory_write_intents
    WHEN NEW.state = 'applying' BEGIN SELECT RAISE(ABORT, 'interrupted before write'); END;`);
  assert.throws(() => writer.execute(actor, "legacy-a", items,
    { path, expectedEtag: null, content: record("legacy-a") }), /interrupted before write/);
  const existing = db.prepare(`SELECT db_uuid AS dbUuid, root, plan FROM memory_write_intents WHERE request_id = 'legacy-a'`).get()!;
  const plan = JSON.parse(String(existing.plan));
  plan.file.path = alias;
  plan.resources = [alias];
  db.prepare(`INSERT INTO memory_write_intents VALUES (?, 'legacy-b', ?, 'item', ?, ?, ?, 'pending', ?)`)
    .run(actor, bytesHash("legacy-b"), existing.dbUuid, existing.root, JSON.stringify(plan), new Date().toISOString());
  db.prepare("INSERT INTO memory_write_resources VALUES (?, ?, 'legacy-b')").run(alias, actor);
  db.exec("DROP TRIGGER hold_applying");
  writer.start();
  assert.deepEqual(writer.overview().writeIntents.map(item => item.state), ["needs_review", "needs_review"]);
  assert.equal(existsSync(join(root, path)), false);
  assert.equal(existsSync(join(root, alias)), false);
});

test("已验证为不同 inode 的文件可在邻近路径保留预留时继续写入", t => {
  const { root, db, open } = fixture(t);
  const writer = open();
  const path = "skills/guard/SKILL.md";
  const distinct = "skills/guard./SKILL.md";
  const original = "---\nname: 原版\n---\n检查。\n";
  const updated = "---\nname: 新版\n---\n重新检查。\n";
  assert.equal(writer.execute(actor, "separate-first", items, { path, expectedEtag: null, content: original }).status, 201);
  if (existsSync(join(root, distinct))) {
    t.skip("此文件系统把尾点映射到原目录");
    return;
  }
  assert.equal(writer.execute(actor, "separate-other", items,
    { path: distinct, expectedEtag: null, content: original }).status, 201);
  const request = { path, expectedEtag: bytesHash(original), content: updated };
  abortReceipt(db, "separate-interrupted");
  assert.throws(() => writer.execute(actor, "separate-interrupted", items, request), /interrupted before receipt/);
  db.exec("DROP TRIGGER hold_receipt");
  const external = "---\nname: 外部\n---\n保留。\n";
  writeFileSync(join(root, path), external);
  assert.equal(writer.execute(actor, "separate-interrupted", items, request).body.errorCode, "MEMORY_WRITE_NEEDS_REVIEW");
  assert.equal(writer.execute(actor, "separate-allowed", items, { ...request, path: distinct }).status, 200);
  assert.equal(file(root, path), external);
  assert.equal(file(root, distinct), updated);
});

test("已经开始的摘录在文件超过上限后仍可人工保留现状结清", t => {
  const { root, open, db } = fixture(t);
  const writer = open();
  const input = { content: "在冲突前录入" };
  abortReceipt(db, "clip-interrupted");
  assert.throws(() => writer.execute(actor, "clip-interrupted", clips, input), /interrupted before receipt/);
  db.exec("DROP TRIGGER hold_receipt");
  const path = join(root, "l0/external.jsonl");
  truncateSync(path, 16 * 1024 * 1024 + 1);
  assert.equal(writer.execute(actor, "clip-interrupted", clips, input).body.errorCode, "MEMORY_WRITE_NEEDS_REVIEW");
  const resolution = writer.execute(actor, "clip-preserve", "/api/memory/write-intents/clip-interrupted/resolve",
    { resolution: "keep_current" });
  assert.equal(resolution.status, 200);
  assert.equal(writer.execute(actor, "clip-interrupted", clips, input).body.errorCode, "MEMORY_FILE_CONFLICT");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memory_write_resources").get()?.count, 0);
  assert.equal(readFileSync(path).length, 16 * 1024 * 1024 + 1);
});

test("批准在目标已写且提案已删除后可恢复，阻止反向决定与外机处理", t => {
  const { root, directory, db, identity, open } = fixture(t);
  const writer = open();
  const id = "proposal-one";
  const ref = `wr://${identity.workstationUuid}/task/one/assignment/two`;
  const proposal = {
    proposalId: id, sourceWorkstationUuid: identity.workstationUuid,
    path: projectPath, content: record(id, ref), evidenceRefs: [ref],
    expectedTargetEtag: null, createdAt: new Date().toISOString(),
  };
  mkdirSync(join(root, "inbox"), { recursive: true });
  const json = JSON.stringify(proposal);
  writeFileSync(join(root, "inbox", `${id}.json`), json);
  const foreignRoot = join(directory, "foreign");
  mkdirSync(join(foreignRoot, "inbox"), { recursive: true });
  writeFileSync(join(foreignRoot, "inbox", `${id}.json`), json);
  const target = `/api/memory/inbox/${id}/decide`;
  const approve = { decision: "approve", expectedProposalEtag: bytesHash(json), expectedTargetEtag: null };
  const reject = { ...approve, decision: "reject" };
  assert.throws(() => open({ root: foreignRoot, identity: { ...identity,
    workstationUuid: "12a56789-1234-4678-9012-123456789012" } }).execute(actor, "wrong-machine", target, reject),
    blocked("MEMORY_PROPOSAL_FOREIGN"));
  assert.equal(writer.inboxCount(), 1);
  abortReceipt(db, "approve");
  assert.throws(() => writer.execute(actor, "approve", target, approve), /interrupted before receipt/);
  assert.equal(existsSync(join(root, "inbox", `${id}.json`)), false);
  assert.equal(file(root, projectPath), proposal.content);
  db.exec("DROP TRIGGER hold_receipt");
  assert.throws(() => writer.execute(actor, "reject", target, reject), blocked("MEMORY_RESOURCE_RESERVED"));
  assert.equal(writer.execute(actor, "approve", target, approve).status, 200);
  assert.equal(writer.execute(actor, "reject", target, reject).body.errorCode, "MEMORY_PROPOSAL_DECIDED");
  assert.equal(writer.decision(id)?.decision, "approve");
  assert.equal(writer.inboxCount(), 0);
});

test("提案首次确定缺失时，原键保持终态，收件箱只回证据引用", t => {
  const { root, db, identity, open } = fixture(t);
  const writer = open();
  const id = "missing-then-restored";
  const ref = `wr://${identity.workstationUuid}/task/one/assignment/two`;
  const path = join(root, "inbox", `${id}.json`);
  const proposal = JSON.stringify({ proposalId: id, sourceWorkstationUuid: identity.workstationUuid,
    path: projectPath, content: record(id, ref), evidenceRefs: [ref],
    expectedTargetEtag: null, createdAt: new Date().toISOString() });
  const target = `/api/memory/inbox/${id}/decide`;
  const input = { decision: "reject", expectedProposalEtag: bytesHash(proposal) };
  const first = writer.execute(actor, "missing-proposal", target, input);
  assert.equal(first.status, 404);
  assert.deepEqual(inspectMemoryWrite(db, actor, "missing-proposal", requestDigest(target, input)),
    { state: "settled", receipt: first });
  mkdirSync(join(root, "inbox"), { recursive: true });
  writeFileSync(path, proposal);
  assert.deepEqual(writer.execute(actor, "missing-proposal", target, input), first);
  const [listed] = writer.inbox().items;
  assert.deepEqual(listed.evidenceRefs, [ref]);
  assert.equal(Object.hasOwn(listed, "evidence"), false);
  assert.ok(existsSync(path));
  assert.equal(writer.execute(actor, "new-rejection", target, input).status, 200);
  assert.equal(existsSync(path), false);
});

test("收件箱计数反映原地编辑、删除以及同一提案的历史决定", t => {
  const { root, identity, open, db } = fixture(t);
  const writer = open();
  const ref = `wr://${identity.workstationUuid}/task/one/assignment/two`;
  const id = "proposal-cache";
  const proposal = { proposalId: id, sourceWorkstationUuid: identity.workstationUuid,
    path: projectPath, content: record(id, ref), evidenceRefs: [ref],
    expectedTargetEtag: null, createdAt: new Date().toISOString() };
  mkdirSync(join(root, "inbox"), { recursive: true });
  const path = join(root, "inbox", `${id}.json`);
  const serialized = JSON.stringify(proposal);
  writeFileSync(path, serialized);
  const time = new Date("2026-01-01T00:00:00Z");
  utimesSync(path, time, time);
  assert.equal(writer.inboxCount(), 1);
  assert.equal(writer.inboxCount(), 1);
  writeFileSync(path, serialized.replace(id, "invalid-record"));
  utimesSync(path, time, time);
  assert.equal(statSync(path).size, Buffer.byteLength(serialized));
  assert.equal(writer.inboxCount(), 0);
  assert.throws(() => writer.inbox(id), blocked("MEMORY_CONTENT_INVALID"));
  writeFileSync(path, "{invalid-json\n");
  assert.throws(() => writer.inbox(id), blocked("MEMORY_CONTENT_INVALID"));
  writeFileSync(path, serialized);
  utimesSync(path, time, time);
  assert.equal(writer.inboxCount(), 1);
  db.prepare("INSERT INTO memory_inbox_decisions VALUES (?, 'reject', 'owner', 'sync', ?)").run(id, time.toISOString());
  assert.equal(writer.inboxCount(), 0);
  assert.equal(writer.inbox(id).items[0].decision, "reject");
  unlinkSync(path);
  assert.equal(writer.inboxCount(), 0);
  assert.deepEqual(writer.inbox(id), { items: [] });
});

test("脚手架拒绝只读、其他主库与已锁住的根，持有本机权限后正常创建", t => {
  const { root, directory, database, identity, open } = fixture(t);
  mkdirSync(root);
  open();
  const config = join(directory, "windrose.local.json");
  const configure = (databasePath: string, readOnly: boolean) => writeFileSync(config, JSON.stringify({
    port: 4317, databasePath, timeoutMs: 5000,
    projects: [{ id: "project", name: "项目", cwd: directory, memoryKey: "phase2" }], tools: [],
    memory: { root, readOnly },
  }));
  const run = (...args: string[]) => execFileSync(process.execPath, ["scripts/memory-init.ts", ...args], {
    env: { ...process.env, WINDROSE_CONFIG: config }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  configure(database, true);
  assert.throws(() => run(), /记忆根为只读/);
  configure(join(directory, "second.sqlite"), false);
  assert.throws(() => run("--project", "project"), /记忆根归属其他主库/);
  assert.equal(rootOwner(root)?.dbUuid, identity.dbUuid);
  configure(database, false);
  const release = acquireProcessLock(join(root, ".windrose-local", "write-lock.sqlite"), "busy");
  try { assert.throws(() => run("--project", "project"), /记忆根正在处理另一笔写入/); }
  finally { release(); }
  assert.equal(existsSync(join(root, user)), false);
  run("--project", "project");
  assert.match(file(root, user), /个人铁律/);
  assert.match(file(root, "projects/shared~phase2/CONVENTIONS.md"), /项目公约/);
});

test("Dreaming 对本地 OpenAI-compatible 接口执行异步提案，只接纳可核对的作用域与证据", async t => {
  const { root, db, identity, baseOptions, open } = fixture(t);
  const ref = `wr://${identity.workstationUuid}/result/result-id#chars=0-7`;
  let requests = 0;
  let received: unknown;
  const server = createServer(async (req, res) => {
    requests++;
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(part);
    received = { url: req.url, payload: JSON.parse(Buffer.concat(chunks).toString()) };
    const legitimate = { kind: "fact", projectKey: "shared~phase2", title: "事实", body: "已核对交付",
      evidenceRefs: [ref] };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      proposals: [
        { ...legitimate, kind: "iron_rule" },
        { ...legitimate, projectKey: "shared~another" },
        { ...legitimate, evidenceRefs: [ref.replace("result-id", "fake")] },
        legitimate,
      ],
    }) } }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const port = (server.address() as { port: number }).port;
  const enabled = { ...baseOptions.dreaming, enabled: true, baseUrl: `http://127.0.0.1:${port}/v1` };
  const seen: number[] = [];
  const writer = open({ dreaming: enabled, evidence: after => {
    seen.push(after);
    return [{ projectKey: "shared~phase2", text: "任务交付", ref, revision: 5 }];
  } });
  const call = writer.execute(actor, "dream", "/api/memory/dream", {});
  assert.equal(call.status, 202);
  assert.deepEqual(writer.execute(actor, "dream", "/api/memory/dream", {}), call);
  const deadline = Date.now() + 4_000;
  while (!writer.overview().dreaming.lastRunAt && Date.now() < deadline) await sleep(10);
  const proposal = writer.inbox().items[0];
  assert.equal(writer.inboxCount(), 1);
  assert.equal(proposal.sourceWorkstationUuid, identity.workstationUuid);
  assert.deepEqual(proposal.evidenceRefs, [ref]);
  assert.match(proposal.content, /trust: tool_output/);
  assert.equal(existsSync(join(root, "system", "USER.md")), false);
  assert.deepEqual(seen, [0]);
  assert.equal(requests, 1);
  const inference = received as { url: string; payload: { max_tokens: number } };
  assert.equal(inference.url, "/v1/chat/completions");
  assert.equal(inference.payload.max_tokens, 8_192);
  assert.equal(db.prepare("SELECT through_revision FROM memory_dream_state").get()?.through_revision, 5);
});

test("同一提案引用不同项目名时只保留已核对的项目键", async t => {
  const { identity, baseOptions, open, project } = fixture(t);
  const refs = ["one", "two"].map(id => `wr://${identity.workstationUuid}/result/${id}#chars=0-2`);
  const writer = open({ dreaming: { ...baseOptions.dreaming, enabled: true },
    evidence: () => refs.map((ref, index) => ({ ref, projectKey: project.key,
      projectName: `项目名称 ${index + 1}`, revision: index + 1, text: "交付" })),
    requestDream: async () => ({ proposals: [{ projectKey: project.key, evidenceRefs: refs,
      kind: "fact", title: "共同提案", body: "该结论由两次交付支持。" }] }),
  });
  assert.equal(writer.execute(actor, "dream-names", "/api/memory/dream", {}).status, 202);
  const deadline = Date.now() + 2_000;
  while (!writer.overview().dreaming.lastRunAt && Date.now() < deadline) await sleep(10);
  const [proposal] = writer.inbox().items;
  assert.equal(proposal.projectKey, project.key);
  assert.deepEqual(proposal.evidenceRefs, refs);
  assert.equal(proposal.projectName, undefined);
});

test("暂停 Dreaming 时保留已提交的复盘请求，恢复后只处理一次", async t => {
  const { db, identity, project, baseOptions, open } = fixture(t);
  let requests = 0;
  const writer = open({ dreaming: { ...baseOptions.dreaming, enabled: true },
    evidence: after => after === 0 ? [{ revision: 1, projectKey: project.key, text: "已交付",
      ref: `wr://${identity.workstationUuid}/result/previous#chars=0-3` }] : [],
    requestDream: async () => { requests++; return { proposals: [] }; },
  });
  db.exec("UPDATE memory_dream_state SET requested = 1 WHERE singleton = 1");
  t.mock.timers.enable({ apis: ["setInterval"] });
  writer.start({ dream: false });
  t.mock.timers.tick(2_000);
  await settle();
  assert.equal(requests, 0);
  assert.equal(db.prepare("SELECT requested FROM memory_dream_state").get()?.requested, 1);
  writer.start();
  writer.start();
  await settle();
  assert.equal(requests, 1);
  assert.equal(db.prepare("SELECT requested FROM memory_dream_state").get()?.requested, 0);
});

for (const stage of ["提取", "初审", "二审"] as const) {
  test(`Dreaming ${stage} 遇到模型配置错误时暂停，重启后恢复`, async t => {
    const f = fixture(t);
    const { db, identity, project, root, open } = f;
    const config = automaticDreamFixture(f);
    if (stage === "二审") config.dreaming = { ...config.dreaming, autoApproveRevised: true };
    else config.dreaming.autoApproveProjectIds = [];
    const candidate = seededDreamReview(f, "waiting", ["project"], stage === "二审"
      ? { revise: content => content.replace("# 稳定的项目事实", "# 修订后的项目事实") } : {});
    if (stage !== "二审") db.prepare("DELETE FROM memory_dream_reviews WHERE proposal_id = ?").run(candidate.id);
    const saved = () => db.prepare("SELECT result FROM memory_dream_reviews WHERE proposal_id = ?").get(candidate.id)?.result;
    const delivery = { revision: 1, projectKey: project.key, text: "交付结果",
      ref: `wr://${identity.workstationUuid}/result/past#chars=0-4` };
    const state = () => db.prepare("SELECT through_revision, requested FROM memory_dream_state").get();
    const before = saved();
    const errors: unknown[] = [];
    let healthy = false;
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (_, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const extracting = Array.isArray(JSON.parse(body.messages[1].content));
      requests.push(extracting ? "extract" : "review");
      return healthy
        ? Response.json({ choices: [{ message: { content: JSON.stringify(extracting ? { proposals: [] } :
          { recommendation: "approve", riskTier: "low", reason: "有依据", citations: [{ claim: "可复用", evidence: 1 }] }) } }] })
        : new Response(null, { status: 401 });
    });
    const options = {
      ...config,
      onError: (error: unknown) => errors.push(error),
      evidence: (after: number) => stage === "提取" && after < 1 ? [delivery] : [],
    };
    let writer = open(options);
    writer.execute(actor, "register", items, { path: projectPath, expectedEtag: null, content: record("registered") });
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.UTC(2026, 11, 5) });
    const advance = async (ms = 60_000) => {
      t.mock.timers.tick(ms);
      await waitForDreamReview(writer, t.signal);
    };
    const queued = stage === "提取" ? writer.execute(actor, "queued", "/api/memory/dream", {}) : undefined;
    writer.start();
    await advance(1_000);
    assert.equal(writer.overview().dreaming.pausedReason, "Dreaming 模型配置错误，请检查配置并重启工作机。");
    assert.equal(saved(), before);
    assert.equal(errors.length, 1);
    const beforeRequests = [...requests];
    const beforeState = state();
    assert.equal(requests.length, 1);
    if (queued) {
      assert.equal(beforeState?.requested, 1);
      assert.equal(beforeState?.through_revision, 0);
      assert.deepEqual(writer.execute(actor, "queued", "/api/memory/dream", {}), queued);
    }
    await advance();
    await advance();
    assert.deepEqual(requests, beforeRequests);
    assert.deepEqual(state(), beforeState);
    const rejected = writer.execute(actor, "new-dream-request", "/api/memory/dream", {});
    assert.equal(rejected.status, 503);
    assert.equal(rejected.body.errorCode, "DREAMING_CONFIGURATION_ERROR");
    assert.deepEqual(state(), beforeState);
    // The owner can still review proposals while the model is paused.
    const manual = seededDreamReview(f, "manual", ["project"]);
    assert.equal(writer.execute(actor, "manual-reject", `/api/memory/inbox/${manual.id}/decide`,
      { decision: "reject", expectedProposalEtag: manual.etag }).status, 200);
    assert.equal(writer.decision(manual.id)?.decision, "reject");
    await writer.close();
    healthy = true;
    writer = open(options);
    writer.start();
    await advance(1_000);
    assert.equal(writer.overview().dreaming.pausedReason, undefined);
    assert.deepEqual(writer.execute(actor, "new-dream-request", "/api/memory/dream", {}), rejected);
    assert.equal(errors.length, 1);
    if (stage === "提取") {
      assert.equal(state()?.through_revision, 1);
      assert.equal(state()?.requested, 0);
    }
    else assert.equal(saved() === before, false);
    assert.equal(requests.length > beforeRequests.length, true);
    if (stage === "二审") assert.equal(JSON.parse(String(saved())).autoRevision.status, "ready");
  });
}

test("轮询间完成的派发重置 Dreaming 的连续空闲时间", async t => {
  const { db, identity, baseOptions } = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 5) });
  let scans = 0;
  const dream = new Dreamer({ db, workstationUuid: identity.workstationUuid,
    config: { ...baseOptions.dreaming, enabled: true, idleMinutes: 1 }, isIdle: () => true,
    evidence: () => { scans++; return []; }, publish: () => {}, onError: assert.fail });
  dream.wake();
  t.mock.timers.tick(59_000);
  dream.noteDispatchActivity();
  t.mock.timers.tick(1_000);
  dream.wake();
  assert.equal(scans, 0);
  t.mock.timers.tick(60_000);
  dream.wake();
  assert.equal(scans, 1);
  await dream.close();
});

test("提取期间完成的派发会重新计算审核前的连续空闲时间", async t => {
  const { db, identity, baseOptions, project } = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 5) });
  const extraction = Promise.withResolvers<unknown>();
  let reviews = 0;
  const dream = new Dreamer({ db, workstationUuid: identity.workstationUuid,
    config: { ...baseOptions.dreaming, enabled: true, idleMinutes: 1 }, isIdle: () => true,
    evidence: after => after ? [] : [{
      ref: `wr://${identity.workstationUuid}/result/result-id#chars=0-7`, text: "任务结果", revision: 1, projectKey: project.key,
    }], request: () => extraction.promise, publish: () => {}, onError: assert.fail,
    review: async () => { reviews++; } });
  dream.wake();
  t.mock.timers.tick(60_000);
  dream.wake();
  assert.equal(dream.overview().running, true);
  t.mock.timers.tick(1_000);
  dream.noteDispatchActivity();
  dream.wake();
  extraction.resolve({ proposals: [] });
  await settle();
  assert.equal(reviews, 0);
  t.mock.timers.tick(60_000);
  dream.wake();
  await settle();
  assert.equal(reviews, 1);
  await dream.close();
});

test("审核占用原有执行槽，完成后不额外延迟已排队的手动提取", async t => {
  const { db, identity, baseOptions } = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 5) });
  const reviewStarted = Promise.withResolvers<void>();
  const reviewRelease = Promise.withResolvers<void>();
  let scans = 0;
  const dream = new Dreamer({ db, workstationUuid: identity.workstationUuid,
    config: { ...baseOptions.dreaming, enabled: true, idleMinutes: 1 }, isIdle: () => true,
    evidence: () => { scans++; return []; }, publish: () => {}, onError: assert.fail,
    review: async () => { reviewStarted.resolve(); await reviewRelease.promise; } });
  dream.wake();
  t.mock.timers.tick(60_000);
  dream.wake();
  await reviewStarted.promise;
  dream.requestRun();
  dream.noteDispatchActivity();
  t.mock.timers.tick(60_000);
  dream.wake();
  assert.equal(scans, 1);
  reviewRelease.resolve();
  await settle();
  dream.wake();
  assert.equal(scans, 2);
  await dream.close();
});

for (const { recovers, newExtractionFails, outcome } of [
  { recovers: true, newExtractionFails: false, outcome: "恢复后保存建议" },
  { recovers: false, newExtractionFails: false, outcome: "仍失败则保留不可用状态" },
  { recovers: true, newExtractionFails: true, outcome: "下一批提取失败时仍能保存旧提案建议" },
]) {
  test(`Dreaming 审核遇到 HTTP 503 仅重试一次，${outcome}`,
    { timeout: 5_000 }, async t => {
      const { db, identity, baseOptions, project, open } = fixture(t);
      const ref = `wr://${identity.workstationUuid}/result/result-id#chars=0-7`;
      const firstDelivery = { projectKey: project.key, text: "端点验证成功", ref, revision: 1 };
      const secondDelivery = { ...firstDelivery, ref: ref.replace("/result-id", "/next-result"), revision: 2 };
      const extractionErrors: unknown[] = [];
      let newDelivery = false;
      let reviews = 0;
      const server = createServer((req, res) => {
        req.resume();
        reviews++;
        if (reviews === 1 || !recovers) {
          res.writeHead(503).end();
          return;
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
          recommendation: "approve", reason: "原始交付支持提案。",
          citations: [{ claim: "端点验证成功", evidence: 1 }],
        }) } }] }));
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
      t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.UTC(2026, 11, 5) });
      const port = (server.address() as { port: number }).port;
      const options: Partial<ConstructorParameters<typeof MemoryWriteService>[0]> = {
        dreaming: { ...baseOptions.dreaming, enabled: true, idleMinutes: 0.001, baseUrl: `http://127.0.0.1:${port}/v1` },
        evidence: after => (newDelivery ? [firstDelivery, secondDelivery] : [firstDelivery])
          .filter(delivery => delivery.revision > after),
        requestDream: async (_config, evidence) => evidence[0].revision === 2 ? {} : ({
          proposals: [{ kind: "fact", projectKey: project.key, title: "端点验证", body: "端点验证成功。", evidenceRefs: [ref] }],
        }),
        onError: error => extractionErrors.push(error),
        review: { resolveProject: () => project,
          evidence: () => ({ text: "端点验证成功", projectId: "project", projectName: "Project" }), candidates: () => [] },
      };
      let writer = open(options);
      const waitForDream = async () => {
        while (writer.overview().dreaming.running) await sleep(5, undefined, { signal: t.signal });
      };
      writer.start();
      t.mock.timers.tick(1_000);
      await waitForDream();
      const [proposal] = writer.inbox().items;
      assert.equal(reviews, 1);
      assert.deepEqual(proposal.review, { status: "pending" });

      await writer.close();
      writer = open(options);
      writer.start();
      t.mock.timers.tick(59_000);
      await waitForDream();
      assert.equal(reviews, 1);
      assert.deepEqual(writer.inbox(proposal.proposalId).items[0].review, { status: "pending" });
      newDelivery = newExtractionFails;
      t.mock.timers.tick(60_000);
      await waitForDream();
      const [updated] = writer.inbox(proposal.proposalId).items;
      assert.equal(reviews, 2);
      assert.equal(updated.etag, proposal.etag);
      assert.equal(updated.review?.status, recovers ? "ready" : "unavailable");
      if (updated.review?.status === "ready") {
        assert.equal(updated.review.recommendation, "approve");
        assert.deepEqual(updated.review.citations, [{ claim: "端点验证成功", ref }]);
      }
      t.mock.timers.tick(60_000);
      await waitForDream();
      assert.equal(reviews, 2);
      assert.deepEqual(writer.inbox(proposal.proposalId).items[0].review, updated.review);
      assert.deepEqual(extractionErrors.map(error => (error as Error).message),
        newExtractionFails ? ["Dreaming 模型响应缺少 proposals", "Dreaming 模型响应缺少 proposals"] : []);
      assert.equal(db.prepare("SELECT through_revision FROM memory_dream_state WHERE singleton = 1")
        .get()?.through_revision, 1);
    });
}

test("离线重签拒绝服务锁、活动派发和待核对意图，保留证据边界并归档命令键", t => {
  const { database, db, store, identity, open } = fixture(t);
  const writer = open();
  const assignment = store.createTask("project", "codex", "objective");
  assert.throws(() => rekeyWorkstation(database), /活动派发/);
  db.prepare("UPDATE assignments SET state = 'failed'").run();
  const release = acquireProcessLock(database + ".service-lock", "busy");
  try { assert.throws(() => rekeyWorkstation(database), /仍有 Windrose 实例/); }
  finally { release(); }
  abortReceipt(db, "uncertain");
  const request = { path: user, expectedEtag: null, content: "已保存" };
  assert.throws(() => writer.execute(actor, "uncertain", items, request), /interrupted before receipt/);
  assert.throws(() => rekeyWorkstation(database), /未结清的记忆写意图/);
  db.exec("DROP TRIGGER hold_receipt");
  assert.equal(writer.execute(actor, "uncertain", items, request).status, 201);
  const child = execFileSync(process.execPath, ["scripts/memory-rekey-workstation.ts", "--", "--database", database], {
    encoding: "utf8",
  });
  const renamed = JSON.parse(child);
  assert.notEqual(renamed.dbUuid, identity.dbUuid);
  assert.notEqual(renamed.workstationUuid, identity.workstationUuid);
  assert.deepEqual({ ...store.memoryIdentity() }, { dbUuid: renamed.dbUuid, workstationUuid: renamed.workstationUuid });
  assert.equal(store.receipt(actor, "uncertain"), undefined);
  assert.equal(db.prepare("SELECT source_db_uuid FROM archived_command_receipts WHERE request_id = 'uncertain'").get()?.source_db_uuid,
    identity.dbUuid);
  assert.equal(db.prepare("SELECT source_db_uuid FROM archived_memory_write_intents WHERE request_id = 'uncertain'").get()?.source_db_uuid,
    identity.dbUuid);
  assert.equal(store.memoryAssignment(assignment.assignmentId)?.workstationUuid, identity.workstationUuid);
});

test("Dreaming 路径限于引用的同项目证据，批准后可跨语言召回英文记忆", async t => {
  const { directory, database, root, store, identity, baseOptions, open } = fixture(t);
  const ref = `wr://${identity.workstationUuid}/result/result-jwt#chars=0-12`;
  const uncitedRef = `wr://${identity.workstationUuid}/result/result-uncited#chars=0-12`;
  const otherProjectRef = `wr://${identity.workstationUuid}/result/result-other#chars=0-12`;
  const unrelatedPaths = Array.from({ length: 8 }, (_, index) => `src/other/file-${index}.ts`);
  let systemPrompt = "";
  let sentEvidence: unknown;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { messages: { role: string; content: string }[] };
    systemPrompt = body.messages[0]?.content ?? "";
    sentEvidence = JSON.parse(body.messages[1]?.content ?? "[]");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      proposals: [{
        kind: "decision",
        projectKey: "shared~phase2",
        title: "JWT Access Token TTL",
        body: "Keep access token lifetime at 15 minutes and renew cookie on activity.",
        evidenceRefs: [ref],
        paths: [...unrelatedPaths, "src/uncited.ts", "./src/auth/session.ts", "../outside.ts",
          "/etc/passwd", "https://example.com/a", "src\\win.ts", "src/auth/session.ts"],
        entities: ["JWT", "jwt", "a", "bad\nline", "会话", "session cookie"],
        tags: ["鉴权", "登录超时", "登录超时", "x", "auth timeout", "id"],
      }],
    }) } }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const port = (server.address() as { port: number }).port;
  const writer = open({
    dreaming: { ...baseOptions.dreaming, enabled: true, baseUrl: `http://127.0.0.1:${port}/v1` },
    evidence: () => [
      { projectKey: "shared~phase2", text: "Updated token expiry", ref, revision: 9,
        files: ["src/auth/session.ts", "../secret.env"] },
      { projectKey: "shared~phase2", text: "Unrelated work", ref: uncitedRef, revision: 10, files: ["src/uncited.ts"] },
      { projectKey: "shared~other", text: "Another project", ref: otherProjectRef, revision: 11, files: unrelatedPaths },
    ],
  });
  assert.equal(writer.execute(actor, "dream-expand", "/api/memory/dream", {}).status, 202);
  const deadline = Date.now() + 4_000;
  while (!writer.overview().dreaming.lastRunAt && Date.now() < deadline) await sleep(10);
  assert.match(systemPrompt, /paths,entities,tags/);
  assert.deepEqual((sentEvidence as { files?: string[] }[]).map(row => row.files),
    [["src/auth/session.ts"], ["src/uncited.ts"], unrelatedPaths]);

  const proposal = writer.inbox().items[0];
  assert.ok(proposal);
  const parsed = parseMemoryMarkdown(proposal.path, proposal.content);
  assert.deepEqual(parsed.paths, ["src/auth/session.ts"]);
  assert.deepEqual(parsed.entities, ["JWT", "会话", "session cookie"]);
  assert.deepEqual(parsed.tags, ["鉴权", "登录超时", "auth timeout", "id"]);

  const approved = writer.execute(actor, "approve-expand", `/api/memory/inbox/${proposal.proposalId}/decide`, {
    decision: "approve", expectedProposalEtag: proposal.etag, expectedTargetEtag: proposal.expectedTargetEtag,
  });
  assert.equal(approved.status, 200);

  const memory = new MemoryService(effectiveMemoryConfig(readMemoryConfig({ root }, directory), database), store);
  t.after(() => memory.close());
  const project = { id: "project", cwd: directory, memoryKey: "phase2" };
  const zhQuery = "帮我查一下为什么登录超时频繁发生";
  const zhHit = memory.compile({ project, toolId: "codex", mode: "new", prompt: zhQuery, query: zhQuery });
  assert.ok(zhHit.manifest.included.some(item => item.id === proposal.proposalId));
});

test("兼容端点多次拒绝交付输入后保留游标，仍运行审核，手动重试可恢复", async t => {
  const { db, identity, baseOptions, project } = fixture(t);
  let calls = 0;
  let reviews = 0;
  let healthy = false;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return healthy ? Response.json({ choices: [{ message: { content: '{"proposals":[]}' } }] })
      : Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
  });
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  const dream = new Dreamer({
    db, workstationUuid: identity.workstationUuid, isIdle: () => true,
    config: { ...baseOptions.dreaming, enabled: true, idleMinutes: 0.001 },
    evidence: () => [{ projectKey: project.key, revision: 1, text: "交付",
      ref: `wr://${identity.workstationUuid}/result/one#chars=0-2` }],
    publish: () => assert.fail("空响应不应发布提案"), onError: error => assert.match(String(error), /HTTP 400/),
    review: async () => { reviews++; },
  });
  const wake = async () => {
    t.mock.timers.tick(61_000);
    while (dream.overview().running) await settle();
  };
  try {
    dream.start();
    for (let i = 0; i < 5; i++) await wake();
    assert.equal(calls, 3);
    assert.equal(reviews, 5);
    assert.equal(dream.overview().deliveryPaused, true);
    const through = () => db.prepare("SELECT through_revision FROM memory_dream_state").get()?.through_revision;
    assert.equal(through(), 0);
    healthy = true;
    dream.requestRun();
    await wake();
    assert.equal(calls, 4);
    assert.equal(through(), 1);
    assert.equal(dream.overview().deliveryPaused, false);
  } finally { await dream.close(); }
});
