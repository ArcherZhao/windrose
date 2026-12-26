import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { link, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { createApp, loadConfig } from "./main.ts";
import { Store } from "./store.ts";
import { ToolAbortError, UnconfirmedExitError, type ToolOptions } from "../tools/adapter.ts";
import { ToolFailure } from "../tools/tool-failure.ts";
import { eventSnapshot, fixture, gatewayFixture, gatewayJson, launch, openTaskEventStream, readState, readWorkspaceBinding, relayWorkspace, remoteEventSnapshot, remoteRequests, reservePort, setRecoveredExecutionFixture, tlsFixture, tools } from "./main.test-fixture.ts";

test("手动独立审稿受理，审稿执行时原会话仍可续聊，冻结证据和裁决可回读", async t => {
  const config = await fixture(t);
  config.review = { defaultToolId: "one", fallbackToolId: "two", modelId: "first-model" };
  const cwd = config.projects[0].cwd;
  const git = promisify(execFile);
  await git("git", ["init", "-q"], { cwd });
  await writeFile(join(cwd, "example.txt"), "基线\n");
  await git("git", ["add", "example.txt"], { cwd });
  await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "initial"], { cwd });
  // Exclude the changing test database from the worktree evidence.
  await mkdir(join(cwd, "db"));
  await writeFile(join(cwd, ".git/info/exclude"), "db/\n");
  config.databasePath = join(cwd, "db", "service.sqlite");
  const reviewStarted = Promise.withResolvers<void>();
  const releaseReview = Promise.withResolvers<void>();
  const service = await launch(config, { execute: async (tool, options) => {
    options.onReady?.();
    if (options.prompt.includes("你是独立审稿官")) {
      assert.equal(tool.id, "two");
      assert.equal(options.settings?.modelId, "critic-model");
      assert.equal(options.resume, undefined);
      assert.equal(options.onApproval, undefined);
      reviewStarted.resolve();
      await releaseReview.promise;
      await writeFile(join(cwd, "example.txt"), "审稿期间改动\n");
      return { text: "## 结论\n**CONCERNS**（需补测试）", sessionId: "review-session" };
    }
    if (options.resume) {
      assert.equal(options.resume.sessionId, "original-session");
      return { text: "修订完毕", sessionId: "original-session" };
    }
    await writeFile(join(cwd, "example.txt"), "实际交付\n");
    return { text: "工具报告已交付", sessionId: "original-session" };
  } });
  t.after(async () => { releaseReview.resolve(); await service.close(); });
  const bootstrap = await (await service.request("/api/bootstrap")).json();
  assert.equal(bootstrap.capabilities.independentReview, true);
  assert.equal(bootstrap.reviewDefaults.fallbackToolId, "two");
  const binding = { "x-windrose-expected-workstation": bootstrap.workstationUuid };
  const input = { projectId: "test", toolId: "one", instruction: "改写示例" };
  const post = (path: string, value: object, key: string) => service.request(path, value, key, binding);
  assert.equal((await post("/api/tasks/reviewable", input, "removed-reviewable")).status, 404);
  const created = await post("/api/tasks", input, "deliver");
  assert.equal(created.status, 201);
  const { taskId, assignmentId } = await created.json();
  const detailPath = `/api/tasks/${taskId}`;
  const reviewPath = `${detailPath}/assignments/${assignmentId}/review`;
  const reviewOptions = { toolId: "two", modelId: "critic-model" };
  await readState(service, taskId, 0, "succeeded");
  const reviewRequest = await post(reviewPath, reviewOptions, "manual-review");
  assert.equal(reviewRequest.status, 201);
  const { assignmentId: reviewId } = await reviewRequest.json();
  await Promise.race([reviewStarted.promise, delay(4_000, undefined, { ref: false }).then(() => assert.fail("手动审稿未开始"))]);
  const snapshot = await (await service.request(`${detailPath}/assignments/${reviewId}/context`)).json();
  assert.equal(snapshot.manifest.mode, "review");
  assert.match(snapshot.compiledPrompt, /实际交付/);
  assert.match(snapshot.compiledPrompt, /工具报告已交付/);
  const continuation = await post(`${detailPath}/assignments`,
    { toolId: "one", instruction: "继续修订", resumeFromAssignmentId: assignmentId }, "continue-during-review");
  assert.equal(continuation.status, 201);
  assert.equal((await readState(service, taskId, 2, "succeeded")).result.text, "修订完毕");
  releaseReview.resolve();
  const reviewed = await readState(service, taskId, 1, "succeeded");
  assert.equal(reviewed.review.parsedVerdict, "CONCERNS");
  assert.equal(reviewed.review.worktreeMutated, true);
  assert.deepEqual(reviewed.review.mutatedFiles, ["example.txt"]);
  const reviewedPath = `${detailPath}/assignments/${reviewId}/verdict`;
  const verdict = { verdict: "review_dismissed", reasonTags: ["误判"], note: "已有覆盖" };
  const stored = await post(reviewedPath, verdict, "review-verdict");
  assert.equal(stored.status, 200);
  const receipt = await stored.json();
  assert.deepEqual(await (await post(reviewedPath, verdict, "review-verdict")).json(), receipt);
  assert.equal((await post(reviewedPath, { ...verdict, note: "冲突" }, "review-verdict")).status, 409);
  assert.deepEqual((await readState(service, taskId, 1, "succeeded")).verdict,
    { verdict: verdict.verdict, reasonTags: verdict.reasonTags, note: verdict.note, updatedAt: receipt.updatedAt });
  const originalVerdictPath = `${detailPath}/assignments/${assignmentId}/verdict`;
  const revised = { verdict: "revised", reasonTags: ["旧标签"], note: "旧理由" };
  assert.equal((await post(reviewedPath, revised, "request-revision")).status, 200);
  const savedReason = { verdict: "revised", reasonTags: ["新标签"], note: "新理由", reasonOnly: true };
  const savedResponse = await post(originalVerdictPath, savedReason, "save-revision-reason");
  assert.equal(savedResponse.status, 200);
  const savedReceipt = await savedResponse.json();
  const repeated = await post(reviewedPath, revised, "request-revision-again");
  assert.equal(repeated.status, 200);
  assert.deepEqual(await repeated.json(), { ...savedReceipt, reviewAssignmentId: reviewId });
  assert.deepEqual((await readState(service, taskId, 0, "succeeded")).verdict,
    { verdict: savedReason.verdict, reasonTags: savedReason.reasonTags, note: savedReason.note, updatedAt: savedReceipt.updatedAt });
  const accepted = { verdict: "accepted", reasonTags: ["已核对"], note: "接受理由" };
  const acceptedResponse = await post(originalVerdictPath, accepted, "accept-after-revision");
  assert.equal(acceptedResponse.status, 200);
  assert.deepEqual(await (await post(reviewedPath, revised, "request-revision-again")).json(),
    { ...savedReceipt, reviewAssignmentId: reviewId });
  assert.deepEqual((await readState(service, taskId, 0, "succeeded")).verdict,
    { ...accepted, updatedAt: (await acceptedResponse.json()).updatedAt });
  for (const [path, kind, index] of [
    [originalVerdictPath, "accepted", 0],
    [reviewedPath, "review_dismissed", 1],
  ] as const) {
    const reason = { verdict: kind, reasonTags: ["最新标签"], note: "最新理由", reasonOnly: true };
    const reasonResponse = await post(path, reason, `save-reason-${kind}`);
    assert.equal(reasonResponse.status, 200);
    const reasonReceipt = await reasonResponse.json();
    const stale = await post(path, { verdict: kind, reasonTags: ["旧标签"], note: "旧理由" }, `repeat-${kind}`);
    assert.equal(stale.status, 200);
    assert.deepEqual(await stale.json(), reasonReceipt);
    assert.deepEqual((await readState(service, taskId, index, "succeeded")).verdict,
      { verdict: kind, reasonTags: reason.reasonTags, note: reason.note, updatedAt: reasonReceipt.updatedAt });

    const clear = await post(path, { verdict: kind, reasonOnly: true }, `clear-reason-${kind}`);
    assert.equal(clear.status, 200);
    assert.deepEqual((await readState(service, taskId, index, "succeeded")).verdict,
      { verdict: kind, reasonTags: [], note: null, updatedAt: (await clear.json()).updatedAt });
  }
  assert.deepEqual(await (await post(reviewPath, reviewOptions, "manual-review")).json(), { taskId, assignmentId: reviewId });
  const unmounted = await post(`${detailPath}/assignments/${assignmentId}/review`,
    { context: { pinIds: ["explicit-rubric"] } }, "review-disabled-pin");
  assert.equal(unmounted.status, 422);
  assert.equal((await unmounted.json()).errorCode, "CONTEXT_PIN_INVALID");
});

test("审稿修订归因核对原派发、冻结引用范围、重放及紧凑读取", async t => {
  const config = await fixture(t);
  config.review = { fallbackToolId: "two" };
  config.memory = { enabled: true, root: join(dirname(config.databasePath), "memory"), readOnly: true };
  const reviewText = "## 结论\n**CONCERNS**\n修订甲😀乙";
  const service = await launch(config, { execute: async (tool, options) => {
    options.onReady?.();
    const isReview = tool.id === "two";
    return { text: isReview ? reviewText : "原交付", sessionId: options.resume?.sessionId ?? (isReview ? "review-session" : "original") };
  } });
  t.after(() => service.close());
  const bootstrap = await (await service.request("/api/bootstrap")).json();
  assert.equal(bootstrap.capabilities.reviewRevision, true);
  const post = (path: string, input: object, key: string) => service.request(path, input, key, {
    "x-windrose-expected-workstation": bootstrap.workstationUuid,
  });
  const create = async (key: string) => {
    const response = await post("/api/tasks", { projectId: "test", toolId: "one", instruction: "执行" }, key);
    assert.equal(response.status, 201);
    return response.json();
  };
  const original = await create("original");
  const other = await create("other");
  const taskPath = `/api/tasks/${original.taskId}`;
  const target = taskPath + "/assignments/context";
  const origin = await readState(service, original.taskId, 0, "succeeded");
  await readState(service, other.taskId, 0, "succeeded");
  const reviewResponse = await post(taskPath + `/assignments/${original.assignmentId}/review`, { toolId: "two" }, "review");
  assert.equal(reviewResponse.status, 201);
  const review = await reviewResponse.json();
  const result = await readState(service, original.taskId, 1, "succeeded");
  const prefix = "请修订😀\n";
  const input = {
    toolId: "one", instruction: prefix + reviewText,
    resumeFromAssignmentId: original.assignmentId, revisionOfReviewId: review.assignmentId,
    revisionQuoteRange: { start: prefix.length, end: prefix.length + reviewText.length },
    context: { enabled: false },
  };
  const previewResponse = await post("/api/context/preview", { target, input }, "preview");
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  const frozen = { ...input, context: { ...input.context, previewDigest: preview.previewDigest } };
  const accepted = await post(target, frozen, "first-revision");
  assert.equal(accepted.status, 201);
  const receipt = await accepted.json();
  assert.deepEqual(await (await post(target, frozen, "first-revision")).json(), receipt);
  const changedRange = { start: prefix.length + 1, end: prefix.length + reviewText.length };
  assert.equal((await post(target, { ...frozen, revisionQuoteRange: changedRange }, "first-revision")).status, 409);
  assert.equal((await post(target, { ...frozen, revisionQuoteRange: changedRange }, "changed-preview")).status, 409);
  assert.equal((await post("/api/context/preview", {
    target, input: { ...input, revisionOfReviewId: original.assignmentId },
  }, "not-review")).status, 400);
  const crossTask = await post(`/api/tasks/${other.taskId}/assignments/context`, {
    ...input, resumeFromAssignmentId: other.assignmentId,
  }, "other-task");
  assert.equal(crossTask.status, 400);
  assert.equal((await crossTask.json()).errorCode, "REVISION_SOURCE_INVALID");
  const edited = await post(target, { ...input, instruction: input.instruction.replace("甲", "丙") }, "edited");
  assert.equal(edited.status, 201);
  const handoff = await post(taskPath + "/assignments", {
    toolId: "one", instruction: "新会话修订", revisionOfReviewId: review.assignmentId, sourceResultId: result.result.resultId,
  }, "handoff");
  assert.equal(handoff.status, 201);
  assert.equal((await post(taskPath + "/assignments", {
    toolId: "one", instruction: "新会话修订", revisionOfReviewId: review.assignmentId, sourceResultId: origin.result.resultId,
  }, "wrong-handoff")).status, 400);
  for (const view of ["", "?view=compact"]) {
    const detail = await (await service.request(taskPath + view)).json();
    const revisions = detail.assignments.filter((item: any) => item.revisionOfReviewId === review.assignmentId);
    assert.equal(revisions.length, 3);
    assert.equal(revisions[0].assignmentId, receipt.assignmentId);
    assert.deepEqual(revisions.map((item: any) => item.revisionQuoteKind), ["full", "source", "full"]);
    assert.deepEqual(revisions[0].revisionQuoteRange, input.revisionQuoteRange);
    assert.equal(revisions[2].sourceResultId, result.result.resultId);
  }
});

test("工具配置的默认权限模式只补入未选模式的非审稿派发", async t => {
  const config = await fixture(t);
  config.review = { defaultToolId: "two" };
  config.tools = config.tools.map(tool => ({ ...tool, defaultMode: "auto" }));
  const cwd = config.projects[0].cwd;
  const git = promisify(execFile);
  await git("git", ["init", "-q"], { cwd });
  await writeFile(join(cwd, "example.txt"), "基线\n");
  await git("git", ["add", "example.txt"], { cwd });
  await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "initial"], { cwd });
  await mkdir(join(cwd, "db"));
  await writeFile(join(cwd, ".git/info/exclude"), "db/\n");
  config.databasePath = join(cwd, "db", "service.sqlite");
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    return { text: JSON.stringify(options.settings?.sessionOptions ?? {}), sessionId: "mode-session" };
  } });
  t.after(() => service.close());
  const bootstrap = await (await service.request("/api/bootstrap")).json();
  const binding = { "x-windrose-expected-workstation": bootstrap.workstationUuid };
  const post = (path: string, value: object, key: string) => service.request(path, value, key, binding);
  const created = await post("/api/tasks", { projectId: "test", toolId: "one", instruction: "默认模式" }, "default-mode");
  const { taskId, assignmentId } = await created.json();
  const first = await readState(service, taskId, 0, "succeeded");
  assert.equal(first.result.text, JSON.stringify({ mode: "auto" }));
  assert.equal(first.sessionOptions?.mode, undefined, "默认模式只用于执行，不写入派发记录");
  await post(`/api/tasks/${taskId}/assignments`, { toolId: "one", instruction: "显式模式",
    resumeFromAssignmentId: assignmentId, sessionOptions: { "fast-mode": "off", mode: "default" } }, "explicit-mode");
  const explicit = await readState(service, taskId, 1, "succeeded");
  assert.equal(explicit.result.text, JSON.stringify({ "fast-mode": "off", mode: "default" }));
  assert.equal(explicit.sessionOptions?.mode, "default");
  await post(`/api/tasks/${taskId}/assignments`, { toolId: "one", instruction: "续聊",
    resumeFromAssignmentId: assignmentId }, "resume-mode");
  assert.equal((await readState(service, taskId, 2, "succeeded")).result.text, JSON.stringify({ mode: "auto" }));
  const review = await post(`/api/tasks/${taskId}/assignments/${assignmentId}/review`, { toolId: "two" }, "review-mode");
  assert.equal(review.status, 201);
  assert.equal((await readState(service, taskId, 3, "succeeded")).result.text, JSON.stringify({}));
});

