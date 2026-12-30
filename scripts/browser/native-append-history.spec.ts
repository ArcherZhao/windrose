import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { createApp, type ServiceConfig } from "../../src/server/main.ts";
import { Store } from "../../src/server/store.ts";
import { test } from "./fixtures.ts";
import { input, isBoundRequest } from "./helpers.ts";
import { appendQueuedMessage, queuedMessages } from "./queued-append-helpers.ts";

const mainAnswer = "纯文本主答复";
const latestAnswer = "追加产生的最新回复";
const reviewWarning = "后续工作或结果未明的补充未计入本轮交付，文件差异可能包含后续修改。";

const agent = String.raw`
  import { writeFileSync } from "node:fs";
  import { createInterface } from "node:readline";
  const [mode, reviewPromptPath] = process.argv.slice(1);
  const sessionId = mode === "review" ? "review" : "source";
  let prompts = 0;
  let resumed = false;
  const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const update = update => send({ method: "session/update", params: { sessionId, update } });
  const state = (state, stopReason) => update({ sessionUpdate: "state_update", state, stopReason });
  const answer = (messageId, text) => update({ sessionUpdate: "agent_message", messageId, content: [{ type: "text", text }] });
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    const reply = result => send({ id, result });
    if (method === "initialize") {
      reply({ protocolVersion: 2, info: { name: "@agentclientprotocol/claude-agent-acp", version: "0.119.2" },
        capabilities: { session: { list: {}, resume: {} } } });
    } else if (method === "session/new") {
      reply({ sessionId });
    } else if (method === "session/list") {
      reply({ sessions: [{ sessionId, cwd: process.cwd() }] });
    } else if (method === "session/resume") {
      resumed = true;
      state("idle");
      reply({ sessionId });
    } else if (method === "session/prompt") {
      const messageId = "prompt-" + ++prompts;
      const echo = () => update({ sessionUpdate: "user_message", messageId, content: params.prompt });
      if (mode === "review") {
        writeFileSync(reviewPromptPath, params.prompt.map(part => part.text).join("\n"));
        echo();
        reply({ messageId });
        state("running");
        answer("review-answer", "## 结论\n\n**PASS** 已核对。");
        state("idle", "end_turn");
      } else if (prompts === 1) {
        echo();
        reply({ messageId });
        state("running");
        answer("main-answer", "纯文本主答复");
        if (mode === "plain" || resumed) state("idle", "end_turn");
      } else if (mode === "rejected") {
        send({ id, error: { code: -32603, message: "discarded", data: { lifecycle: "discarded" } } });
        state("idle", "end_turn");
      } else {
        state("idle", "end_turn");
        echo();
        state("running");
        reply({ messageId });
        writeFileSync("work.txt", "跨轮追加写入标记\n");
        for (let i = 0; i < 128; i++) answer("old-" + i, "旧正文段落 " + i + "\n\n");
        answer("latest", "追加产生的最新回复" + "\n\n" + "中".repeat(9000));
        state("idle", "end_turn");
      }
    } else reply({});
  }
`;

