// Opt-in, uses the local model account. Build web first. Run once per tool:
// node scripts/smoke-native-append-browser.ts claude /path/to/claude-agent-acp
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import { eventSnapshot } from "../src/server/main.test-fixture.ts";
import { createApp } from "../src/server/main.ts";
import { appendQueuedMessage, queuedMessages } from "./browser/queued-append-helpers.ts";

const [id, binary] = process.argv.slice(2);
assert.ok(binary && ["claude", "codex"].includes(id), "Specify claude or codex and its ACP executable");
const command = resolve(binary);
const webRoot = resolve("dist");
await access(command);
await access(join(webRoot, "index.html"));
const dir = await realpath(await mkdtemp(join(tmpdir(), "wr-append-browser-")));
const cwd = join(dir, "project");
await mkdir(cwd);
const marker = "B_" + randomUUID().slice(0, 8);
const app = createApp(
  {
    port: 0,
    projects: [{ id: "test", name: "临时项目", cwd }],
    tools: [{ id, name: id, command, args: [], acpVersion: 2 }],
    webRoot,
    databasePath: join(dir, "db.sqlite"),
    memory: { enabled: false },
    pushNotifications: false,
    timeoutMs: 150000,
    backgroundWorkTimeoutMs: 60000,
  },
  { resumePairing: false },
);
const browser = await chromium.launch();
try {
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const page = await browser.newPage();
  const result = await page.request.post(origin + "/api/tasks", {
    headers: { "Idempotency-Key": randomUUID() },
    data: {
      projectId: "test",
      toolId: id,
      instruction: "Use your shell to run only sleep 10 in foreground once. Do not inspect files. Reply A_DONE.",
    },
  });
  assert.equal(result.status(), 201);
  const { taskId, assignmentId } = await result.json();
  const isAppend = (url: string) => /\/api\/assignments\/[^/]+\/append$/.test(new URL(url).pathname);
  const posts: string[] = [];
  page.on("request", (req) => {
    if (isAppend(req.url()) && req.method() === "POST") posts.push(req.headers()["idempotency-key"]);
  });
  await page.goto(origin + "/?task=" + taskId);
  const card = page.locator("#assignment-" + assignmentId);
  const input = page.getByRole("textbox", { name: "指令", exact: true });
  await expect(page.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled({ timeout: 60000 });
  await expect
    .poll(
      async () => {
        const live = (await eventSnapshot(origin, taskId)).liveAssignments[0];
        return Boolean(
          live?.canSteer && (live.activity || live.parts?.some((part: { type: string }) => part.type === "data-activity")),
        );
      },
      { timeout: 60000, intervals: [200] },
    )
    .toBe(true);
  await input.fill(
    "Use shell to run exactly touch " + marker + " in the current directory. Reply only " + marker + ".",
  );
  const dispatch = page.waitForResponse(res => res.request().method() === "POST" && res.status() === 201 &&
    new URL(res.url()).pathname.includes(`/api/tasks/${taskId}/assignments`));
  await input.press("Enter");
  const { assignmentId: queuedId } = await (await dispatch).json();
  await expect(queuedMessages(page).locator(`#assignment-${queuedId}`)).toContainText(marker);
  const response = page.waitForResponse(res => isAppend(res.url()) && res.request().method() === "POST");
  await appendQueuedMessage(page, queuedId).click();
  const initial = await response;
  assert.equal(initial.status(), 202);
  assert.equal((await initial.json()).outcome, "pending");
  console.log(id, "clicked, pending");
  await page.reload();
  await expect(card).toContainText("已加入会话", { timeout: 120000 });
  const get = async (url: string) => (await page.request.get(origin + url)).json();
  await expect
    .poll(async () => (await get("/api/commands/" + posts[0])).outcome, { timeout: 120000 })
    .toBe("accepted");
  await expect
    .poll(async () => (await get("/api/tasks/" + taskId)).assignments[0].state, { timeout: 150000 })
    .toBe("succeeded");
  await page.reload();
  await expect(card).toContainText(marker, { timeout: 15000 });
  await access(join(cwd, marker));
  const rows = (await get("/api/tasks/" + taskId)).assignments;
  assert.equal(rows.length, 1);
  const answer = [rows[0].result.text, ...(rows[0].processFeedback?.subagents ?? []).map((child: { text: string }) => child.text)];
  assert.ok(
    answer.some((text) => text.includes(marker)),
    "missing model response marker",
  );
  assert.equal(rows[0].processFeedback?.appendUncertain, undefined);
  const { parts } = await get("/api/tasks/" + taskId + "/assignments/" + assignmentId + "/process-parts");
  assert.equal(parts.filter((p: { type: string }) => p.type === "data-steer").length, 1);
  assert.equal(posts.length, 1);
  console.log(id, "accepted, file, UI, one POST, one assignment, one append");
} finally {
  await browser.close();
  await app.close();
  await rm(dir, { recursive: true, force: true });
}