test("tools[].defaultMode 只接受已知工具的安全模式", async t => {
  const config = await fixture(t);
  const filename = join(config.projects[0].cwd, "windrose.local.json");
  const tool = { id: "antigravity", name: "Antigravity", command: process.execPath, args: [] };
  const write = (value: object) => writeFile(filename, JSON.stringify({ ...config, port: 4317, tools: [{ ...tool, ...value }] }));
  await write({ defaultMode: "auto" });
  assert.equal(loadConfig(filename).tools[0]!.defaultMode, "auto");
  await write({});
  assert.equal("defaultMode" in loadConfig(filename).tools[0]!, false);
  for (const [value, pattern] of [["plan", /不允许的模式/], ["bypassPermissions", /不允许的模式/], [1, /defaultMode/]] as const) {
    await write({ defaultMode: value });
    assert.throws(() => loadConfig(filename), pattern);
  }
  await write({ id: "custom", defaultMode: "auto" });
  assert.throws(() => loadConfig(filename), /只能用于/);
});

test("只配置兜底审稿工具时，界面默认选择与手动审稿省略工具一致", async t => {
  const config = await fixture(t);
  config.tools = [...config.tools, { id: "three", name: "Three", command: process.execPath, args: [] }];
  config.review = { fallbackToolId: "three", toolOverrides: { three: { modelId: "custom", reasoningEffort: "high" } } };
  const service = await launch(config, { execute: async (tool, options) => ({
    text: JSON.stringify([tool.id, options.settings?.modelId, options.settings?.reasoningEffort]),
  }) });
  t.after(() => service.close());
  const bootstrap = await (await service.request("/api/bootstrap")).json();
  const { defaultReviewTool } = await import("../../web/src/review-client.js");
  assert.equal(defaultReviewTool(bootstrap.reviewDefaults, bootstrap.tools, "one"), "three");
  const binding = { "x-windrose-expected-workstation": bootstrap.workstationUuid };
  const submitted = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "原派发" }, "original");
  assert.equal(submitted.status, 201);
  const { taskId, assignmentId } = await submitted.json();
  await readState(service, taskId, 0, "succeeded");
  const review = await service.request(`/api/tasks/${taskId}/assignments/${assignmentId}/review`, {}, "default-review", binding);
  assert.equal(review.status, 201);
  const completed = await readState(service, taskId, 1, "succeeded");
  assert.deepEqual(JSON.parse(completed.result.text), ["three", "custom", "high"]);
});

test("远端代理转发绑定的审稿和裁决并保留幂等键", async t => {
  const target = await launch(await fixture(t), { execute: async tool =>
    ({ text: tool.id === "two" ? "**PASS**（可采纳）" : "原始交付", sessionId: tool.id }) });
  t.after(() => target.close());
  const { workstationUuid } = await (await target.request("/api/bootstrap")).json();
  const forwarded: { path: string; key?: string }[] = [];
  const gateway = await gatewayFixture(t, async (request, response) => {
    const path = request.url!.slice("/w/pc".length);
    const key = request.headers["idempotency-key"] as string | undefined;
    forwarded.push({ path, key });
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const result = await fetch(target.host + path, { method: request.method, headers: {
      ...(request.method === "POST" ? { Origin: target.host, "Content-Type": "application/json" } : {}),
      ...(key ? { "Idempotency-Key": key } : {}),
      ...(request.headers["x-windrose-expected-workstation"] ?
        { "x-windrose-expected-workstation": String(request.headers["x-windrose-expected-workstation"]) } : {}),
    }, body: request.method === "POST" ? Buffer.concat(chunks) : undefined });
    gatewayJson(response, result.status, await result.json());
  });
  const { config } = await relayWorkspace(t, gateway);
  const local = await launch(config);
  t.after(() => local.close());
  const { headers } = await readWorkspaceBinding(local.host);
  const root = `/w/pc/api/workstations/${workstationUuid}/api`;
  const post = (path: string, value: object, key: string) =>
    local.request(root + path, value, key, { ...headers, Origin: local.host });
  const delivered = await post("/tasks",
    { projectId: "test", toolId: "one", instruction: "发布待审文本" }, "relay-review-source");
  assert.equal(delivered.status, 201);
  const { taskId, assignmentId } = await delivered.json();
  await readState(target, taskId, 0, "succeeded");
  const source = `/tasks/${taskId}/assignments/${assignmentId}`;
  const quickVerdict = await post(source + "/verdict", { verdict: "accepted" }, "relay-quick-verdict");
  assert.equal(quickVerdict.status, 409);
  assert.equal((await quickVerdict.json()).errorCode, "REVIEW_VERDICT_REQUIRED");
  const first = await post(source + "/review", { instruction: "核对准确性" }, "relay-review");
  assert.equal(first.status, 201);
  const review = await first.json();
  assert.deepEqual(await (await post(source + "/review", { instruction: "核对准确性" }, "relay-review")).json(), review);
  assert.equal((await readState(target, taskId, 1, "succeeded")).review.evidenceKind, "text_only");
  assert.equal((await post(source + "/verdict", { verdict: "accepted" }, "relay-verdict")).status, 200);
  assert.deepEqual(forwarded.slice(-3).map(item => item.key), ["relay-review", "relay-review", "relay-verdict"]);
  assert.deepEqual(forwarded.slice(-3).map(item => item.path.split("/").at(-1)), ["review", "review", "verdict"]);
});

test("手动审稿校验固定记忆，取证排除工作机凭据及其文件别名", async t => {
  const config = await fixture(t);
  const cwd = join(config.projects[0].cwd, "project");
  await mkdir(cwd);
  config.projects[0].cwd = cwd;
  const root = join(dirname(config.databasePath), "memory");
  await mkdir(join(root, "system"), { recursive: true });
  await writeFile(join(root, "system", "USER.md"), "记忆红线：审稿结论应有证据。\n");
  config.memory = { root, readOnly: true };
  const credentialsFile = join(cwd, "credentials.json");
  config.remoteWorkstations = { origin: "https://workstation.example.test", credentialsFile };
  const git = promisify(execFile);
  await git("git", ["init", "-q"], { cwd });
  await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "initial"], { cwd });
  await writeFile(credentialsFile, "合成凭据测试标记\n", { mode: 0o600 });
  await link(credentialsFile, join(cwd, "alias.json"));
  await writeFile(join(cwd, "actual.txt"), "正常证据\n");

  const service = await launch(config, { execute: async () => ({ text: "已交付" }) });
  t.after(() => service.close());
  const { workstationUuid } = await (await service.request("/api/bootstrap")).json();
  const binding = { "x-windrose-expected-workstation": workstationUuid };
  const result = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "测试审稿证据" },
    "private-review-source", binding);
  assert.equal(result.status, 201);
  const { taskId, assignmentId } = await result.json();
  await readState(service, taskId, 0, "succeeded");
  const path = `/api/tasks/${taskId}/assignments/${assignmentId}/review`;
  const invalid = await service.request(path, { context: { pinIds: ["missing-memory"] } }, "private-review", binding);
  assert.equal(invalid.status, 422);
  assert.equal((await invalid.json()).errorCode, "CONTEXT_PIN_INVALID");
  const valid = await service.request(path, {}, "private-review", binding);
  assert.equal(valid.status, 201);
  const reviewId = (await valid.json()).assignmentId;
  const frozen = await (await service.request(`/api/tasks/${taskId}/assignments/${reviewId}/context`)).json();
  assert.match(frozen.compiledPrompt, /正常证据/);
  assert.match(frozen.compiledPrompt, /记忆红线/);
  assert.doesNotMatch(frozen.compiledPrompt, /credentials\.json|alias\.json|合成凭据测试标记/);
});

test("交付后仍有后台进程时保存答复并占用会话，本机可保留后台进程释放会话", async t => {
  const config = await fixture(t);
  let calls = 0;
  const service = await launch(config, { execute: async () => {
    calls++;
    if (calls > 1) return { text: "后续结果", sessionId: "same" };
    const error = new UnconfirmedExitError("工具的后台进程仍在运行");
    error.delivered = { text: "交付结果", sessionId: "same" };
    throw error;
  } });
  t.after(() => service.close());
  const payload = { projectId: "test", toolId: "one", instruction: "启动开发服务", sessionId: "same" };
  const first = await (await service.request("/api/tasks", payload, "first")).json();
  const pending = await readState(service, first.taskId, 0, "needs_check");
  assert.equal(pending.result.text, "交付结果");
  assert.match(pending.error, /后台进程仍在运行/);
  const next = await (await service.request("/api/tasks", { ...payload, instruction: "继续" }, "next")).json();
  await readState(service, next.taskId, 0, "queued");
  const { workstationUuid } = await (await service.request("/api/bootstrap")).json();
  const headers = { "x-windrose-expected-workstation": workstationUuid };
  const path = `/api/assignments/${first.assignmentId}/confirm-stopped`;
  const released = await service.request(path, { keepRunning: true, note: "保留开发服务" }, "keep", headers);
  assert.equal(released.status, 200);
  const settled = await readState(service, first.taskId, 0, "succeeded");
  assert.equal(settled.result.text, "交付结果");
  assert.equal(settled.error, null);
  await readState(service, next.taskId, 0, "succeeded");
});

test("未交付的待核对派发不能以保留后台进程的方式释放", async t => {
  const config = await fixture(t);
  const service = await launch(config, { execute: async () => { throw new UnconfirmedExitError("旧执行未知"); } });
  t.after(() => service.close());
  const task = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "旧执行" }, "old")).json();
  await readState(service, task.taskId, 0, "needs_check");
  const { workstationUuid } = await (await service.request("/api/bootstrap")).json();
  const response = await service.request(`/api/assignments/${task.assignmentId}/confirm-stopped`,
    { keepRunning: true, note: "保留" }, "keep", { "x-windrose-expected-workstation": workstationUuid });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /只有已交付的派发/);
  await readState(service, task.taskId, 0, "needs_check");
});

test("多工具会话分叉：Claude 声明 sessionFork 后开放分叉且按工具分别校验能力", async t => {
  const config = await fixture(t);
  config.tools = [
    { id: "claude", name: "Claude", command: process.execPath, args: [] },
    { id: "hermes", name: "Hermes", command: process.execPath, args: [] },
  ];
  let forkEnabled = true;
  const service = await launch(config, {
    readHandshake: async tool => ({
      agent: tool.id, version: "0.119.2", protocolVersion: 1, authMethods: 1,
      sessionList: true, sessionResume: true, sessionClose: true,
      sessionFork: tool.id === "claude" ? forkEnabled : false, imagePrompt: false,
    }),
    execute: async (tool, opts) => {
      if (opts.fork) {
        opts.fork.onRequest();
        opts.fork.onCreated(`${tool.id}-branch`);
        return { text: "分叉继续完成", sessionId: `${tool.id}-branch` };
      }
      if (opts.resume) throw new ToolFailure("恢复会话失败", false, "resuming_session");
      return { text: "首轮完成", sessionId: `${tool.id}-parent` };
    },
  });
  t.after(() => service.close());

  const first = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "claude", instruction: "首轮",
  }, "c1")).json();
  await readState(service, first.taskId, 0, "succeeded");
  await service.request(`/api/tasks/${first.taskId}/assignments`, {
    toolId: "claude", instruction: "续聊失败", resumeFromAssignmentId: first.assignmentId,
  }, "c2");
  const failed = await readState(service, first.taskId, 1, "failed");
  assert.equal(failed.canFork, true);

  // Fork succeeds for Claude (no longer restricted to codex only).
  const forked = await service.request(`/api/tasks/${first.taskId}/assignments/fork`, {
    toolId: "claude", instruction: "分叉继续", forkFromAssignmentId: failed.assignmentId,
  }, "c3");
  assert.equal(forked.status, 201);
  const done = await readState(service, first.taskId, 2, "succeeded");
  assert.equal(done.result.text, "分叉继续完成");
  assert.equal(done.sessionId, "claude-branch");

  // When handshake lacks sessionFork, canFork is masked per tool.
  forkEnabled = false;
  const second = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "hermes", instruction: "hermes 首轮",
  }, "h1")).json();
  await readState(service, second.taskId, 0, "succeeded");
  const hermesResume = await service.request(`/api/tasks/${second.taskId}/assignments`, {
    toolId: "hermes", instruction: "hermes 失败", resumeFromAssignmentId: second.assignmentId,
  }, "h2");
  assert.equal(hermesResume.status, 201);
  const hermesFailed = await readState(service, second.taskId, 1, "failed");
  assert.equal(hermesFailed.canFork, undefined);
});

test("工具状态暴露 ACP 认证与额度摘要，且模式切换在 HTTP 边界拦截高危与 plan 模式", async t => {
  const config = await fixture(t);
  config.tools = [
    { id: "codex", name: "Codex", command: process.execPath, args: [] },
    { id: "claude", name: "Claude", command: process.execPath, args: [] },
    { id: "hermes", name: "Hermes", command: process.execPath, args: [] },
  ];
  const service = await launch(config, {
    readHandshake: async (_tool, opts) => ({
      agent: "@agentclientprotocol/claude-agent-acp", version: "0.119.2", protocolVersion: 1, authMethods: 1,
      sessionList: true, sessionResume: true, sessionClose: true, sessionFork: true,
      sessionOptions: true, authStatus: true, quotaStatus: true, imagePrompt: true,
      ...(opts.includeAccountStatus ? {
        accountSections: [
          { title: "ACP 认证状态", source: "ACP auth/status", state: "available" as const,
            checkedAt: "2026-12-19T00:00:00.000Z", metrics: [{ label: "登录状态", value: "未登录" }] },
          { title: "ACP 账户额度", source: "ACP quota/status", state: "available" as const,
            checkedAt: "2026-12-19T00:00:00.000Z", metrics: [{ label: "Plan · 状态", value: "已用尽" }] },
        ],
        accountSummary: { authState: "unauthenticated" as const, quotaExhausted: true, quotaResetsAt: "2099-01-01T00:00:00.000Z" },
      } : {}),
    }),
    execute: async (_tool, opts) => ({ text: JSON.stringify(opts.settings?.sessionOptions ?? {}), sessionId: "m1" }),
  });
  t.after(() => service.close());

  const status = await (await service.request("/api/tools/claude/status?projectId=test")).json();
  assert.deepEqual(status.accountSummary, {
    authState: "unauthenticated", quotaExhausted: true, quotaResetsAt: "2099-01-01T00:00:00.000Z",
  });
  assert.ok(status.sections.some((s: { title: string }) => s.title === "ACP 认证状态"));
  assert.ok(status.sections.some((s: { title: string }) => s.title === "ACP 账户额度"));

  // Safe mode passes HTTP boundary; dangerous/plan modes are rejected with 400.
  const allowed = await service.request("/api/tasks", {
    projectId: "test", toolId: "codex", instruction: "安全模式", sessionOptions: { mode: "workspace-write" },
  }, "mode-ok");
  assert.equal(allowed.status, 201);
  const settled = await readState(service, (await allowed.json()).taskId, 0, "succeeded");
  assert.equal(settled.result.text, JSON.stringify({ mode: "workspace-write" }));

  const allowedHermes = await service.request("/api/tasks", {
    projectId: "test", toolId: "hermes", instruction: "Hermes 安全模式", sessionOptions: { mode: "workspace_session" },
  }, "mode-hermes-ok");
  assert.equal(allowedHermes.status, 201);
  const settledHermes = await readState(service, (await allowedHermes.json()).taskId, 0, "succeeded");
  assert.equal(settledHermes.result.text, JSON.stringify({ mode: "workspace_session" }));

  for (const [toolId, badMode] of [
    ["codex", "agent-full-access"],
    ["codex", "plan"],
    ["claude", "bypassPermissions"],
    ["claude", "plan"],
    ["hermes", "bypassPermissions"],
    ["hermes", "plan"],
  ]) {
    const blocked = await service.request("/api/tasks", {
      projectId: "test", toolId, instruction: "拒绝", sessionOptions: { mode: badMode },
    }, `bad-${toolId}-${badMode}`);
    assert.equal(blocked.status, 400, `${toolId} should reject ${badMode} when approvals are disabled`);
  }
  const blockedCollabPlan = await service.request("/api/tasks", {
    projectId: "test", toolId: "codex", instruction: "拒绝协作计划", sessionOptions: { collaboration_mode: "plan" },
  }, "bad-codex-collab-plan");
  assert.equal(blockedCollabPlan.status, 400);
});