const historyTest = test.extend<{ launchHistory: (mode: string) => Promise<{
  origin: string;
  databasePath: string;
  reviewPromptPath: string;
  restart(prepare: () => void): Promise<void>;
}> }>({
  launchHistory: async ({ browserBuild, page }, use) => {
    const root = await mkdtemp(join(tmpdir(), "wr-append-history-"));
    const cwd = join(root, "project");
    const databasePath = join(root, "workstation.sqlite");
    const reviewPromptPath = join(root, "review-prompt.txt");
    let app: ReturnType<typeof createApp> | undefined;
    try {
      await mkdir(cwd);
      await writeFile(join(cwd, "work.txt"), "主轮原始内容\n");
      execFileSync("git", ["init", "-q", cwd]);
      execFileSync("git", ["-C", cwd, "add", "work.txt"]);
      execFileSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
        "commit", "-q", "-m", "baseline"]);
      await use(async mode => {
        const config: ServiceConfig = {
          port: 0, databasePath, webRoot: browserBuild, timeoutMs: 15000, pushNotifications: false,
          memory: { enabled: false },
          projects: [{ id: "probe", name: "追加验收", cwd }],
          review: { defaultToolId: "review" },
          tools: [
            { id: "source", name: "源工具", acpVersion: 2, command: process.execPath,
              args: ["--input-type=module", "-e", agent, mode, reviewPromptPath] },
            { id: "review", name: "审稿工具", acpVersion: 2, command: process.execPath,
              args: ["--input-type=module", "-e", agent, "review", reviewPromptPath] },
          ],
        };
        const open = async (port: number) => {
          app = createApp(config, { assistantCwd: false, resumePairing: false });
          return app.listen({ host: "127.0.0.1", port });
        };
        const origin = await open(0);
        return { origin, databasePath, reviewPromptPath, async restart(prepare) {
          await app!.close();
          app = undefined;
          prepare();
          await open(Number(new URL(origin).port));
        } };
      });
    } finally {
      await page.close();
      await app?.close();
      await rm(root, { recursive: true, force: true });
    }
  },
});