test("自动会话标题不覆盖人工标题，思考/提示/压缩进入过程反馈而不混入正式正文", async t => {
  const config = await fixture(t);
  let emitTitle = "自动标题一";
  const service = await launch(config, {
    execute: async (_tool, opts) => {
      opts.onThought?.("第一段思考");
      opts.onThought?.("第二段思考");
      opts.onNotice?.({ severity: "warning", title: "策略提示", description: "已降级" });
      opts.onCompaction?.({ compactionId: "cmp-1", status: "completed" });
      opts.onSessionInfo?.({ title: emitTitle });
      opts.onAvailableCommands?.([{ name: "compact", description: "压缩上下文" }]);
      opts.onVisibleText?.("正式正文");
      return { text: "正式正文", sessionId: "obs-session" };
    },
  });
  t.after(() => service.close());

  const created = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "one", instruction: "开始",
  }, "obs-1")).json();
  const done = await readState(service, created.taskId, 0, "succeeded");
  assert.equal(done.result.text, "正式正文");
  assert.equal(done.processFeedback?.hasProcess, true);
  assert.equal(done.processFeedback?.parts, undefined);
  const doneParts = (await (await service.request(`/api/tasks/${created.taskId}/assignments/${created.assignmentId}/process-parts`)).json()).parts;
  assert.ok(doneParts.some((p: { type: string; data?: { text?: string } }) =>
    p.type === "data-thought" && p.data?.text === "第一段思考第二段思考"));
  assert.ok(doneParts.some((p: { type: string; data?: { title?: string } }) =>
    p.type === "data-notice" && p.data?.title === "策略提示"));
  assert.ok(doneParts.some((p: { type: string; data?: { status?: string } }) =>
    p.type === "data-compaction" && p.data?.status === "completed"));

  const detail = await (await service.request(`/api/tasks/${created.taskId}`)).json();
  assert.equal(detail.title, "自动标题一");

  // Manual rename must not be overwritten by a subsequent auto title.
  const { workstationUuid } = await (await service.request("/api/bootstrap")).json();
  const renamed = await service.request(`/api/tasks/${created.taskId}/title`, {
    title: "人工标题", expectedTitle: "自动标题一",
  }, "obs-rename", { "x-windrose-expected-workstation": workstationUuid });
  assert.equal(renamed.status, 200);
  emitTitle = "自动标题二";
  await service.request(`/api/tasks/${created.taskId}/assignments`, {
    toolId: "one", instruction: "继续", resumeFromAssignmentId: created.assignmentId,
  }, "obs-2");
  await readState(service, created.taskId, 1, "succeeded");
  const after = await (await service.request(`/api/tasks/${created.taskId}`)).json();
  assert.equal(after.title, "人工标题");

  // Cached availableCommands are exposed via /api/tool-options (not duplicated on live snapshots).
  const liveStatus = await eventSnapshot(service, created.taskId);
  assert.equal(liveStatus.live?.[0]?.availableCommands, undefined);
});

test("Claude 运行期观测的 quota/status_update 补充工具中心与任务阻塞卡片，且 HTTP 边界拦截 collaboration_mode=plan", async t => {
  const config = await fixture(t);
  config.tools = [
    { id: "claude", name: "Claude", command: process.execPath, args: [] },
    { id: "codex", name: "Codex", command: process.execPath, args: [] },
  ];
  let handshakes = 0;
  const service = await launch(config, {
    readHandshake: async (_tool, opts) => {
      handshakes++;
      return {
        agent: "@agentclientprotocol/claude-agent-acp", version: "0.119.2", protocolVersion: 1, authMethods: 1,
        sessionList: true, sessionResume: true, sessionClose: true, sessionFork: true,
        sessionOptions: true, authStatus: true, quotaStatus: true, imagePrompt: true,
        ...(opts.includeAccountStatus ? {
          auth: { state: "authenticated" as const, accounts: [{ label: "Claude Max", active: true }] },
          quota: { pools: [] },
          accountSections: [
            { title: "ACP 账户额度", source: "ACP quota/status", state: "unavailable" as const,
              checkedAt: "2026-12-19T00:00:00.000Z", metrics: [] },
            { title: "ACP 认证状态", source: "ACP auth/status", state: "available" as const,
              checkedAt: "2026-12-19T00:00:00.000Z", metrics: [{ label: "登录状态", value: "已认证" }] },
          ],
          accountSummary: { authState: "authenticated" as const },
        } : {}),
      };
    },
    execute: async (_tool, opts) => {
      opts.onQuotaStatusUpdate?.({
        pools: [{
          poolId: "claude", label: "Plan usage", state: "exhausted",
          meters: [{ meterId: "5h", label: "5小时窗口", usedPercent: 100, status: "exceeded", resetsAt: "2099-04-01T00:00:00.000Z" }],
        }],
      });
      throw new ToolFailure("工具执行失败（账户额度已用尽）");
    },
  });
  t.after(() => service.close());

  // HTTP boundary rejects unknown collaboration_mode while allowing plan in Phase 2.
  const badCollab = await service.request("/api/tasks", {
    projectId: "test", toolId: "codex", instruction: "非法协作", sessionOptions: { collaboration_mode: "bypass" },
  }, "collab-bad");
  assert.equal(badCollab.status, 400);

  // Before any live turn, Claude stateless quota/status has no pools -> unavailable, no false alarm.
  const initialStatus = await (await service.request("/api/tools/claude/status?projectId=test")).json();
  assert.equal(initialStatus.accountSummary?.quotaExhausted, undefined);

  // A live turn observes quota/status_update; both tool center and task blocker card reflect it without extra probes.
  const failed = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "claude", instruction: "触发限额",
  }, "claude-quota")).json();
  await readState(service, failed.taskId, 0, "failed");

  const handshakesBeforeTask = handshakes;
  const detail = await (await service.request(`/api/tasks/${failed.taskId}`)).json();
  assert.equal(handshakes, handshakesBeforeTask);
  assert.equal(detail.accountAlerts?.claude?.authState, "authenticated");
  assert.equal(detail.accountAlerts?.claude?.quotaExhausted, true);
  assert.equal(detail.accountAlerts?.claude?.quotaResetsAt, "2099-04-01T00:00:00.000Z");
  assert.equal(detail.accountAlerts?.claude?.quotaRemainingSummary, "5小时窗口剩余 0%");
  assert.ok(typeof detail.accountAlerts?.claude?.checkedAt === "string");

  await new Promise(resolve => setTimeout(resolve, 10));
  const updatedStatus = await (await service.request("/api/tools/claude/status?projectId=test&refresh=1")).json();
  assert.equal(updatedStatus.accountSummary?.quotaExhausted, true);
  assert.equal(updatedStatus.accountSummary?.quotaResetsAt, "2099-04-01T00:00:00.000Z");
  assert.equal(updatedStatus.accountSummary?.quotaCheckedAt, detail.accountAlerts?.claude?.quotaCheckedAt);
  assert.ok(typeof updatedStatus.accountSummary?.authCheckedAt === "string");
  assert.notEqual(updatedStatus.accountSummary?.authCheckedAt, updatedStatus.accountSummary?.quotaCheckedAt);
  const quotaSection = updatedStatus.sections.find((s: { title: string }) => s.title === "ACP 账户额度");
  assert.equal(quotaSection.state, "available");
  assert.match(quotaSection.source, /quota\/status_update/);
});

test("新观测的掉登录/耗尽与空池重置不被旧缓存握手覆盖", async t => {
  const config = await fixture(t);
  config.tools = [{ id: "codex", name: "Codex", command: process.execPath, args: [] }];
  let phase = "exhaust";
  const service = await launch(config, {
    readHandshake: async (_tool, opts) => ({
      agent: "@agentclientprotocol/codex-acp", version: "2.18.0", protocolVersion: 1, authMethods: 1,
      sessionList: true, sessionResume: true, sessionClose: true, sessionFork: true,
      authStatus: true, quotaStatus: true, imagePrompt: true,
      ...(opts.includeAccountStatus ? {
        auth: { state: "authenticated" as const, accounts: [{ label: "ChatGPT Pro", active: true }] },
        quota: {
          pools: [{ poolId: "codex", state: "available" as const,
            meters: [{ meterId: "primary", label: "周窗口", usedPercent: 20, resetsAt: "2099-05-01T00:00:00.000Z" }] }],
        },
        accountSections: [
          { title: "ACP 账户额度", source: "ACP quota/status", state: "available" as const,
            checkedAt: "2026-12-19T00:00:00.000Z", metrics: [{ label: "codex · 状态", value: "可用" }] },
          { title: "ACP 认证状态", source: "ACP auth/status", state: "available" as const,
            checkedAt: "2026-12-19T00:00:00.000Z", metrics: [{ label: "登录状态", value: "已认证" }] },
        ],
        accountSummary: { authState: "authenticated" as const, quotaExhausted: false },
      } : {}),
    }),
    execute: async (_tool, opts) => {
      if (phase === "exhaust") {
        opts.onAuthStatusUpdate?.({ state: "unauthenticated", accounts: [] });
        opts.onQuotaStatusUpdate?.({
          pools: [{ poolId: "codex", state: "exhausted",
            meters: [{ meterId: "primary", label: "周窗口", usedPercent: 100, status: "exceeded", resetsAt: "2099-05-01T00:00:00.000Z" }] }],
        });
        throw new ToolFailure("需要身份认证");
      }
      opts.onAuthStatusUpdate?.({ state: "authenticated", accounts: [{ label: "ChatGPT Pro", active: true }] });
      opts.onQuotaStatusUpdate?.({ pools: [] });
      return { text: "recovered", sessionId: "s-ok" };
    },
  });
  t.after(() => service.close());

  // 1. Prime cached handshake with authenticated + available (valid for 60s).
  const initial = await (await service.request("/api/tools/codex/status?projectId=test")).json();
  assert.equal(initial.accountSummary?.authState, "authenticated");
  assert.equal(initial.accountSummary?.quotaExhausted, false);

  // 2. Newer runtime observation reports unauthenticated + exhausted -> MUST beat the older cached handshake!
  const first = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "codex", instruction: "失败",
  }, "stale-1")).json();
  await readState(service, first.taskId, 0, "failed");
  const detail = await (await service.request(`/api/tasks/${first.taskId}`)).json();
  assert.equal(detail.accountAlerts?.codex?.authState, "unauthenticated");
  assert.equal(detail.accountAlerts?.codex?.quotaExhausted, true);
  const statusBeforeClear = await eventSnapshot(service, first.taskId);
  assert.equal(statusBeforeClear.accountAlerts?.codex?.authState, "unauthenticated");
  assert.equal(statusBeforeClear.accountAlerts?.codex?.quotaExhausted, true);

  // 3. Newer runtime empty-pool quota/status_update clears the exhausted alert, and events reflect it without version change.
  phase = "clear";
  const second = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "codex", instruction: "恢复",
  }, "stale-2")).json();
  await readState(service, second.taskId, 0, "succeeded");
  const statusAfterClear = await eventSnapshot(service, first.taskId);
  assert.equal(statusAfterClear.version, statusBeforeClear.version);
  assert.equal(statusAfterClear.accountAlerts, undefined);
  const afterClear = await (await service.request(`/api/tasks/${first.taskId}`)).json();
  assert.equal(afterClear.accountAlerts?.codex, undefined);
});

test("握手进行期间到达的运行期 quota/status_update 不被后返回的旧握手覆盖", async t => {
  const config = await fixture(t);
  config.tools = [{ id: "codex", name: "Codex", command: process.execPath, args: [] }];
  let releaseHandshake!: () => void;
  const handshakeGate = new Promise<void>(resolve => { releaseHandshake = resolve; });
  let handshakeStarted!: () => void;
  const startedGate = new Promise<void>(resolve => { handshakeStarted = resolve; });
  const service = await launch(config, {
    readHandshake: async (_tool, opts) => {
      if (opts.includeAccountStatus) {
        handshakeStarted();
        await handshakeGate;
      }
      return {
        agent: "@agentclientprotocol/codex-acp", version: "2.18.0", protocolVersion: 1, authMethods: 1,
        sessionList: true, sessionResume: true, sessionClose: true, sessionFork: true,
        authStatus: true, quotaStatus: true, imagePrompt: true,
        ...(opts.includeAccountStatus ? {
          auth: { state: "authenticated" as const, accounts: [{ label: "ChatGPT Pro", active: true }] },
          quota: {
            pools: [{ poolId: "codex", state: "available" as const,
              meters: [{ meterId: "5h", label: "5小时窗口", usedPercent: 10, resetsAt: "2099-05-01T00:00:00.000Z" }] }],
          },
          accountSections: [
            { title: "ACP 账户额度", source: "ACP quota/status", state: "available" as const,
              checkedAt: "2026-12-19T00:00:00.000Z", metrics: [{ label: "codex · 状态", value: "可用" }] },
          ],
          accountSummary: { authState: "authenticated" as const, quotaExhausted: false },
        } : {}),
      };
    },
    execute: async (_tool, opts) => {
      opts.onQuotaStatusUpdate?.({
        pools: [{ poolId: "codex", state: "exhausted",
          meters: [{ meterId: "5h", label: "5小时窗口", usedPercent: 100, status: "exceeded", resetsAt: "2099-05-01T00:00:00.000Z" }] }],
      });
      throw new ToolFailure("额度用尽");
    },
  });
  t.after(() => service.close());

  // Start status handshake (captures earlier probeStartedSeq) and hold it in flight.
  const slowHandshake = service.request("/api/tools/codex/status?projectId=test&refresh=1");
  await startedGate;
  // While the handshake is in flight, a live turn observes quota exhausted.
  const failed = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "codex", instruction: "触发耗尽",
  }, "race-1")).json();
  await readState(service, failed.taskId, 0, "failed");
  // Now let the earlier handshake complete; its older "available" quota must NOT overwrite the newer exhausted observation.
  releaseHandshake();
  const status = await (await slowHandshake).json();
  assert.equal(status.accountSummary?.quotaExhausted, true);
  const taskStatus = await eventSnapshot(service, failed.taskId);
  assert.equal(taskStatus.accountAlerts?.codex?.quotaExhausted, true);
});

test("Phase 2：运行中 Steer 严格按 outcome 分流，处理 injected、promptRequired 串行补发、停止竞态与结果未知", async t => {
  const config = await fixture(t);
  config.tools = [{ id: "codex", name: "Codex", command: process.execPath, args: [] }];
  const firstRelease = Promise.withResolvers<void>();
  const steerStarted = Promise.withResolvers<void>();
  let mode: "injected" | "promptRequired" | "promptRequiredDuringStop" | "unknown" = "injected";
  const prompts: string[] = [];
  let injectedSteerCalls = 0;
  let unknownSteerCalls = 0;
  const steerGate = Promise.withResolvers<void>();
  const service = await launch(config, {
    execute: async (_tool, opts) => {
      prompts.push(opts.prompt);
      opts.workspace.bindSession(opts.workspace.cwd, []);
      if (prompts.length === 1) {
        opts.onSession?.("steer-s1");
        opts.onReady?.();
        opts.onTurnHandle?.({
          sessionId: "steer-s1",
          steeringSupported: true,
          async steer(text) {
            if (mode === "injected") {
              injectedSteerCalls++;
              return { outcome: "injected" };
            }
            if (mode === "promptRequired") return { outcome: "promptRequired", reason: "noRunningTurn" };
            if (mode === "promptRequiredDuringStop") {
              steerStarted.resolve();
              await steerGate.promise;
              return { outcome: "promptRequired", reason: "noRunningTurn" };
            }
            unknownSteerCalls++;
            await delay(30);
            return { outcome: "unknown", message: "timeout" };
          },
        });
        await Promise.race([firstRelease.promise, delay(5000, undefined, { signal: opts.signal, ref: false })]);
        opts.onTurnHandle?.(undefined);
        if (opts.signal?.aborted) throw new ToolAbortError("工具执行已中止");
        return { text: "turn-1", sessionId: "steer-s1" };
      }
      return { text: `follow:${opts.prompt}`, sessionId: "steer-s1" };
    },
  });
  t.after(() => service.close());

  const created = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "codex", instruction: "初始任务",
  }, "steer-task-1")).json();
  await readState(service, created.taskId, 0, "running");

  // 1. injected (including Claude deferred injected during pending approval): 200, recorded in live parts, NO new assignment.
  const injected = await service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: "改成用 vitest" }, "steer-inj-1");
  assert.equal(injected.status, 200);
  assert.equal((await injected.json()).outcome, "injected");
  // Idempotent replay does not re-send.
  const replay = await service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: "改成用 vitest" }, "steer-inj-1");
  assert.equal(replay.status, 200);
  assert.equal((await (await service.request(`/api/tasks/${created.taskId}`)).json()).assignments.length, 1);

  // 1b. Long injected steer records truncation flag on data-steer.
  const longText = "x".repeat(2500);
  const injectedLong = await service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: longText }, "steer-inj-long");
  assert.equal(injectedLong.status, 200);

  // 1c. SQLite write lock causes receipt save failure (503) AFTER handle.steer succeeded -> retry with same key MUST NOT call handle.steer twice!
  const beforeLockCalls = injectedSteerCalls;
  const locker = new DatabaseSync(config.databasePath);
  locker.exec("BEGIN IMMEDIATE");
  let lockAttemptStatus = 0;
  try {
    const lockedRes = await service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: "锁冲突重试一次" }, "steer-lock-1");
    lockAttemptStatus = lockedRes.status;
  } finally {
    locker.exec("ROLLBACK");
    locker.close();
  }
  assert.equal(lockAttemptStatus, 503);
  assert.equal(injectedSteerCalls, beforeLockCalls + 1);
  // 65 subsequent persisted steers MUST NOT evict the unpersisted steer-lock-1 outcome!
  for (let i = 0; i < 65; i++) {
    const ok = await service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: `正常纠偏-${i}` }, `steer-ok-${i}`);
    assert.equal(ok.status, 200);
  }
  assert.equal(injectedSteerCalls, beforeLockCalls + 1 + 65);
  const afterLockRes = await service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: "锁冲突重试一次" }, "steer-lock-1");
  assert.equal(afterLockRes.status, 200);
  assert.equal((await afterLockRes.json()).outcome, "injected");
  assert.equal(injectedSteerCalls, beforeLockCalls + 1 + 65);

  // 2. unknown outcome: 503 STEER_OUTCOME_UNKNOWN, NO fallback queued, AND concurrent/retried same key MUST NOT execute steer twice!
  mode = "unknown";
  const [unknownA, unknownB] = await Promise.all([
    service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: "未知结果" }, "steer-unk-1"),
    service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: "未知结果" }, "steer-unk-1"),
  ]);
  assert.equal(unknownA.status, 503);
  assert.equal(unknownB.status, 503);
  assert.equal((await unknownA.json()).errorCode, "STEER_OUTCOME_UNKNOWN");
  assert.equal((await unknownB.json()).errorCode, "STEER_OUTCOME_UNKNOWN");
  assert.equal(unknownSteerCalls, 1);
  const unknownRetry = await service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: "未知结果" }, "steer-unk-1");
  assert.equal(unknownRetry.status, 503);
  assert.equal(unknownSteerCalls, 1);
  assert.equal((await (await service.request(`/api/tasks/${created.taskId}`)).json()).assignments.length, 1);

  // 3. promptRequired: queues follow-up that waits for turn 1 to finish before running on steer-s1.
  mode = "promptRequired";
  const queuedRes = await service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: "下一轮再做" }, "steer-q-1");
  assert.equal(queuedRes.status, 202);
  const queuedBody = await queuedRes.json();
  assert.equal(queuedBody.outcome, "queued");
  // Still queued while turn 1 is running!
  await delay(50);
  const whileRunning = await (await service.request(`/api/tasks/${created.taskId}`)).json();
  assert.equal(whileRunning.assignments[1].state, "queued");
  // Release turn 1 -> turn 2 runs serially on the same session.
  firstRelease.resolve();
  const secondSettled = await readState(service, created.taskId, 1, "succeeded");
  assert.equal(secondSettled.result.text, "follow:下一轮再做");
  const detailAfter = await (await service.request(`/api/tasks/${created.taskId}`)).json();
  assert.equal(detailAfter.assignments[0].processFeedback?.hasProcess, true);
  const steerParts = (await (await service.request(`/api/tasks/${created.taskId}/assignments/${created.assignmentId}/process-parts`)).json()).parts;
  assert.ok(steerParts.some((p: { type: string; data?: { text?: string } }) =>
    p.type === "data-steer" && p.data?.text === "改成用 vitest"));
  assert.ok(steerParts.some((p: { type: string; data?: { text?: string; truncated?: boolean } }) =>
    p.type === "data-steer" && p.data?.text?.length === 2000 && p.data?.truncated === true));

  // 4. Stop race: stop requested while _session/steering is in flight returning promptRequired MUST NOT enqueue a fallback!
  const stopRelease = Promise.withResolvers<void>();
  const service2 = await launch(await fixture(t), {
    execute: async (_tool, opts) => {
      opts.onSession?.("steer-s2");
      opts.onReady?.();
      opts.onTurnHandle?.({
        sessionId: "steer-s2",
        steeringSupported: true,
        async steer() {
          steerStarted.resolve();
          await steerGate.promise;
          return { outcome: "promptRequired", reason: "noRunningTurn" };
        },
      });
      await Promise.race([stopRelease.promise, delay(5000, undefined, { signal: opts.signal, ref: false })]);
      opts.onTurnHandle?.(undefined);
      throw new ToolAbortError("工具执行已中止");
    },
  });
  t.after(() => service2.close());
  const task2 = await (await service2.request("/api/tasks", {
    projectId: "test", toolId: "one", instruction: "将被停止",
  }, "steer-stop-task")).json();
  await readState(service2, task2.taskId, 0, "running");
  mode = "promptRequiredDuringStop";
  const steerPromise = service2.request(`/api/assignments/${task2.assignmentId}/steer`, { instruction: "不要复活" }, "steer-stop-1");
  await steerStarted.promise;
  const stopRes = await service2.request(`/api/assignments/${task2.assignmentId}/stop`, {}, "stop-it");
  assert.equal(stopRes.status, 202);
  steerGate.resolve();
  const racedSteer = await steerPromise;
  assert.equal(racedSteer.status, 409);
  assert.equal((await racedSteer.json()).errorCode, "ASSIGNMENT_STOPPING");
  await readState(service2, task2.taskId, 0, "interrupted");
  assert.equal((await (await service2.request(`/api/tasks/${task2.taskId}`)).json()).assignments.length, 1);
});

test("Phase 2：审批绑定具体 optionId 拦截越权选项，且表单 elicitation 校验并回传内容", async t => {
  const config = await fixture(t);
  const tls = await tlsFixture(config.projects[0].cwd);
  const remote = await reservePort();
  const proxySecret = "s".repeat(64);
  config.publicOrigin = "https://windrose.example.test";
  config.remotePort = remote.port;
  config.remoteToolApprovals = true;
  config.tools = [{ id: "claude", name: "Claude", command: process.execPath, args: [] }];
  await remote.close();
  const decisions: unknown[] = [];
  const elicitations: unknown[] = [];
  const service = await launch(config, {
    remoteTls: tls,
    proxySecret,
    execute: async (_tool, opts) => {
      opts.onSession?.("cl-s1");
      opts.onReady?.();
      const decision = await opts.onApproval!({
        kind: "plan",
        title: "Exit plan mode?",
        plan: "1. Update module",
        options: [
          { optionId: "exit-plan-accept-edits", name: "Auto-accept edits", kind: "allow_always", scope: "plan_accept_edits", elevated: true },
          { optionId: "exit-plan-default", name: "Manual", kind: "allow_once", scope: "plan_default" },
          { optionId: "reject", name: "Keep planning", kind: "reject_once", scope: "reject" },
        ],
      }, opts.signal!);
      decisions.push(decision);
      const formReply = await opts.onElicitation!({
        message: "选择发布环境",
        fields: [
          { name: "env", type: "string", required: true, options: [{ value: "staging", label: "预发" }] },
          { name: "retries", type: "integer", required: false, minimum: 1, maximum: 5 },
        ],
      }, opts.signal!);
      elicitations.push(formReply);
      return { text: "plan-and-form-done", sessionId: "cl-s1" };
    },
  });
  t.after(() => service.close());
  const secured = remoteRequests(remote.port, tls.cert);
  const authenticated = { "x-windrose-proxy-secret": proxySecret, origin: config.publicOrigin };
  const remoteReq = (path: string, body?: object, key?: string) => secured(path, body, key, authenticated);

  const createdRes = await remoteReq("/api/tasks", {
    projectId: "test", toolId: "claude", instruction: "先规划后提问", sessionOptions: { mode: "plan" },
  }, "phase2-perm-form");
  assert.equal(createdRes.status, 201);
  const created = await createdRes.json();
  // Wait for pending approval on remote events.
  let approvalReqId = "";
  for (let i = 0; i < 40; i++) {
    const st = await remoteEventSnapshot(remote.port, tls.cert, created.taskId, authenticated);
    if (st.liveAssignments?.[0]?.approval?.requestId) {
      approvalReqId = st.liveAssignments[0].approval.requestId;
      break;
    }
    await delay(25);
  }
  assert.ok(approvalReqId);
  // Forbidden bypass optionId is rejected with 400 and does NOT settle the approval.
  const forbidden = await remoteReq(`/api/assignments/${created.assignmentId}/approvals/${approvalReqId}`, {
    decision: "select", optionId: "exit-plan-bypass",
  }, "perm-bad");
  assert.equal(forbidden.status, 400);
  assert.equal((await forbidden.json()).errorCode, "TOOL_APPROVAL_OPTION_FORBIDDEN");
  // Allowed optionId succeeds and passes exact optionId.
  const accepted = await remoteReq(`/api/assignments/${created.assignmentId}/approvals/${approvalReqId}`, {
    decision: "select", optionId: "exit-plan-accept-edits",
  }, "perm-ok");
  assert.equal(accepted.status, 202);

  // Wait for pending elicitation on local events.
  let elicitReqId = "";
  for (let i = 0; i < 40; i++) {
    const st = await eventSnapshot(service, created.taskId);
    if (st.liveAssignments?.[0]?.elicitation?.requestId) {
      elicitReqId = st.liveAssignments[0].elicitation.requestId;
      break;
    }
    await delay(25);
  }
  assert.ok(elicitReqId);
  // Invalid content (unknown field / missing required) rejected with 400.
  const badForm = await service.request(`/api/assignments/${created.assignmentId}/elicitations/${elicitReqId}`, {
    action: "accept", content: { extra: "nope" },
  }, "form-bad");
  assert.equal(badForm.status, 400);
  const goodForm = await service.request(`/api/assignments/${created.assignmentId}/elicitations/${elicitReqId}`, {
    action: "accept", content: { env: "staging", retries: 2 },
  }, "form-ok");
  assert.equal(goodForm.status, 202);

  const final = await readState(service, created.taskId, 0, "succeeded");
  assert.equal(final.result.text, "plan-and-form-done");
  assert.deepEqual(decisions, [{ outcome: "selected", optionId: "exit-plan-accept-edits" }]);
  assert.deepEqual(elicitations, [{ action: "accept", content: { env: "staging", retries: 2 } }]);
});

test("Phase 2：基于 cursor_update 的定点分叉按游标对应历史轮次建立记忆继承截止点，不漏注游标之后的 delta 记忆", async t => {
  const config = await fixture(t);
  const root = join(dirname(config.databasePath), "memory");
  config.memory = { enabled: true, readOnly: true, root };
  await mkdir(join(root, "system"), { recursive: true });
  await mkdir(join(root, "intentions"), { recursive: true });
  await writeFile(join(root, "system", "USER.md"), "关于 alpha 协议的关键约束 ALPHA_TOKEN_111\n");
  await writeFile(join(root, "intentions", "active.yaml"),
    "- id: beta-rule\n  intent: 关于 beta 模块的关键约束 BETA_TOKEN_222\n  scope: global\n  status: active\n  trigger: {type: project_open}\n");
  config.tools = [{ id: "claude", name: "Claude", command: process.execPath, args: [] }];
  const prompts: string[] = [];
  const forkCursors: (string | undefined)[] = [];
  let branchCount = 0;
  let handshakeCalls = 0;
  let failNextCursorFork = false;
  const parallelRelease = Promise.withResolvers<void>();
  const service = await launch(config, {
    readHandshake: async () => {
      handshakeCalls++;
      return {
        agent: "@agentclientprotocol/claude-agent-acp", version: "0.119.2", protocolVersion: 1, authMethods: 1,
        sessionList: true, sessionResume: true, sessionClose: true, sessionFork: true, imagePrompt: true,
      };
    },
    execute: async (_tool, opts) => {
      if (opts.prompt.includes("并行干扰任务")) {
        opts.onReady?.();
        await parallelRelease.promise;
        return { text: "parallel-done", sessionId: "parallel-s" };
      }
      if (opts.fork && failNextCursorFork) {
        failNextCursorFork = false;
        throw new ToolFailure("首次定点分叉前连接失败", false, "starting");
      }
      opts.onPromptAttempt?.();
      prompts.push(opts.prompt);
      if (opts.fork) {
        forkCursors.push(opts.resume?.cursorId);
        const branchId = `branch-from-turn1-${++branchCount}`;
        opts.fork.onRequest();
        opts.fork.onCreated(branchId);
        return { text: `branch-${branchCount}-ok`, sessionId: branchId, cursor: { cursorId: `after:b${branchCount}`, position: "after" } };
      }
      if (!opts.resume) {
        return { text: "turn1-ok", sessionId: "parent-s", cursor: { cursorId: "after:t1", position: "after" } };
      }
      if (opts.resume.sessionId === "parent-s") {
        return { text: "turn2-ok", sessionId: "parent-s", cursor: { cursorId: "after:t2", position: "after" } };
      }
      return { text: "branch-follow-ok", sessionId: opts.resume.sessionId };
    },
  });
  t.after(() => service.close());

  const items = (await (await service.request("/api/memory/items")).json()).items as { id: string; path: string }[];
  const alphaId = items.find(item => item.path === "system/USER.md")?.id;
  const betaId = items.find(item => item.id === "beta-rule")?.id;
  assert.ok(alphaId && betaId);

  // Start an independent parallel task BEFORE Turn 1 (lower assignments.rowid), then let it finish AFTER Turn 2 (higher results.rowid)!
  const parallel = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "claude", instruction: "并行干扰任务",
  }, "cf-parallel")).json();
  await readState(service, parallel.taskId, 0, "running");

  // Turn 1: injects ONLY alphaId (exclude betaId), records cursor after:t1.
  const t1 = await (await service.request("/api/tasks/context", {
    projectId: "test", toolId: "claude", instruction: "第一轮只看 alpha",
    context: { pinIds: [alphaId], excludeIds: [betaId] },
  }, "cf-t1")).json();
  await readState(service, t1.taskId, 0, "succeeded");
  assert.ok(prompts[0].includes("ALPHA_TOKEN_111"));
  assert.ok(!prompts[0].includes("BETA_TOKEN_222"));

  // Turn 2 on parent-s: injects betaId AFTER after:t1.
  const t2 = await (await service.request(`/api/tasks/${t1.taskId}/assignments/context`, {
    toolId: "claude", instruction: "第二轮引入 beta", resumeFromAssignmentId: t1.assignmentId,
    context: { pinIds: [betaId] },
  }, "cf-t2")).json();
  await readState(service, t1.taskId, 1, "succeeded");
  assert.ok(prompts[1].includes("BETA_TOKEN_222"));

  // Now finish the earlier-started parallel task AFTER Turn 2 so its results.rowid > Turn 2's results.rowid!
  parallelRelease.resolve();
  await readState(service, parallel.taskId, 0, "succeeded");

  // Verify task detail exposes cursorId and canCursorFork on Turn 1 WITHOUT triggering any cold handshake!
  const detail = await (await service.request(`/api/tasks/${t1.taskId}`)).json();
  assert.equal(detail.assignments[0].cursorId, "after:t1");
  assert.equal(detail.assignments[0].canCursorFork, true);
  assert.equal(handshakeCalls, 0);

  // Fork 1 from Turn 1's earlier cursor (after:t1) asking for betaId -> MUST inject BETA_TOKEN_222 (NOT treat Turn 2's beta as seen),
  // while alphaId from Turn 1 IS inherited and deduplicated!
  const forked = await (await service.request(`/api/tasks/${t1.taskId}/assignments/fork/context`, {
    toolId: "claude", instruction: "从第一轮分叉后处理 beta",
    forkFromAssignmentId: t1.assignmentId, cursorId: "after:t1", context: { pinIds: [alphaId, betaId] },
  }, "cf-fork")).json();
  assert.ok(forked.assignmentId);
  await readState(service, t1.taskId, 2, "succeeded");
  assert.deepEqual(forkCursors, ["after:t1"]);
  assert.ok(prompts[2].includes("BETA_TOKEN_222"), "首次定点分叉不得将游标后轮次的记忆B误判为已见过");
  assert.ok(!prompts[2].includes("ALPHA_TOKEN_111"), "首次定点分叉应正确继承游标前轮次的记忆A");

  // Fork 2 from Turn 1 WITHOUT betaId, then resume branch asking for betaId -> STILL injects BETA_TOKEN_222!
  const forked2 = await (await service.request(`/api/tasks/${t1.taskId}/assignments/fork/context`, {
    toolId: "claude", instruction: "先整理一下目录结构",
    forkFromAssignmentId: t1.assignmentId, cursorId: "after:t1", context: { excludeIds: [betaId] },
  }, "cf-fork-2")).json();
  await readState(service, t1.taskId, 3, "succeeded");
  const branchFollowUp = await (await service.request(`/api/tasks/${t1.taskId}/assignments/context`, {
    toolId: "claude", instruction: "现在检查 beta 模块约束",
    resumeFromAssignmentId: forked2.assignmentId, context: { pinIds: [betaId] },
  }, "cf-fork-2-next")).json();
  await readState(service, t1.taskId, 4, "succeeded");
  assert.ok(prompts[4].includes("BETA_TOKEN_222"), "新分支后续轮次也不得把父会话游标后的记忆B误判为已继承");
  assert.ok(branchFollowUp.assignmentId);

  // Fork 3 fails before session/fork, then retries via forkRecovery WITHOUT passing cursorId -> MUST preserve cursorId & memory cutoff!
  failNextCursorFork = true;
  const failedFork = await (await service.request(`/api/tasks/${t1.taskId}/assignments/fork/context`, {
    toolId: "claude", instruction: "失败后重试定点分叉",
    forkFromAssignmentId: t1.assignmentId, cursorId: "after:t1", context: { pinIds: [alphaId, betaId] },
  }, "cf-fork-fail")).json();
  await readState(service, t1.taskId, 5, "failed");
  const retriedFork = await (await service.request(`/api/tasks/${t1.taskId}/assignments/fork/context`, {
    toolId: "claude", instruction: "重试定点分叉处理 beta",
    forkFromAssignmentId: failedFork.assignmentId, context: { pinIds: [alphaId, betaId] },
  }, "cf-fork-retry")).json();
  assert.ok(retriedFork.assignmentId);
  await readState(service, t1.taskId, 6, "succeeded");
  assert.deepEqual(forkCursors, ["after:t1", "after:t1", "after:t1"]);
  assert.ok(prompts[5].includes("BETA_TOKEN_222"), "定点分叉失败重试后仍不得把游标后的记忆B误判为已见过");
  assert.ok(!prompts[5].includes("ALPHA_TOKEN_111"), "定点分叉失败重试后仍应继承游标前轮次的记忆A");
});