historyTest("跨轮追加修改文件与超长回复刷新后可核对和审稿", async ({ page, request, launchHistory }) => {
  const { origin, reviewPromptPath, restart } = await launchHistory("cross");
  const created = await request.post(origin + "/api/tasks", {
    headers: { "Idempotency-Key": "create" },
    data: { projectId: "probe", toolId: "source", instruction: "等待补充" },
  });
  expect(created.status()).toBe(201);
  const { taskId, assignmentId } = await created.json();
  await page.goto(origin + `/?task=${taskId}#assignment-${assignmentId}`);
  const card = page.locator(`#assignment-${assignmentId}`);
  await input(page).fill("修改文件并回复处理结果");
  await expect(page.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled();
  await input(page).press("Enter");
  const queued = queuedMessages(page).getByRole("listitem").filter({ hasText: "修改文件并回复处理结果" });
  const queuedId = (await queued.getAttribute("id"))!.replace("assignment-", "");
  await appendQueuedMessage(page, queuedId).click();
  const review = card.getByRole("button", { name: "审稿", exact: true });
  await expect(card.getByText(latestAnswer, { exact: false })).toBeVisible();
  await expect(queuedMessages(page)).toHaveCount(0);
  const duringFollowup = await request.post(origin + "/api/assignments/" + queuedId + "/append", {
    headers: { "Idempotency-Key": "late-append" }, data: { runningAssignmentId: assignmentId },
  });
  expect(duringFollowup.status()).toBe(409);
  await expect(review).toBeEnabled({ timeout: 12000 });

  const assertCard = async () => {
    await expect(card.getByText(mainAnswer, { exact: true })).toBeVisible();
    await expect(card.getByText(latestAnswer, { exact: false })).toBeVisible();
    await expect(card.getByText("部分正文或工具活动已省略。", { exact: true })).toBeVisible();
    await expect(card.getByText(reviewWarning, { exact: true })).toBeVisible();
    await expect(card.getByText("旧正文段落 0", { exact: true })).toHaveCount(0);
  };
  await assertCard();
  const url = page.url();
  await page.goto("about:blank");
  await restart(() => {});
  await page.goto(url);
  await assertCard();
  const reviewed = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments/${assignmentId}/review`));
  await review.click();
  expect((await reviewed).status()).toBe(201);
  await expect.poll(async () => readFile(reviewPromptPath, "utf8").catch(() => "")).toContain(reviewWarning);
  expect(await readFile(reviewPromptPath, "utf8")).toContain("跨轮追加写入标记");
});

historyTest("明确未插入后刷新，纯文本交付没有残留的过程或审稿警告", async ({ page, request, launchHistory }) => {
  const { origin } = await launchHistory("rejected");
  const created = await request.post(origin + "/api/tasks", {
    headers: { "Idempotency-Key": "create" },
    data: { projectId: "probe", toolId: "source", instruction: "等待拒绝" },
  });
  expect(created.status()).toBe(201);
  const { taskId, assignmentId } = await created.json();
  await page.goto(origin + `/?task=${taskId}#assignment-${assignmentId}`);
  const card = page.locator(`#assignment-${assignmentId}`);
  await input(page).fill("丢弃此补充");
  await expect(page.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled();
  await input(page).press("Enter");
  await appendQueuedMessage(page).click();
  await expect(page.getByText("未能立即追加，消息已恢复排队。", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "审稿", exact: true })).toBeEnabled({ timeout: 12000 });
  await page.reload();
  await expect(card.getByText(mainAnswer, { exact: true })).toBeVisible();
  await expect(card.getByText("过程消息", { exact: true })).toHaveCount(0);
  await expect(card.getByText(reviewWarning, { exact: true })).toHaveCount(0);
});

historyTest("重启恢复未结算的回执，原任务和审稿提示保留结果未知", async ({ page, request, launchHistory }) => {
  const { origin, databasePath, reviewPromptPath, restart } = await launchHistory("plain");
  const created = await request.post(origin + "/api/tasks", {
    headers: { "Idempotency-Key": "create" },
    data: { projectId: "probe", toolId: "source", instruction: "主轮任务" },
  });
  expect(created.status()).toBe(201);
  const { taskId, assignmentId } = await created.json();
  await page.goto(origin + `/?task=${taskId}#assignment-${assignmentId}`);
  const card = page.locator(`#assignment-${assignmentId}`);
  const review = card.getByRole("button", { name: "审稿", exact: true });
  await expect(review).toBeEnabled({ timeout: 12000 });

  // Seed the exact durable pending record that an interruption before receipt settlement leaves.
  const key = "pending-append-on-restart";
  const url = page.url();
  await page.goto("about:blank");
  await restart(() => {
    const store = new Store(databasePath);
    try {
      const session = store.assignmentSession(assignmentId)!;
      const queued = store.enqueue(taskId, "source", "待确认的补充正文", null,
        { scope: session.scope, sessionId: "source", resumeFromAssignmentId: assignmentId });
      // Stage only the interruption window. The original delivered reply remains available after restart.
      const db = store.memoryWriteDatabase();
      const setState = db.prepare("UPDATE assignments SET state = ? WHERE id = ?");
      setState.run("running", assignmentId);
      try {
        store.beginQueuedAppend("owner", key, `/api/assignments/${queued.assignmentId}/append`, queued.assignmentId, taskId, assignmentId);
      } finally {
        setState.run("succeeded", assignmentId);
      }
    } finally { store.close(); }
  });
  await expect.poll(async () => {
    const response = await request.get(origin + "/api/commands/" + key);
    return (await response.json()).outcome;
  }).toBe("unknown");
  await page.goto(url);
  await expect(card.getByText(mainAnswer, { exact: true })).toBeVisible();
  await expect(card.getByText(reviewWarning, { exact: true })).toBeVisible();
  await expect(card.getByText("待确认的补充正文", { exact: true })).toBeVisible();
  await page.evaluate(() => {
    navigator.clipboard.writeText = async text => sessionStorage.setItem("copiedInstruction", text);
  });
  await card.getByRole("button", { name: "复制追加原文" }).click();
  expect(await page.evaluate(() => sessionStorage.getItem("copiedInstruction"))).toBe("待确认的补充正文");
  await expect(card.getByText("父会话后续工作", { exact: true })).toHaveCount(0);
  const reviewed = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments/${assignmentId}/review`));
  await review.click();
  expect((await reviewed).status()).toBe(201);
  await expect.poll(async () => readFile(reviewPromptPath, "utf8").catch(() => "")).toContain(reviewWarning);
});