test("ACP v2 优雅停止等待请求级取消期间，总览和审批接口均不再受理原审批", { timeout: 15_000 }, async t => {
  const config = await fixture(t);
  config.timeoutMs = 5000;
  const tls = await tlsFixture(config.projects[0].cwd);
  const remote = await reservePort();
  const proxySecret = "approval-stop-fixture-secret";
  config.publicOrigin = "https://windrose.example.test";
  config.remotePort = remote.port;
  config.remoteToolApprovals = true;
  config.codexGracefulStop = true;
  const gate = join(config.projects[0].cwd, "cancel-gate");
  config.tools = [{ id: "codex", name: "Codex", command: process.execPath, acpVersion: 2,
    args: ["--input-type=module", "-e", `
    import { createInterface } from "node:readline";
    import { existsSync } from "node:fs";
    const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
    const notify = (method, params) => send({ method, params });
    const update = update => notify("session/update", { sessionId: "s", update });
    const state = (state, stopReason) => update({ sessionUpdate: "state_update", state, stopReason });
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ id, result });
      if (method === "initialize") reply({ protocolVersion: 2,
        info: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" }, capabilities: { session: {} } });
      else if (method === "session/new") { reply({ sessionId: "s" }); state("idle"); }
      else if (method === "session/prompt") {
        state("running");
        update({ sessionUpdate: "user_message", messageId: "u", content: params.prompt });
        reply({ messageId: "u" });
        state("requires_action");
        send({ id: "approval", method: "session/request_permission", params: {
          sessionId: "s", title: "运行 pwd", subject: { type: "tool_call", toolCall: {
            toolCallId: "call", kind: "execute", status: "pending", rawInput: { command: "pwd", cwd: process.cwd() }
          } }, options: [{ optionId: "allow_once", name: "允许本次", kind: "allow_once" }]
        } });
      } else if (method === "session/cancel") {
        const timer = setInterval(() => {
          if (!existsSync(process.argv[1])) return;
          clearInterval(timer);
          notify("$/cancel_request", { requestId: "approval" });
          state("idle", "cancelled");
        }, 10);
      } else if (id !== undefined && method) reply({});
    }
  `, gate] }];
  await remote.close();
  const service = await launch(config, { remoteTls: tls, proxySecret });
  try {
    const secured = remoteRequests(remote.port, tls.cert);
    const authenticated = { "x-windrose-proxy-secret": proxySecret, origin: config.publicOrigin };
    const remoteCall = (path: string, body?: object, key?: string) => secured(path, body, key, authenticated);
    const created = await remoteCall("/api/tasks", {
      projectId: "test", toolId: "codex", instruction: "启动受控任务",
    }, "approval-stop-start");
    assert.equal(created.status, 201);
    const { taskId, assignmentId } = await created.json();
    let approval;
    for (let i = 0; i < 150; i++) {
      approval = (await remoteEventSnapshot(remote.port, tls.cert, taskId, authenticated)).liveAssignments[0]?.approval;
      if (approval) break;
      await delay(20);
    }
    assert.ok(approval);
    assert.equal((await (await remoteCall("/api/overview")).json()).pendingApprovals[0].requestId, approval.requestId);
    assert.equal((await remoteCall(`/api/assignments/${assignmentId}/stop`, {}, "approval-stop-intent")).status, 202);
    const stopping = (await remoteEventSnapshot(remote.port, tls.cert, taskId, authenticated)).liveAssignments[0];
    assert.equal(stopping.stopRequested, true);
    assert.equal(stopping.approval, undefined);
    assert.equal(stopping.approvalPending, undefined);
    assert.deepEqual((await (await remoteCall("/api/overview")).json()).pendingApprovals, []);
    assert.equal((await remoteCall(`/api/assignments/${assignmentId}/approvals/${approval.requestId}`, {
      decision: "allow",
    }, "approval-stop-rejected")).status, 409);
    await writeFile(gate, "");
    await readState(service, taskId, 0, "interrupted");
  } finally {
    await writeFile(gate, "");
    await service.close();
  }
});

test("ACP v2 插入前优雅停止不保存拒绝回执，执行错误保留插入证据和失败阶段", async t => {
  const config = await fixture(t);
  config.timeoutMs = 5000;
  config.codexGracefulStop = true;
  config.tools = [{ id: "codex", name: "Codex", command: process.execPath, acpVersion: "auto",
    args: ["--input-type=module", "-e", `
    import { createInterface } from "node:readline";
    const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
    const sessionId = crypto.randomUUID();
    const update = update => send({ method: "session/update", params: { sessionId, update } });
    let promptId;
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ id, result });
      if (method === "initialize") reply({ protocolVersion: 2,
        info: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" }, capabilities: { session: {} } });
      else if (method === "session/new") { reply({ sessionId }); update({ sessionUpdate: "state_update", state: "idle" }); }
      else if (method === "session/prompt") {
        promptId = id;
        if (params.prompt.some(block => block.text?.includes("ERROR_MARKER"))) {
          reply({ messageId: "inserted" });
          update({ sessionUpdate: "user_message", messageId: "inserted", content: params.prompt });
          update({ sessionUpdate: "state_update", state: "running" });
          update({ sessionUpdate: "state_update", state: "idle", stopReason: "error",
            error: { code: -32603, message: "fixture failure" } });
        }
      } else if (method === "session/cancel") {
        send({ id: promptId, error: { code: -32800, message: "cancelled before insertion" } });
      } else if (id !== undefined && method) reply({});
    }
  `] }];
  const service = await launch(config);
  t.after(() => service.close());
  const create = async (instruction: string) => {
    const response = await service.request("/api/tasks", { projectId: "test", toolId: "codex", instruction }, instruction);
    assert.equal(response.status, 201);
    return response.json();
  };
  const { taskId, assignmentId } = await create("STOP_MARKER");
  for (let i = 0; i < 150; i++) {
    if ((await (await service.request(`/api/tasks/${taskId}`)).json()).assignments[0].promptSentAt) break;
    await delay(20);
  }
  assert.equal((await service.request(`/api/assignments/${assignmentId}/stop`, {}, "stop-before-insert")).status, 202);
  const stopped = await readState(service, taskId, 0, "interrupted");
  assert.ok(stopped.promptSentAt);
  assert.equal(stopped.promptAcceptedAt, undefined);
  assert.equal(stopped.promptRejectedCode, undefined);
  assert.equal(stopped.error, "已手动停止执行");

  const failed = await readState(service, (await create("ERROR_MARKER")).taskId, 0, "failed");
  assert.equal(failed.promptMessageId, "inserted");
  assert.equal(failed.failureStage, "running");
  assert.match(failed.error, /-32603.*fixture failure/);
});

test("父答复先交付，子级审批、表单、幂等取消和同会话排队互不干扰", async t => {
  const config = await fixture(t);
  const tls = await tlsFixture(config.projects[0].cwd);
  const port = await reservePort();
  config.remotePort = port.port;
  config.publicOrigin = "https://windrose.example.test";
  config.remoteToolApprovals = true;
  const proxySecret = "subagent-approval-test-secret";
  const ready = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const children = ["A", "B"].map(title => ({
    childKey: randomUUID(), parentId: "parent", sessionId: title, title, text: "",
    state: "requires_action" as const, generation: 1, cancelSupported: true,
  }));
  let runs = 0;
  let cancellations = 0;
  const decisions: unknown[] = [];
  await port.close();
  const service = await launch(config, { proxySecret, remoteTls: tls, execute: async (_, opts) => {
    runs++;
    opts.onSession?.("parent");
    opts.onReady?.();
    if (runs > 1) return { text: "next", sessionId: "parent" };
    opts.onProtocol?.(2);
    opts.onSubagentHandle?.({ async cancel(key, generation) {
      assert.equal(key, children[0].childKey);
      assert.equal(generation, 1);
      cancellations++;
      return true;
    } });
    opts.onSubagents?.(children);
    const result = { text: "parent answer", sessionId: "parent" };
    opts.onPromptTerminal?.("end_turn");
    await opts.onParentDelivered!(result);
    const approval = children.map(c => opts.onApproval!({ command: "pwd", cwd: opts.cwd }, opts.signal!, c.childKey));
    const form = opts.onElicitation!({ message: "answer", fields: [{ type: "string", name: "answer", required: true }] },
      opts.signal!, children[1].childKey);
    ready.resolve();
    decisions.push(...await Promise.all([...approval, form]));
    await done.promise;
    opts.onSubagents?.(children.map((c, i) => ({ ...c, state: "idle", cancelSupported: false,
      stopReason: i ? "end_turn" : "cancelled", text: i ? "only B" : "" })));
    return result;
  } });
  t.after(async () => { done.resolve(); await service.close(); });
  const secured = remoteRequests(config.remotePort, tls.cert);
  const headers = { "x-windrose-proxy-secret": proxySecret, origin: config.publicOrigin };
  const call = (path: string, input?: object, key?: string) => secured(path, input, key, headers);
  const bootstrap = await (await call("/api/bootstrap")).json();
  assert.equal(bootstrap.capabilities.sessionRead, false);
  assert.equal((await call("/api/sessions/read", {}, "not-enabled")).status, 403);
  const { taskId, assignmentId } = await (await service.request("/api/tasks",
    { projectId: "test", toolId: "one", instruction: "delegate" }, "child-start")).json();
  await ready.promise;
  const path = "/api/tasks/" + taskId;
  const parent = await readState(service, taskId, 0, "running");
  assert.equal(parent.result.text, "parent answer");
  const status = (await remoteEventSnapshot(config.remotePort, tls.cert, taskId, headers)).liveAssignments[0];
  assert.equal(status.parentDelivered, true);
  assert.equal(status.approvals.length, 2);
  assert.equal(status.approval, undefined);
  assert.equal(status.elicitations[0].childKey, children[1].childKey);
  const localSnapshot = async () => (await eventSnapshot(service, taskId)).liveAssignments[0];
  const local = await localSnapshot();
  assert.equal(local.approvals, undefined);
  const pending = (await (await call("/api/overview")).json()).pendingApprovals;
  assert.equal(pending.length, 2);
  assert.notEqual(pending[0].locator, pending[1].locator);
  assert.deepEqual(local.approvalPending, { count: 2, expiresAt: status.approvals[0].expiresAt, locator: pending[0].locator });
  assert.equal((await service.request(path + "/assignments", { toolId: "one", instruction: "continue", sessionId: "parent" },
    "after-parent")).status, 201);
  await readState(service, taskId, 1, "queued");
  const prefix = "/api/assignments/" + assignmentId;
  for (const [i, item] of status.approvals.entries()) {
    const url = prefix + "/approvals/" + item.requestId;
    assert.equal((await call(url, { decision: i ? "allow" : "cancel" }, "decision-" + i)).status, 202);
    assert.deepEqual((await localSnapshot()).approvalPending, i ? undefined :
      { count: 1, expiresAt: status.approvals[1].expiresAt, locator: pending[1].locator });
    assert.equal((await call(url, { decision: "cancel" }, "stale-" + i)).status, 409);
  }
  assert.equal((await call(prefix + "/elicitations/" + status.elicitations[0].requestId,
    { action: "accept", content: { answer: "B" } }, "answer-B")).status, 202);
  const cancel = prefix + "/subagents/" + children[0].childKey + "/cancel";
  const binding = { "x-windrose-expected-workstation": bootstrap.workstationUuid };
  assert.equal((await service.request(cancel, { generation: 2 }, "wrong", binding)).status, 409);
  for (const key of ["cancel", "cancel", "also-cancel"]) {
    assert.equal((await service.request(cancel, { generation: 1 }, key, binding)).status, 202);
  }
  assert.equal(cancellations, 1);
  assert.equal(runs, 1);
  assert.deepEqual(decisions, ["cancel", "allow", { action: "accept", content: { answer: "B" } }]);
  done.resolve();
  const final = await readState(service, taskId, 0, "succeeded");
  assert.equal(final.result.resultId, parent.result.resultId);
  assert.equal(final.processFeedback.subagents[1].text, "only B");
  assert.equal(final.processFeedback.subagents[0].stopReason, "cancelled");
  assert.equal((await readState(service, taskId, 1, "succeeded")).result.text, "next");
  assert.equal((await service.request(cancel, { generation: 1 }, "stale", binding)).status, 409);
  assert.equal((await service.request(cancel, { generation: 1 }, "cancel", binding)).status, 202);
  assert.equal(runs, 2);
});

test("只读跟看仅向当前项目展示已保存的正文，合并并发重读、游标过期重建和丢失响应", async t => {
  const config = await fixture(t);
  const cursors: (string | undefined)[] = [];
  let opened = 0;
  let closed = 0;
  const gate = Promise.withResolvers<void>();
  const first = { sessionId: "native", update: { sessionUpdate: "agent_message_chunk", messageId: "a",
    content: { type: "text", text: "one" } } };
  const service = await launch(config, { openReader: async (_tool, opts) => {
    assert.equal(opts.sessionId, "native");
    opened++;
    return {
      protocolVersion: 2,
      async close() { closed++; },
      async read(cursor) {
        cursors.push(cursor);
        if (cursors.length === 1) return { events: [] };
        if (cursors.length === 2) return { events: [first,
          { ...first, sessionId: "unrelated" }, { ...first, update: { ...first.update, sessionUpdate: "agent_thought_chunk" } }],
          cursorId: "one" };
        if (cursor === "one") {
          await gate.promise;
          return { events: [first], cursorId: "two" };
        }
        if (cursor === "two") throw Object.assign(new Error("expired"), { data: { reason: "invalid_cursor" } });
        const noId = { ...first, update: { ...first.update, messageId: undefined } };
        return { events: [noId, noId], cursorId: "rebuilt" };
      },
    };
  } });
  t.after(() => service.close());
  const url = "/api/sessions/read";
  const source = { projectId: "test", toolId: "one", sessionId: "native" };
  assert.equal((await service.request(url, { ...source, projectId: "wrong" }, "bad")).status, 400);
  const firstResponse = await service.request(url, source, "open");
  assert.equal(firstResponse.headers.get("cache-control"), "no-store");
  const { readerId, revision, hasCursor } = await firstResponse.json();
  assert.equal(hasCursor, false);
  const read = async (revision: number) => (await service.request(url, { readerId, revision }, "read")).json();
  const next = await read(revision);
  assert.deepEqual(next.events.map((e: { text: string }) => e.text), ["one"]);
  const parallel = [read(next.revision), read(next.revision)];
  gate.resolve();
  const [a, b] = await Promise.all(parallel);
  assert.deepEqual(a, b);
  assert.equal(a.events[0].text, "oneone");
  assert.deepEqual(await read(next.revision), a);
  const reset = await read(a.revision);
  assert.equal(reset.mode, "replace");
  assert.equal(reset.events.length, 2);
  assert.notEqual(reset.events[0].id, reset.events[1].id);
  assert.deepEqual(cursors, [undefined, undefined, "one", "two", undefined]);
  assert.equal((await read(revision)).mode, "replace");
  assert.equal(opened, 1);
  for (let i = 0; i < 2; i++) assert.equal((await service.request(url + "/close", { readerId }, "close")).status, 204);
  assert.equal(closed, 1);
  assert.equal((await service.request(url, { readerId, revision }, "expired")).status, 410);
});

const sessionFeatureFixture = String.raw`
import { createInterface } from "node:readline";
const v = Number(process.argv[1]);
const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
const update = update => send({method: "session/update", params:{sessionId:"root", update}});
const state = (state, stopReason, background) => update({sessionUpdate:"state_update", state, stopReason, background});
for await (const line of createInterface({input: process.stdin})) {
  const { id, method, params } = JSON.parse(line);
  const reply = result => send({id, result});
  if (method === "initialize") reply(v === 1 ?
    {protocolVersion:1,agentInfo:{name:"@agentclientprotocol/codex-acp",version:"2.18.0"},agentCapabilities:{sessionCapabilities:{resume:{}}}} :
    {protocolVersion:2,info:{name:"@agentclientprotocol/codex-acp",version:"2.18.0"},capabilities:{session:{}}});
  else if (method === "session/new") {if(v === 2) state("idle"); reply({sessionId:"root"});}
  else if (method === "session/prompt") {
    if(v === 2){
      state("running");
      update({sessionUpdate:"user_message",messageId:"prompt",content:params.prompt});
      reply({messageId:"prompt"});
    }
    const value = params.prompt.map(part=>part.text).join("");
    const waiting = value.includes("wait-for-child");
    if(waiting) update({sessionUpdate:"subagent_update",sessionId:"worker",title:"worker",capabilities:{cancel:{}},state:{state:"running"}});
    update({sessionUpdate:"agent_message_chunk",messageId:"result",content:{type:"text",text:waiting?"parent-saved":value}});
    if (v === 1) reply({stopReason:"end_turn"});
    else state("idle", "end_turn", waiting ? [{type:"subagent",sessionId:"worker"}] : []);
  } else if(method === "session/cancel") {
    if(params.sessionId !== "worker") throw new Error("unexpected root cancellation");
    update({sessionUpdate:"subagent_update",sessionId:"worker",state:{state:"idle",stopReason:"cancelled"}});
    if(v === 2) state("idle", "end_turn", []);
  } else if(id !== undefined) reply({});
}`;

async function featureService(t: TestContext, version: number, graceful = false) {
  const config = await fixture(t);
  config.timeoutMs = 10_000;
  config.codexGracefulStop = graceful;
  config.tools = [{id: "codex", name: "fixture", command: process.execPath,
    args: ["--input-type=module", "-e", sessionFeatureFixture, String(version)], acpVersion: "auto" }];
  const service = await launch(config);
  t.after(service.close);
  const { workstationUuid } = await (await service.request("/api/bootstrap")).json();
  return { ...service, workstationUuid, binding: { "x-windrose-expected-workstation": workstationUuid } };
}

for (const version of [1, 2]) for (const stop of ["child", "whole", "graceful"]) {
  test(`ACP v${version} 真实子进程父答复后停止 ${stop}，原结果可读且释放会话`, async t => {
    const service = await featureService(t, version, stop === "graceful");
    const created = await service.request("/api/tasks", {
      projectId: "test", toolId: "codex", instruction: "wait-for-child",
    }, "begin");
    const { taskId, assignmentId } = await created.json();
    const taskPath = "/api/tasks/" + taskId;
    const route = "/api/assignments/" + assignmentId;
    let child;
    for (let n = 0; n < 250; n++) {
      const live = (await eventSnapshot(service, taskId)).liveAssignments[0];
      if (live?.parentDelivered) { child = live.subagents[0]; break; }
      await delay(20);
    }
    assert.ok(child?.cancelSupported);
    const parent = await readState(service, taskId, 0, "running");
    assert.equal(parent.acpVersion, version);
    assert.equal(parent.result.text, "parent-saved");
    const response = stop === "child" ?
      await service.request(route + "/subagents/" + child.childKey + "/cancel", { generation: child.generation }, "stop", service.binding) :
      await service.request(route + "/stop", {}, "stop");
    assert.equal(response.status, 202);
    const after = await readState(service, taskId, 0, "succeeded", 400);
    assert.equal(after.result.resultId, parent.result.resultId);
    const saved = after.processFeedback.subagents[0];
    assert.equal(saved.cancelSupported, false);
    if (stop === "child") assert.equal(saved.stopReason, "cancelled");
    else assert.equal(saved.state, "disconnected");
  });
}

test("独立工作机 A 和 B 在 v1/v2 四种组合下双向传递选段和证据，原键只派一次", async t => {
  const input = { projectId: "test", toolId: "codex" };
  for (const [left, right] of [[2, 1], [1, 2], [1, 1], [2, 2]]) {
    const a = await featureService(t, left);
    const b = await featureService(t, right);
    const { taskId } = await (await a.request("/api/tasks", { ...input, instruction: "outside SELECTED" }, "create")).json();
    const origin = await readState(a, taskId, 0, "succeeded", 300);
    assert.equal(origin.acpVersion, left);
    const source = { workstationUuid: a.workstationUuid, projectId: "test", taskId, assignmentId: origin.assignmentId,
      resultId: origin.result.resultId, label: "A" };
    const material = {kind: "external", source, quote: {text: "SELECTED", range: {start: 8, end: 16}},
      evidence: { text: "TEST_EVIDENCE" }};
    const target = { ...input, instruction: "review", material };
    assert.equal((await b.request("/api/tasks", target, "key", a.binding)).status, 409);
    const beforeReceipt = await b.request("/api/commands/key", undefined, undefined, b.binding);
    assert.equal(beforeReceipt.status, 404);
    assert.equal((await beforeReceipt.json()).errorCode, "COMMAND_RECEIPT_MISSING");
    const [one, two] = await Promise.all([b.request("/api/tasks", target, "key", b.binding),
      b.request("/api/tasks", { ...target, material: { evidence: material.evidence, quote: material.quote, source, kind: "external" } }, "key", b.binding)]);
    assert.equal(one.status, 201);
    assert.equal(two.status, 201);
    const receipt = await one.json();
    assert.deepEqual(await two.json(), receipt);
    assert.deepEqual(await (await b.request("/api/commands/key", undefined, undefined, b.binding)).json(), receipt);
    assert.equal((await b.request("/api/tasks", { ...target, material: { ...material, evidence: { text: "changed" } } }, "key", b.binding)).status, 409);
    const reviewed = await readState(b, receipt.taskId, 0, "succeeded", 300);
    assert.equal(reviewed.acpVersion, right);
    assert.match(reviewed.result.text, /SELECTED/);
    assert.match(reviewed.result.text, /TEST_EVIDENCE/);
    assert.doesNotMatch(reviewed.result.text, /outside/);
    const detail = await (await b.request("/api/tasks/" + receipt.taskId)).json();
    assert.equal(detail.objective, "review");
    assert.equal(detail.assignments.length, 1);
    assert.deepEqual(reviewed.externalHandoff, material);
    const back = await a.request("/api/tasks", { ...input, instruction: "apply", material: {
      kind: "external", source: { workstationUuid: b.workstationUuid, projectId: "test", ...receipt, label: "B",
        resultId: reviewed.result.resultId }, quote: { text: "reviewed" },
    } }, "back", a.binding);
    const returned = await readState(a, (await back.json()).taskId, 0, "succeeded", 300);
    assert.match(returned.result.text, /reviewed/);
    assert.doesNotMatch(returned.result.text, /TEST_EVIDENCE/);
    assert.equal(returned.acpVersion, left);
  }
});

test("读取超时和游标重建中断释放配额，下一次能重新打开", async t => {
  let opened = 0;
  let closed = 0;
  const service = await launch(await fixture(t), { openReader: async () => {
    const index = ++opened;
    let reads = 0;
    return {
      protocolVersion: 1, async close() { closed++; },
      async read(cursor) {
        if (index <= 4) throw new ToolFailure("只读会话读取超时");
        if (cursor) throw Object.assign(new Error("invalid"), {data:{reason:"invalid_cursor"}});
        if (reads++ > 0) throw new Error("history changed");
        return { events: [], cursorId: "next" };
      },
    };
  } });
  t.after(service.close);
  const source = {projectId:"test", toolId:"one", sessionId:"test"};
  const open = () => service.request("/api/sessions/read", source, randomUUID());
  for (let index = 0; index < 4; index++) assert.equal((await open()).status, 410);
  const { readerId, revision } = await (await open()).json();
  assert.equal((await service.request("/api/sessions/read", {readerId,revision}, "rebuild")).status, 410);
  assert.equal(closed, 5);
  assert.equal((await open()).status, 200);
});

test("分叉工具明确拒绝游标后撤销位置、保留原指令，重开仍可改选其他点", async t => {
  const config = await fixture(t);
  let forks = 0;
  const execute: typeof import("../tools/adapter.ts").runTool = async (_, opts) => {
    if (opts.fork) {
      forks++;
      opts.fork.onRequest();
      if (opts.resume?.cursorId === "rejected-position") {
        opts.onInvalidForkCursor!();
        throw new ToolFailure("cursor rejected", false, "resuming_session");
      }
      opts.fork.onCreated("good-branch");
      return { text: "branch answer", sessionId: "good-branch" };
    }
    return { text: "original", sessionId: "parent", forkPoints: ["rejected-position", "good"].map(cursorId => ({
      cursorId, anchor: { type: "agent_message", position: "after", messageId: "msg" },
      boundary: "after", position: "after", canFork: true,
    })) };
  };
  const first = await launch(config, { execute });
  const { taskId, assignmentId } = await (await first.request("/api/tasks",
    { projectId: "test", toolId: "one", instruction: "original" }, "original")).json();
  const path = "/api/tasks/" + taskId + "/assignments/fork";
  const input = { toolId: "one", instruction: "reusable draft", forkFromAssignmentId: assignmentId, cursorId: "rejected-position" };
  try {
    await readState(first, taskId, 0, "succeeded");
    assert.equal((await first.request(path, input, "reject")).status, 201);
    const failed = await readState(first, taskId, 1, "failed");
    assert.equal(failed.forkStatus, "rejected");
    assert.equal(failed.canFork, undefined);
    assert.match(failed.error, /未创建分支/);
  } finally { await first.close(); }
  const next = await launch(config, { execute });
  t.after(next.close);
  const failed = await readState(next, taskId, 1, "failed");
  assert.equal(failed.forkStatus, "rejected");
  assert.equal(failed.instruction, input.instruction);
  const parent = await readState(next, taskId, 0, "succeeded");
  assert.deepEqual(parent.forkPoints.filter((p: {canFork:boolean}) => p.canFork).map((p: {cursorId:string}) => p.cursorId), ["good"]);
  assert.equal((await next.request(path, input, "invalid-again")).status, 400);
  assert.equal((await next.request(path, { toolId: "one", instruction: "no", forkFromAssignmentId: failed.assignmentId },
    "invalid-retry")).status, 409);
  assert.equal((await next.request(path, { ...input, cursorId: "good" }, "second")).status, 201);
  assert.equal((await readState(next, taskId, 2, "succeeded")).result.text, "branch answer");
  assert.equal(forks, 2);
});

for (const version of [1, 2] as const) {
  test(`v${version} 子树未变时只发修订号，控制变化不漏报，提前交付的统计重启后不变`, async t => {
    const config = await fixture(t);
    const ready = Promise.withResolvers<ToolOptions>();
    const delivered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const child = { childKey: randomUUID(), sessionId: "child", parentId: "root", state: "running" as const,
      generation: 1, text: "child", cancelSupported: true };
    const telemetry = { firstOutputMs: 21, tokens: { totalTokens: 7 } };
    const service = await launch(config, { execute: async (_, opts) => {
      opts.onProtocol?.(version);
      opts.onSession?.("root");
      opts.onReady?.();
      opts.onSubagentHandle?.({ async cancel() { return true; } });
      opts.onSubagents?.([child]);
      ready.resolve(opts);
      await delivered.promise;
      const result = { text: "answer", sessionId: "root" };
      opts.onPromptTerminal?.("end_turn");
      await opts.onParentDelivered!(result, telemetry);
      await finish.promise;
      opts.onSubagents?.([{ ...child, state: "idle", stopReason: "cancelled" }]);
      opts.onTelemetry?.({firstOutputMs: 7777, tokens: {totalTokens: 9999}});
      return result;
    } });
    let taskId = "";
    try {
      const receipt = await (await service.request("/api/tasks", {projectId:"test",toolId:"one",instruction:"do work"},"init")).json();
      taskId = receipt.taskId;
      const opts = await ready.promise;
      const stream = await openTaskEventStream(service, taskId);
      const nextLive = async (after = -1) => {
        for (;;) {
          const frame = await stream.nextSnapshot();
          const current = frame.liveAssignments[0];
          if (current && current.revision > after) return current;
        }
      };
      try {
        const initial = await nextLive();
        assert.equal(initial.subagents[0].cancelSupported, true);
        opts.onVisibleText?.("answer");
        const afterText = await nextLive(initial.revision);
        assert.equal(afterText.subagentsRevision, initial.subagentsRevision);
        assert.equal(afterText.subagents, undefined);
        const binding = { "x-windrose-expected-workstation": (await (await service.request("/api/bootstrap")).json()).workstationUuid };
        const cancel = "/api/assignments/" + receipt.assignmentId + "/subagents/" + child.childKey + "/cancel";
        assert.equal((await service.request(cancel, { generation: 1 }, "stop-child", binding)).status, 202);
        const changed = await nextLive(afterText.revision);
        assert.notEqual(changed.subagentsRevision, initial.subagentsRevision);
        assert.equal(changed.subagents[0].cancelSupported, false);
        assert.equal(changed.subagents[0].cancelling, true);
        assert.equal((await eventSnapshot(service, taskId)).liveAssignments[0].subagents[0].text, "child");
        delivered.resolve();
        let deliveredLive = changed;
        while (!deliveredLive.parentDelivered) deliveredLive = await nextLive(deliveredLive.revision);
      } finally {
        await stream.close();
      }
      const early = await readState(service, taskId, 0, "running");
      assert.equal(early.result.text, "answer");
      assert.deepEqual(early.telemetry, telemetry);
      finish.resolve();
      assert.deepEqual((await readState(service, taskId, 0, "succeeded")).telemetry, telemetry);
    } finally { delivered.resolve(); finish.resolve(); await service.close(); }
    const reopened = await launch(config);
    t.after(reopened.close);
    assert.deepEqual((await readState(reopened, taskId, 0, "succeeded")).telemetry, telemetry);
  });
}

test("SSE 按订阅者已收到的版本省略未变子树并按位置发送增量补丁，重连拿到完整状态", async t => {
  const config = await fixture(t);
  const ready = Promise.withResolvers<ToolOptions>();
  const finish = Promise.withResolvers<void>();
  const child = { childKey: randomUUID(), parentId: "p", sessionId: "c", generation: 1,
    state: "running" as const, cancelSupported: true, text: "first" };
  const service = await launch(config, { execute: async (_, opts) => {
    opts.onReady?.();
    opts.onSubagents?.([child]);
    ready.resolve(opts);
    await finish.promise;
    return { text: "answer" };
  } });
  const streams: Awaited<ReturnType<typeof openTaskEventStream>>[] = [];
  t.after(async () => { finish.resolve(); for (const stream of streams) await stream.close(); await service.close(); });
  const { taskId } = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "SSE" }, "demo")).json();
  const opts = await ready.promise;
  async function connect() {
    const stream = await openTaskEventStream(service, taskId);
    streams.push(stream);
    return async (after = -1) => {
      for (;;) {
        const data = await stream.nextSnapshot();
        const current = data.liveAssignments?.[0] ?? data.terminalAssignments?.[0];
        if (current && current.revision > after) return { data, current };
      }
    };
  }
  const read = await connect();
  const { current: initial } = await read();
  assert.equal(initial.subagents[0].text, "first");
  assert.deepEqual(initial.parts, []);
  opts.onVisibleText?.("p");
  const { current: delta } = await read(initial.revision);
  assert.equal(delta.subagentsRevision, initial.subagentsRevision);
  assert.equal(delta.subagents, undefined);
  assert.equal(delta.parts, undefined);
  assert.equal(delta.partsPatch.base, initial.partsRevision);
  assert.equal(delta.partsPatch.length, 1);
  assert.equal(delta.partsPatch.upserts[0].part.text, "p");

  // Second subscriber connects later: gets full parts & full subagents independently.
  const other = await connect();
  const { current: otherInitial } = await other();
  assert.equal(otherInitial.subagents[0].text, "first");
  assert.equal(otherInitial.parts.length, 1);
  assert.equal(otherInitial.parts[0].text, "p");

  opts.onSubagents?.([{ ...child, text: "changed" }]);
  opts.onActivity?.({ id: "a1", kind: "execute", status: "in_progress", title: "git status", at: "2026-12-25T00:00:00Z" });
  const { current: changed } = await read(delta.revision);
  assert.equal(changed.subagents[0].text, "changed");
  assert.equal(changed.partsPatch.base, delta.partsRevision);
  assert.equal(changed.partsPatch.length, 2);
  assert.equal(changed.partsPatch.upserts.length, 1);
  assert.equal(changed.partsPatch.upserts[0].index, 1);
  assert.equal(changed.partsPatch.upserts[0].part.data.title, "git status");
  const { current: otherChanged } = await other(otherInitial.revision);
  assert.equal(otherChanged.subagents[0].text, "changed");
  assert.equal(otherChanged.partsPatch.base, otherInitial.partsRevision);

  // Terminal frame also uses incremental partsPatch instead of resending all parts.
  opts.onActivity?.({ id: "a1", kind: "execute", status: "completed", title: "git status", at: "2026-12-25T00:00:01Z" });
  finish.resolve();
  let terminalFrame;
  for (;;) {
    const next = await read(changed.revision);
    if (next.data.terminalAssignments?.length) {
      terminalFrame = next.data.terminalAssignments[0];
      break;
    }
  }
  assert.equal(terminalFrame.parts, undefined);
  assert.equal(terminalFrame.partsPatch.base, changed.partsRevision);
  assert.equal(terminalFrame.partsPatch.upserts.length, 1);
  assert.equal(terminalFrame.partsPatch.upserts[0].index, 1);
  assert.equal(terminalFrame.partsPatch.upserts[0].part.data.status, "completed");
});

test("后台工作正常结束不写后台结果，排队派发显示上一条的后台工作运行中", async t => {
  const config = await fixture(t);
  const delivered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let runs = 0;
  const service = await launch(config, { execute: async (_, opts) => {
    opts.onSession?.("parent");
    opts.onReady?.();
    if (++runs > 1) return { text: "next", sessionId: "parent" };
    opts.onProtocol?.(2);
    opts.onBackgroundWork?.(1);
    opts.onPromptTerminal?.("end_turn");
    const result = { text: "parent answer", sessionId: "parent" };
    await opts.onParentDelivered!(result);
    delivered.resolve();
    await finish.promise;
    opts.onBackgroundWork?.(0);
    return result;
  } });
  t.after(async () => { finish.resolve(); await service.close(); });
  const { taskId } = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "run tests" }, "bg-start")).json();
  await delivered.promise;
  const live = (await eventSnapshot(service, taskId)).liveAssignments[0];
  assert.equal(live.parentDelivered, true);
  assert.equal(live.backgroundCount, 1);
  assert.equal((await service.request(`/api/tasks/${taskId}/assignments`, { toolId: "one", instruction: "done?", sessionId: "parent" },
    "bg-next")).status, 201);
  const queued = await readState(service, taskId, 1, "queued");
  assert.equal(queued.activeSessionOccupant.backgroundWaiting, true);
  assert.equal(queued.activeSessionOccupant.assignmentId, live.assignmentId);
  finish.resolve();
  const first = await readState(service, taskId, 0, "succeeded");
  assert.equal(first.result.text, "parent answer");
  assert.equal(first.processFeedback, undefined);
  await readState(service, taskId, 1, "succeeded");
});

test("后台等待超时：先落库结果和超时意图再发信号，手动停止优先", async t => {
  for (const mode of ["timeout", "manual", "timeout-then-manual"] as const) {
    const config = await fixture(t);
    config.backgroundWorkTimeoutMs = mode === "manual" ? 60_000 : 150;
    const delivered = Promise.withResolvers<void>();
    const signalled = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let atSignal: { stopRequested: number; feedback: unknown } | undefined;
    let assignmentId = "";
    const service = await launch(config, { execute: async (_, opts) => {
      opts.onSession?.("parent");
      opts.onReady?.();
      opts.onProtocol?.(2);
      opts.onBackgroundWork?.(1);
      opts.onPromptTerminal?.("end_turn");
      // Without process parts the feedback exists only because of the background outcome.
      if (mode !== "timeout") opts.onVisibleText?.("parent answer");
      const result = { text: "parent answer", sessionId: "parent" };
      await opts.onParentDelivered!(result);
      delivered.resolve();
      await new Promise<void>(resolve => opts.signal!.addEventListener("abort", () => {
        using db = new DatabaseSync(config.databasePath);
        const row = db.prepare(`SELECT c.stop_requested AS stopRequested, m.process_feedback AS feedback
          FROM assignment_execution_checkpoints c LEFT JOIN assignment_metrics m ON m.assignment_id = c.assignment_id
          WHERE c.assignment_id = ?`).get(assignmentId) as { stopRequested: number; feedback: string };
        atSignal = { stopRequested: row.stopRequested, feedback: JSON.parse(row.feedback).background };
        resolve();
      }, { once: true }));
      signalled.resolve();
      if (mode === "timeout-then-manual") await release.promise;
      throw new ToolAbortError("工具执行已中止");
    } });
    t.after(service.close);
    const receipt = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "serve" }, "bg-timeout")).json();
    assignmentId = receipt.assignmentId;
    await delivered.promise;
    const stop = () => service.request(`/api/assignments/${assignmentId}/stop`, {}, "bg-stop");
    if (mode === "manual") assert.equal((await stop()).status, 202);
    await signalled.promise;
    if (mode === "timeout-then-manual") {
      assert.equal((await eventSnapshot(service, receipt.taskId)).liveAssignments[0].backgroundTimedOut, true);
      assert.equal((await stop()).status, 202);
      using db = new DatabaseSync(config.databasePath);
      const intent = db.prepare("SELECT stop_requested AS value FROM assignment_execution_checkpoints WHERE assignment_id = ?").get(assignmentId);
      release.resolve();
      assert.equal(intent?.value, 1, "超时后的手动停止把停止意图改为手动");
    }
    const settled = await readState(service, receipt.taskId, 0, "succeeded");
    const timeout = { outcome: "timeout", limitMs: 150 };
    assert.equal(settled.result.text, "parent answer");
    assert.deepEqual(settled.processFeedback.background, mode === "timeout" ? timeout : { outcome: "stopped" });
    assert.deepEqual(atSignal, mode === "manual" ? { stopRequested: 1, feedback: { outcome: "stopped" } } : { stopRequested: 2, feedback: timeout });
  }
});

test("本机审批：确认码只显示在确认框，页面填写后用请求头令牌处理审批，撤销后实时流不再推送详情", async t => {
  const config = await fixture(t);
  config.localToolApprovals = true;
  config.tools = [{ ...tools[0], id: "codex" }];
  const decisions: unknown[] = [];
  const dialogs: { code: string; origin: string }[] = [];
  const running = Promise.withResolvers<Parameters<NonNullable<Parameters<typeof createApp>[1]>["execute"] & {}>[1]>();
  const service = await launch(config, {
    localApproval: {
      dialog: async prompt => {
        dialogs.push({ code: prompt.code, origin: prompt.origin });
        return "shown";
      },
      announce: () => assert.fail("不应打印终端确认码"),
    },
    execute: async (_tool, options) => {
      options.onReady?.();
      running.resolve(options);
      decisions.push(await options.onApproval!({ command: "pwd", cwd: options.cwd }, options.signal!));
      return { text: "本机审批后继续" };
    },
  });
  const streams: Awaited<ReturnType<typeof openTaskEventStream>>[] = [];
  t.after(async () => { for (const stream of streams) await stream.close(); await service.close(); });
  const bootstrap = await (await service.request("/api/bootstrap")).json();
  assert.equal(bootstrap.toolApprovals, undefined);
  assert.equal(bootstrap.localApprovalUnlock, true);

  const start = await service.request("/api/tasks", { projectId: "test", toolId: "codex", instruction: "本机审批" }, "local-approval-start");
  assert.equal(start.status, 201);
  const { taskId, assignmentId } = await start.json();
  const options = await running.promise;
  let pending: { locator: string } | undefined;
  for (let attempt = 0; attempt < 50 && !pending; attempt++) {
    pending = (await eventSnapshot(service, taskId)).liveAssignments[0]?.approvalPending;
    if (!pending) await delay(20);
  }
  assert.ok(pending, "未授权时请求保持等待，页面能看到待审批摘要");
  assert.equal((await eventSnapshot(service, taskId)).liveAssignments[0].approval, undefined);
  const guessed = `/api/assignments/${assignmentId}/approvals/${pending.locator}`;
  assert.equal((await service.request(guessed, { decision: "allow" }, "local-approval-guess")).status, 403);

  // Whoever starts the challenge, a tool included, gets no code back.
  const challengeRes = await service.request("/api/local-approval/challenge", {}, "local-approval-challenge");
  assert.equal(challengeRes.status, 201);
  const challenge = await challengeRes.json();
  assert.deepEqual(Object.keys(challenge).sort(), ["challengeId", "expiresAt"]);
  assert.equal(dialogs[0].origin, service.host);
  assert.ok(!JSON.stringify(challenge).includes(dialogs[0].code));
  const busy = await service.request("/api/local-approval/challenge", {}, "local-approval-busy");
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).errorCode, "LOCAL_APPROVAL_BUSY");

  const cancelled = await fetch(service.host + `/api/local-approval/challenge/${challenge.challengeId}`, { method: "DELETE" });
  assert.deepEqual(await cancelled.json(), { status: "cancelled" }, "发起方可取消自己的挑战");
  const restarted = await (await service.request("/api/local-approval/challenge", {}, "local-approval-restart")).json();
  assert.equal(dialogs.length, 2);
  dialogs.shift();
  const confirmPath = `/api/local-approval/challenge/${restarted.challengeId}`;
  assert.deepEqual(await (await service.request(confirmPath, { code: "AAAA-AAAA" }, "local-approval-wrong")).json(),
    { status: "mismatch", remainingAttempts: 4 });
  const settled = await service.request(confirmPath, { code: dialogs[0].code }, "local-approval-settle");
  assert.equal(settled.status, 200);
  assert.equal(settled.headers.get("set-cookie"), null, "令牌不放在 Cookie 中");
  const { token } = await settled.json();
  const granted = { "x-windrose-local-approval": token };

  assert.equal((await (await service.request("/api/bootstrap", undefined, undefined, granted)).json()).toolApprovals, true);
  const approval = (await eventSnapshot(service, taskId, granted)).liveAssignments[0].approval;
  assert.equal(approval.command, "pwd");

  const stream = await openTaskEventStream(service, taskId, granted);
  streams.push(stream);
  async function frame(after = -1) {
    for (;;) {
      const current = (await stream.nextSnapshot()).liveAssignments?.[0];
      if (current && current.revision > after) return current;
    }
  }
  const streamed = await frame();
  assert.equal(streamed.approval.requestId, approval.requestId);
  const revoked = await fetch(service.host + "/api/local-approval", { method: "DELETE", headers: granted });
  assert.equal(revoked.status, 200);
  options.onVisibleText?.("撤销后");
  const afterRevoke = await frame(streamed.revision);
  assert.equal(afterRevoke.approval, undefined, "撤销后已打开的实时流不再推送审批详情");
  assert.ok(afterRevoke.approvalPending);
  const approvalPath = `/api/assignments/${assignmentId}/approvals/${approval.requestId}`;
  assert.equal((await service.request(approvalPath, { decision: "allow" }, "local-approval-revoked", granted)).status, 403);

  const again = await (await service.request("/api/local-approval/challenge", {}, "local-approval-again")).json();
  const { token: renewed } = await (await service.request(`/api/local-approval/challenge/${again.challengeId}`,
    { code: dialogs[1].code }, "local-approval-again-settle")).json();
  assert.equal((await service.request(approvalPath, { decision: "allow" }, "local-approval-allow",
    { "x-windrose-local-approval": renewed })).status, 202);
  const final = await readState(service, taskId, 0, "succeeded");
  assert.equal(final.result.text, "本机审批后继续");
  assert.deepEqual(decisions, ["allow"]);
});

test("本机审批：确认框不可用时打印终端确认码，关闭开关时行为不变", async t => {
  const config = await fixture(t);
  config.localToolApprovals = true;
  const announced: string[] = [];
  const service = await launch(config, { localApproval: { dialog: null, announce: code => announced.push(code) } });
  t.after(() => service.close());
  const challenge = await (await service.request("/api/local-approval/challenge", {}, "terminal-start")).json();
  assert.equal(announced.length, 1);
  assert.ok(!JSON.stringify(challenge).includes(announced[0]));
  const right = await service.request(`/api/local-approval/challenge/${challenge.challengeId}`, { code: announced[0] }, "terminal-right");
  assert.equal(right.status, 200);
  assert.equal((await right.json()).status, "allowed");

  const disabled = await launch(await fixture(t));
  t.after(() => disabled.close());
  assert.equal((await (await disabled.request("/api/bootstrap")).json()).localApprovalUnlock, undefined);
  assert.equal((await disabled.request("/api/local-approval/challenge", {}, "disabled-start")).status, 404);
});

test("停止后子 Agent 进入 idle 触发重写，后台结果仍在", async t => {
  const config = await fixture(t);
  const delivered = Promise.withResolvers<void>();
  let afterRewrite: unknown;
  let assignmentId = "";
  const child = { childKey: randomUUID(), parentId: "parent", sessionId: "child", title: "后台核对", text: "",
    state: "running" as const, generation: 1, cancelSupported: false };
  const service = await launch(config, { execute: async (_, opts) => {
    opts.onSession?.("parent");
    opts.onReady?.();
    opts.onProtocol?.(2);
    opts.onSubagents?.([child]);
    opts.onPromptTerminal?.("end_turn");
    const result = { text: "parent answer", sessionId: "parent" };
    await opts.onParentDelivered!(result);
    delivered.resolve();
    await new Promise<void>(resolve => opts.signal!.addEventListener("abort", () => resolve(), { once: true }));
    opts.onSubagents?.([{ ...child, state: "idle", stopReason: "cancelled", text: "已停止" }]);
    await delay(100);
    using db = new DatabaseSync(config.databasePath);
    const row = db.prepare("SELECT process_feedback AS feedback FROM assignment_metrics WHERE assignment_id = ?").get(assignmentId) as { feedback: string };
    const feedback = JSON.parse(row.feedback);
    afterRewrite = { background: feedback.background, child: feedback.subagents[0].text };
    throw new ToolAbortError("工具执行已中止");
  } });
  t.after(service.close);
  const receipt = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "delegate" }, "bg-child")).json();
  assignmentId = receipt.assignmentId;
  await delivered.promise;
  assert.equal((await service.request(`/api/assignments/${assignmentId}/stop`, {}, "bg-child-stop")).status, 202);
  const settled = await readState(service, receipt.taskId, 0, "succeeded");
  assert.deepEqual(afterRewrite, { background: { outcome: "stopped" }, child: "已停止" });
  assert.deepEqual(settled.processFeedback.background, { outcome: "stopped" });
});

test("后台子 Agent 超过上限同样停止；超时已落库后重启，恢复结算为成功并保留超时结果", async t => {
  const config = await fixture(t);
  config.backgroundWorkTimeoutMs = 150;
  const snapshot = config.databasePath + ".at-signal";
  const delivered = Promise.withResolvers<void>();
  let assignmentId = "";
  const service = await launch(config, { execute: async (_, opts) => {
    opts.onSession?.("parent");
    opts.onReady?.();
    opts.onProtocol?.(2);
    // Only a background sub-agent remains after delivery.
    opts.onSubagents?.([{ childKey: randomUUID(), parentId: "parent", sessionId: "child", text: "", state: "running",
      generation: 1, cancelSupported: false }]);
    opts.onPromptTerminal?.("end_turn");
    const result = { text: "parent answer", sessionId: "parent" };
    await opts.onParentDelivered!(result);
    delivered.resolve();
    await new Promise<void>(resolve => opts.signal!.addEventListener("abort", () => {
      // The state a crash right after the stop signal would leave behind.
      using db = new DatabaseSync(config.databasePath);
      db.exec(`VACUUM INTO '${snapshot}'`);
      resolve();
    }, { once: true }));
    throw new ToolAbortError("工具执行已中止");
  } });
  const receipt = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "delegate" }, "bg-restart")).json();
  assignmentId = receipt.assignmentId;
  await delivered.promise;
  const settled = await readState(service, receipt.taskId, 0, "succeeded");
  assert.deepEqual(settled.processFeedback.background, { outcome: "timeout", limitMs: 150 });
  await service.close();
  {
    using db = new DatabaseSync(snapshot);
    assert.equal((db.prepare("SELECT state FROM assignments WHERE id = ?").get(assignmentId) as { state: string }).state, "running");
    setRecoveredExecutionFixture(db, assignmentId);
  }
  const reopened = await launch({ ...config, databasePath: snapshot });
  t.after(reopened.close);
  const recovered = await readState(reopened, receipt.taskId, 0, "succeeded", 200);
  assert.equal(recovered.result.text, "parent answer");
  assert.deepEqual(recovered.processFeedback.background, { outcome: "timeout", limitMs: 150 });
});

test("B07 PA 设备提醒只允许本机当前订阅显式开启，远程不可见，换密钥后重置", async t => {
  const config = await fixture(t);
  const tls = await tlsFixture(config.projects[0].cwd);
  const remote = await reservePort();
  const proxySecret = "pa-push-fixture";
  config.publicOrigin = "https://windrose.example.test";
  config.remotePort = remote.port;
  config.personalAgent = { enabled: true, followUp: true };
  await remote.close();
  const service = await launch(config, { remoteTls: tls, proxySecret, sendPush: async () => assert.fail("未发生停滞") });
  t.after(() => service.close());
  const path = "/api/pa/attention/device";
  const remoteCall = remoteRequests(remote.port, tls.cert);
  const headers = { "x-windrose-proxy-secret": proxySecret, origin: config.publicOrigin };
  const post = (url: string, data: object) => service.request(url, data, randomUUID(), { origin: service.host });
  const read = async () => (await service.request("/api/push")).json();
  const key = createECDH("prime256v1");
  const subscription = { label: "本机", endpoint: "https://fcm.googleapis.com/fcm/send/test-pa",
    keys: { p256dh: key.generateKeys().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
  const { id } = await (await post("/api/push/subscriptions", { ...subscription, paNotifications: true })).json();
  assert.ok(id);
  const choice = { id, subscription, enabled: true };
  assert.equal((await read()).paNotifications, true);
  assert.equal((await read()).subscriptions[0].paNotifications, undefined);
  assert.equal((await remoteCall(path, choice, "remote", headers)).status, 404);
  assert.equal((await service.request(path, choice, "cross", { origin: "https://elsewhere.invalid" })).status, 403);
  const rotated = { ...subscription, keys: { ...subscription.keys, auth: randomBytes(16).toString("base64url") } };
  assert.equal((await post(path, { ...choice, subscription: rotated })).status, 409);
  assert.equal((await read()).subscriptions[0].paNotifications, undefined);
  assert.deepEqual(await (await post(path, choice)).json(), { enabled: true });
  assert.equal((await read()).subscriptions[0].paNotifications, true);
  const remoteState = await (await remoteCall("/api/push", undefined, undefined, headers)).json();
  assert.equal(remoteState.paNotifications, undefined);
  assert.equal(remoteState.subscriptions[0].paNotifications, undefined);
  assert.deepEqual(await (await post(path, { ...choice, enabled: false })).json(), { enabled: false });
  assert.equal((await read()).subscriptions[0].paNotifications, undefined);
  assert.equal((await post(path, choice)).status, 200);
  const next = await (await post("/api/push/subscriptions", rotated)).json();
  assert.ok(next.id && next.id !== id);
  assert.equal((await read()).subscriptions[0].paNotifications, undefined);
  assert.equal((await post(path, choice)).status, 409);
});

test("process_parts 拆分迁移跳过坏 JSON、正确计算 hasProcess，且大量活动不挤占正文额度", async t => {
  const config = await fixture(t);
  // 1. Seed a legacy database without process_parts column containing:
  //    - a1: legacy row with activity + result-text (hasProcess = true)
  //    - a2: legacy row with only subagents and empty parts (hasProcess = false)
  //    - a3: legacy row with only result-text and truncated=true (hasProcess = false)
  //    - a4: corrupted JSON in process_feedback (must be skipped without failing startup)
  const a1 = randomUUID(), a2 = randomUUID(), a3 = randomUUID(), a4 = randomUUID();
  const storeInit = new Store(config.databasePath);
  storeInit.close();
  {
    using db = new DatabaseSync(config.databasePath);
    // Drop process_parts to simulate upgrading from a pre-split database.
    db.exec("ALTER TABLE assignment_metrics DROP COLUMN process_parts");
    const now = "2026-12-25T00:00:00.000Z";
    db.prepare("INSERT INTO tasks (id, project_id, objective, created_at) VALUES (?, ?, ?, ?)").run("legacy-task", "test", "迁移测试", now);
    for (const id of [a1, a2, a3, a4]) {
      db.prepare("INSERT INTO assignments (id, task_id, tool_id, instruction, state) VALUES (?, ?, ?, ?, 'succeeded')")
        .run(id, "legacy-task", "one", "指令 " + id);
      db.prepare("INSERT INTO results (id, assignment_id, text) VALUES (?, ?, ?)").run("r-" + id, id, "正式回复 " + id);
    }
    const insertMetric = db.prepare("INSERT INTO assignment_metrics (assignment_id, finished_at, process_feedback) VALUES (?, ?, ?)");
    insertMetric.run(a1, now, JSON.stringify({
      parts: [
        { type: "data-activity", id: "tool:acp:1", data: { kind: "execute", status: "completed", title: "ls", at: now } },
        { type: "result-text", id: "text:1", start: 0, end: 7 },
      ],
    }));
    insertMetric.run(a2, now, JSON.stringify({
      parts: [],
      subagents: [{ childKey: "c1", sessionId: "s1", parentId: "root", state: "idle", cancelSupported: false, generation: 1, text: "done" }],
    }));
    insertMetric.run(a3, now, JSON.stringify({
      parts: [{ type: "result-text", id: "text:0", start: 0, end: 7 }],
      truncated: true,
    }));
    insertMetric.run(a4, now, "{broken-json");
  }

  // 2. Reopen service: migration must succeed and split valid rows while skipping a4.
  const service = await launch(config, {
    execute: async (_tool, options) => {
      options.onReady?.();
      for (let i = 0; i < 400; i++) {
        options.onActivity?.({ id: `act-${i}`, kind: "execute", status: "completed", title: `cmd-${i}-${"x".repeat(160)}`, at: "2026-12-25T00:00:00.000Z" });
      }
      return { text: "正常交付正文" };
    },
  });
  t.after(() => service.close());

  const migrated = await (await service.request("/api/tasks/legacy-task?view=compact&bodies=none")).json();
  assert.equal(migrated.assignments.length, 4);
  const { bodies } = await (await service.request(`/api/tasks/legacy-task?view=bodies&ids=${a1},${a2},${a3}`)).json();
  assert.equal(bodies[0].processFeedback.hasProcess, true);
  assert.equal(bodies[0].processFeedback.parts, undefined);
  assert.equal(typeof bodies[0].processFeedback.partsVersion, "string");
  assert.equal(bodies[1].processFeedback.hasProcess, false);
  assert.equal(bodies[1].processFeedback.subagents.length, 1);
  assert.equal(bodies[2].processFeedback.hasProcess, false);

  // Cross-site request to process-parts must be rejected with 403 (same as bodies).
  assert.equal((await service.request(`/api/tasks/legacy-task/assignments/${a1}/process-parts`, undefined, undefined,
    { "Sec-Fetch-Site": "cross-site" })).status, 403);
  const loadedA1 = await (await service.request(`/api/tasks/legacy-task/assignments/${a1}/process-parts`)).json();
  assert.equal(loadedA1.parts.length, 2);
  assert.equal(loadedA1.parts[0].data.title, "ls");
  assert.equal(loadedA1.partsVersion, bodies[0].processFeedback.partsVersion);

  // 3. Large activity turns must not crowd out sibling turns in the 256KB compact body budget.
  const first = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "大活动轮 1" }, "big-1")).json();
  await readState(service, first.taskId, 0, "succeeded");
  for (let i = 2; i <= 4; i++) {
    await service.request(`/api/tasks/${first.taskId}/assignments`, { toolId: "one", instruction: `大活动轮 ${i}` }, `big-${i}`);
    await readState(service, first.taskId, i - 1, "succeeded");
  }
  const compact = await (await service.request(`/api/tasks/${first.taskId}?view=compact`)).json();
  assert.equal(compact.assignments.length, 4);
  assert.ok(compact.assignments.every((item: { bodiesLoaded?: boolean }) => item.bodiesLoaded === true),
    "400 条大标题活动拆分后不应挤占同屏正文加载额度");
  const loadedBig = await (await service.request(`/api/tasks/${first.taskId}/assignments/${first.assignmentId}/process-parts`)).json();
  assert.equal(loadedBig.parts.length, 400);
});

test("事件流兜底检查在无主动通知的库写入后 2 秒左右推送新版本，后台重写更新 partsVersion", async t => {
  const config = await fixture(t);
  const delivered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let liveOpts: ToolOptions | undefined;
  const service = await launch(config, {
    execute: async (_tool, opts) => {
      liveOpts = opts;
      opts.onSession?.("bg-ver");
      opts.onReady?.();
      opts.onProtocol?.(2);
      opts.onActivity?.({ id: "a1", kind: "execute", status: "completed", title: "step 1", at: "2026-12-25T00:00:00Z" });
      opts.onSubagents?.([{ childKey: "c1", sessionId: "child", parentId: "bg-ver", state: "running", generation: 1, cancelSupported: false, text: "" }]);
      opts.onPromptTerminal?.("end_turn");
      const result = { text: "先交付", sessionId: "bg-ver" };
      await opts.onParentDelivered!(result);
      delivered.resolve();
      await finish.promise;
      return result;
    },
  });
  t.after(async () => { finish.resolve(); await service.close(); });

  const { taskId, assignmentId } = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "one", instruction: "后台重写与兜底检查",
  }, "fallback-and-version")).json();
  await delivered.promise;
  const beforeRewrite = await (await service.request(`/api/tasks/${taskId}`)).json();
  const version1 = beforeRewrite.assignments[0].processFeedback.partsVersion;
  assert.ok(typeof version1 === "string");

  // Background subagent finishes -> triggers saveProcessFeedback rewrite -> partsVersion must change.
  liveOpts!.onActivity?.({ id: "a2", kind: "read", status: "completed", title: "step 2", at: "2026-12-25T00:00:02Z" });
  liveOpts!.onSubagents?.([{ childKey: "c1", sessionId: "child", parentId: "bg-ver", state: "idle", stopReason: "end_turn", generation: 1, cancelSupported: false, text: "subagent done" }]);
  finish.resolve();
  const settled = await readState(service, taskId, 0, "succeeded");
  const version2 = settled.processFeedback.partsVersion;
  assert.ok(typeof version2 === "string" && version2 !== version1);
  const partsAfter = await (await service.request(`/api/tasks/${taskId}/assignments/${assignmentId}/process-parts`)).json();
  assert.equal(partsAfter.partsVersion, version2);
  assert.equal(partsAfter.parts.filter((p: { type: string }) => p.type === "data-activity").length, 2);

  // Direct DB write (simulating verdict/metrics change without notifyTaskEvent) must be pushed by 2s fallback watcher.
  const stream = await openTaskEventStream(service, taskId);
  try {
    const initial = await stream.nextSnapshot();
    {
      using db = new DatabaseSync(config.databasePath);
      db.prepare("INSERT INTO assignment_verdicts (assignment_id, verdict, reason_tags, note, updated_at) VALUES (?, 'accepted', '[]', 'ok', ?)")
        .run(assignmentId, new Date().toISOString());
    }
    const updated = await stream.nextSnapshot();
    assert.notEqual(updated.version, initial.version);
  } finally {
    await stream.close();
  }
});
