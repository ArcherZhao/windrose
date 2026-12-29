import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test as base } from "@playwright/test";
import { effectiveMemoryConfig, readMemoryConfig } from "../../src/memory/config.ts";
import { corruptMemoryIndexBaseWithWal } from "../../src/memory/index-db.test-fixture.ts";
import { openMemoryIndex } from "../../src/memory/index-db.ts";
import { createApp } from "../../src/server/main.ts";
import { Store } from "../../src/server/store.ts";

export const projectId = "browser";
export const toolId = "fixture";
/** Instructions with this prefix come back verbatim as the answer. */
export const echoAnswerPrefix = "回显产物：";

export const activityOnlyPrompt = "只看到工具活动后交付";
export const activityAfterTextPrompt = "补齐回复时保留工具活动顺序";
export const longReplyPrompt = "长回复原位交付";
export const failedLongReplyPrompt = "长回复中断";
export const interleavedLongReplyPrompt = "工具活动穿插长回复";
export const activityAfterTruncationPrompt = "截断后收到工具活动";
export const longReplyText = `检查结果。${"甲".repeat(9000)}`;
export const nextReplyText = "第二条正式回复。";
export const markdownReplyPrompt = "实时渲染 Markdown 回复";
export const markdownImageUrl = "https://example.test/reply-image.png";
const markdownHeader = `# Markdown 标题\n\n访问 [测试网站](https://example.test/) 查看详情。\n\n![测试图](${markdownImageUrl})\n\n`;
export const markdownPreview = markdownHeader + "**粗体**\n\n- 条目\n\n```js\nconst answer = 42;";
export const markdownResult = `${markdownPreview}\n\`\`\`\n\n## 正式交付`;
export const interleavedMarkdownPrompt = "同一 Markdown 回复中穿插工具活动";
export const betweenRepliesPrompt = "两条正式回复之间显示工具活动";
export const repeatedFootnotePrompt = "两条回复使用同名脚注";
const firstTimelineParts = ["先检查入口。", "再核对返回值。", "独立说明。"];

const forkFixtureSource = `
  import { createInterface } from "node:readline";
  const original = "original-session";
  const branch = "forked-session";
  const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (method === "initialize") {
      send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: {
        list: {}, resume: {}, fork: {},
      } } } });
    } else if (method === "session/list") {
      send({ id, result: { sessions: [original, branch].map(sessionId => ({ sessionId, cwd: process.cwd() })) } });
    } else if (method === "session/resume" && params.sessionId === original) {
      send({ id, error: { code: -32600, message: "Invalid request", data: { reason: "thread_active_writer" } } });
    } else if (method === "session/resume" && params.sessionId === branch) {
      send({ id, result: {} });
    } else if (method === "session/fork" && params.sessionId === original) {
      send({ id, result: { sessionId: branch, models: { currentModelId: "kept-model",
        availableModels: [{ modelId: "kept-model", name: "原分叉模型" }],
      } } });
    } else if (method === "session/prompt" && params.sessionId === branch) {
      if (params.prompt.some(block => block.type === "text" && block.text.includes("分支首次指令被拒绝"))) {
        send({ id, result: { stopReason: "refusal" } });
        continue;
      }
      send({ method: "session/update", params: { sessionId: branch, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "分支工具已答复" },
      } } });
      send({ id, result: { stopReason: "end_turn" } });
    }
  }
`;

type WorkstationMode = "default" | "fork" | "timeline" | "default-tool" | "switch-tool" | "diff-candidates" | "handoff" | "memory" | "memory-recovery" | "review" | "organize";

type OrganizeMaterial = { tasks: { id: string; title?: string; sessions: { id: string; firstInstruction: string }[] }[] };
const organizeKey = "WINDROSE_PA_ORGANIZE_BROWSER_KEY";
/** Fake PA organize runner: move the "move-b" session into "目标任务 B", and merge "要并入的任务" into it. */
async function organizeFixture(material: unknown) {
  const { tasks } = material as OrganizeMaterial;
  const target = tasks.find(task => task.title === "目标任务 B");
  if (!target) return { suggestions: [] };
  const source = tasks.find(task => task.sessions.some(session => session.firstInstruction.endsWith("move-b")));
  const session = source?.sessions.find(item => item.firstInstruction.endsWith("move-b"));
  const merge = tasks.find(task => task.title === "要并入的任务");
  return { suggestions: [
    ...(source && session ? [{ kind: "move", sessions: [{ taskId: source.id, sessionKey: session.id }], target: { taskId: target.id },
      reason: "会话二在处理目标任务 B 的问题" }] : []),
    ...(merge ? [{ kind: "merge", fromTaskId: merge.id, toTaskId: target.id, reason: "两个任务在做同一件事" }] : []),
  ] };
}
type Workstation = {
  origin: string;
  databasePath: string;
  memoryRoot: string;
  readonly executions: number;
  receivedPrompts: string[];
  releaseDelivery(): void;
  resetDelivery(): void;
};

export const test = base.extend<{
  workstationMode: WorkstationMode;
  assistantEnabled: boolean;
  noProjects: boolean;
  autoDismissDuplicates: boolean;
  workstation: Workstation;
}, { browserBuild: string }>({
  serviceWorkers: "block",
  workstationMode: ["default", { option: true }],
  assistantEnabled: [false, { option: true }],
  noProjects: [false, { option: true }],
  autoDismissDuplicates: [false, { option: true }],
  browserBuild: [async ({}, use) => {
    const directory = process.env.WINDROSE_BROWSER_BUILD;
    if (!directory) throw new Error("浏览器测试缺少前端构建，请通过 Playwright 配置启动");
    await use(directory);
  }, { scope: "worker" }],
  workstation: async ({ browserBuild, workstationMode, autoDismissDuplicates, assistantEnabled, noProjects }, use) => {
    const directory = await mkdtemp(join(tmpdir(), "windrose-browser-db-"));
    const databasePath = join(directory, "tasks.sqlite");
    const memoryRoot = join(directory, "memory");
    const receivedPrompts: string[] = [];
    const forkFixture = workstationMode === "fork";
    const reviewFixture = workstationMode === "review";
    const timelineFixture = workstationMode === "timeline";
    const defaultToolFixture = workstationMode === "default-tool";
    const switchToolFixture = workstationMode === "switch-tool";
    const memoryRecovery = workstationMode === "memory-recovery";
    const memory = {
      enabled: workstationMode === "memory" || memoryRecovery,
      root: memoryRoot,
      ...(autoDismissDuplicates ? { dreaming: {
        enabled: true, provider: "openai-compatible" as const, reviewProjectIds: [projectId], autoApproveProjectIds: [projectId], autoDismissDuplicates,
      } } : {}),
    };
    let executions = 0;
    let sessionDelivery = Promise.withResolvers<void>();
    let app: ReturnType<typeof createApp> | undefined;
    const connections = new Set<Socket>();
    let closing = false;
    try {
      if (memory.enabled) {
        const system = join(memoryRoot, "system");
        await mkdir(system, { recursive: true });
        await writeFile(join(system, "USER.md"), "# 私人规则\n\n始终保留原始证据。\n");
      }
      if (memoryRecovery) {
        const effective = effectiveMemoryConfig(readMemoryConfig(memory, directory), databasePath);
        const store = new Store(databasePath);
        try { openMemoryIndex(effective, store.memoryIdentity()).close(); }
        finally { store.close(); }
        corruptMemoryIndexBaseWithWal(effective.indexDatabasePath);
      }
      if (reviewFixture) execFileSync("git", ["init", "--quiet", directory]);
      if (workstationMode === "organize") process.env[organizeKey] = "fixture";
      app = createApp({
        port: 0,
        databasePath,
        timeoutMs: 5000,
        projects: noProjects ? [] : [{ id: projectId, name: "浏览器测试项目", cwd: directory }],
        tools: [{ id: forkFixture || workstationMode === "diff-candidates" ? "codex" : toolId,
          name: "测试工具", command: process.execPath, args: forkFixture ? ["--input-type=module", "-e", forkFixtureSource] : [] },
          ...(timelineFixture || defaultToolFixture || switchToolFixture || reviewFixture || workstationMode === "handoff" ? [{ id: defaultToolFixture ? "hermes" : "alternate",
            name: "接手工具", command: process.execPath, args: [] }] : []),
          ...(defaultToolFixture ? [{ id: "deepseek", name: "不可用工具", command: join(directory, "missing-tool"), args: [] }] : []),
          ...(switchToolFixture ? ["codex", "hermes", "deepseek", "antigravity"].map(id => ({
            id, name: id, command: process.execPath, args: [],
          })) : [])],
        webRoot: browserBuild,
        pushNotifications: false,
        memory,
        ...(workstationMode === "organize" ? { personalAgent: { enabled: true, baseUrl: "http://127.0.0.1:9/v1", model: "fixture",
          apiKeyEnv: organizeKey, organize: { enabled: true, projectIds: [projectId] } } } : {}),
      }, { ...(workstationMode === "organize" ? { paOrganizeRequest: organizeFixture } : {}), assistantCwd: assistantEnabled ? join(directory, "assistant") : false, ...(forkFixture ? {} : { execute: async (_tool, provided) => {
        // Like the real adapter, a ready turn enters its running stage right away.
        const options = { ...provided, onReady() { provided.onReady?.(); provided.onStage?.("running"); } };
        executions++;
        receivedPrompts.push(options.prompt);
        if (reviewFixture && options.prompt.includes("你是独立审稿官。严格只读。")) {
          if (options.prompt.includes("检测文件改动")) {
            await writeFile(join(directory, "review-write.txt"), "审稿期间发生的写入");
          }
          return { text: "## 结论\n\n**CONCERNS** 需要核验。\n\n## 修订建议\n\n补充边界测试。" };
        }
        if (options.prompt === "长标题工具活动") {
          options.onReady?.();
          for (let index = 0; index < 3; index++) {
            options.onVisibleText?.(`第 ${index + 1} 步。`, `step-${index}`);
            options.onActivity?.({ id: `long-${index}`, kind: "execute", status: "completed", at: new Date().toISOString(),
              title: "pnpm test --test-timeout=120000 src/server/main.test.ts src/server/store-follow-up.test.ts" });
          }
          return { text: "长标题活动已交付。" };
        }
        if (options.prompt === "连续长命令" || options.prompt === "连续长命令执行中") {
          options.onReady?.();
          options.onPromptSent?.();
          for (let index = 0; index < 3; index++) {
            options.onActivity?.({ id: `command-${index}`, kind: "execute", status: "completed", at: new Date().toISOString(),
              title: `node --test ${"src/server/a-very-long-test-file-name.test.ts ".repeat(12)}` });
          }
          if (options.prompt === "连续长命令执行中") await sessionDelivery.promise;
          return { text: "长命令已交付。" };
        }
        if (options.prompt === "连续活动开头") {
          options.onReady?.();
          const at = new Date().toISOString();
          options.onActivity?.({ id: "lead-0", kind: "read", status: "completed", at, title: "README.md" });
          options.onThought?.("先看说明。");
          options.onActivity?.({ id: "lead-1", kind: "read", status: "completed", at, title: "package.json" });
          // Text that differs from the result keeps the activity group nested in the process disclosure.
          options.onVisibleText?.("过程中的说明。");
          return { text: "连续活动已交付。" };
        }
        if (options.prompt === activityOnlyPrompt || options.prompt === activityAfterTextPrompt) {
          options.onReady?.();
          options.onPromptSent?.();
          if (options.prompt === activityAfterTextPrompt) options.onVisibleText?.("准备。");
          options.onActivity?.({ id: "activity-only", kind: "read", status: "completed", at: new Date().toISOString() });
          await sessionDelivery.promise;
          return { text: options.prompt === activityAfterTextPrompt ? "准备。正式回复已交付。" : "正式回复已交付。" };
        }
        if (options.prompt === longReplyPrompt || options.prompt === failedLongReplyPrompt) {
          options.onReady?.();
          options.onVisibleText?.(longReplyText, "long-reply");
          if (options.prompt === failedLongReplyPrompt) throw new Error("模拟回复中断");
          await sessionDelivery.promise;
          return { text: longReplyText + nextReplyText, messageBoundaries: [
            { id: "acp:long-reply", start: 0, end: longReplyText.length },
            { id: "acp:next-reply", start: longReplyText.length, end: longReplyText.length + nextReplyText.length },
          ] };
        }
        if (options.prompt === interleavedLongReplyPrompt) {
          const start = "准备。";
          const end = "\n\n正式交付结束。";
          options.onReady?.();
          options.onVisibleText?.(start, "long-reply");
          options.onActivity?.({ id: "read", kind: "read", status: "completed", at: new Date().toISOString() });
          options.onVisibleText?.(longReplyText + end, "long-reply");
          return { text: start + longReplyText + end };
        }
        if (options.prompt === activityAfterTruncationPrompt) {
          const first = "甲".repeat(8192);
          options.onReady?.();
          options.onVisibleText?.(first, "first");
          options.onVisibleText?.(nextReplyText, "second");
          options.onActivity?.({ id: "read", kind: "read", status: "completed", at: new Date().toISOString() });
          return { text: first + nextReplyText, messageBoundaries: [
            { id: "acp:first", start: 0, end: first.length },
            { id: "acp:second", start: first.length, end: first.length + nextReplyText.length },
          ] };
        }
        if (options.prompt === markdownReplyPrompt) {
          options.onReady?.();
          options.onVisibleText?.(markdownPreview.slice(0, 12), "markdown");
          options.onVisibleText?.(markdownPreview.slice(12), "markdown");
          await sessionDelivery.promise;
          return { text: markdownResult };
        }
        if (options.prompt === interleavedMarkdownPrompt) {
          options.onReady?.();
          const boldSplit = markdownPreview.indexOf("粗体");
          const codeSplit = markdownPreview.indexOf("answer");
          options.onVisibleText?.(markdownPreview.slice(0, boldSplit), "markdown");
          options.onActivity?.({ id: "read", kind: "read", status: "completed", at: new Date().toISOString() });
          options.onVisibleText?.(markdownPreview.slice(boldSplit, codeSplit), "markdown");
          options.onActivity?.({ id: "edit", kind: "edit", status: "completed", at: new Date().toISOString() });
          options.onVisibleText?.(markdownPreview.slice(codeSplit), "markdown");
          await sessionDelivery.promise;
          return { text: markdownResult, messageBoundaries: [{ id: "acp:markdown", start: 0, end: markdownResult.length }] };
        }
        if (timelineFixture && ["v2 消息修订", "v2 等待执行", "v2 前置处理拒绝"].includes(options.prompt)) {
          options.onProtocol?.(2);
          options.onSession?.("v2-session");
          options.onReady?.();
          options.onStage?.("running");
          options.onPromptAttempt?.(options.cwd, "v2-session");
          options.onPromptSent?.();
          if (options.prompt === "v2 前置处理拒绝") {
            options.onPromptState?.("running");
            options.onPromptRejected?.(-32602, "无效指令");
            await sessionDelivery.promise;
            throw new Error("无效指令");
          }
          if (options.prompt === "v2 等待执行") {
            options.onPromptAccepted?.("v2-user");
            await sessionDelivery.promise;
            options.onPromptState?.("running");
            options.onPromptTerminal?.("end_turn");
            return { text: "已完成", sessionId: "v2-session" };
          }
          options.onPromptState?.("requires_action");
          options.onPromptAccepted?.("v2-user");
          options.onMessageEdit?.("text", "reply", "已撤回正文", false);
          options.onActivity?.({ id: "paused", kind: "read", status: "paused", at: new Date().toISOString() });
          options.onActivity?.({ id: "cancelled", kind: "edit", status: "cancelled", at: new Date().toISOString() });
          options.onMessageEdit?.("text", "reply", "修订后的正文", true);
          await sessionDelivery.promise;
          options.onPromptTerminal?.("end_turn");
          return { text: "修订后的正文", sessionId: "v2-session" };
        }
        if (options.prompt === betweenRepliesPrompt) {
          const first = "第一条正式回复。";
          const second = "第二条正式回复。";
          options.onReady?.();
          options.onVisibleText?.(first, "reply-a");
          options.onActivity?.({ id: "between", kind: "read", status: "completed", at: new Date().toISOString() });
          options.onVisibleText?.(second, "reply-b");
          await sessionDelivery.promise;
          return { text: first + second, messageBoundaries: [
            { id: "reply-a", start: 0, end: first.length },
            { id: "reply-b", start: first.length, end: first.length + second.length },
          ] };
        }
        if (options.prompt === repeatedFootnotePrompt) {
          const first = "第一条回复[^1]。\n\n[^1]: 第一条脚注。";
          const second = "第二条回复[^1]。\n\n[^1]: 第二条脚注。";
          return { text: first + second, messageBoundaries: [
            { id: "acp:footnote-first", start: 0, end: first.length },
            { id: "acp:footnote-second", start: first.length, end: first.length + second.length },
          ] };
        }
        if (timelineFixture && options.prompt === "实时消息顺序") {
          options.onSession?.("first-conversation");
          options.onReady?.();
          options.onVisibleText?.(firstTimelineParts[0], "reply-a");
          options.onActivity?.({ id: "activity-a", kind: "read", status: "completed", at: new Date().toISOString() });
          options.onVisibleText?.(firstTimelineParts[1], "reply-a");
          options.onVisibleText?.(firstTimelineParts[2], "reply-b");
          await sessionDelivery.promise;
          options.onTelemetry?.({ context: { used: 512, size: 8192 }, tokens: { inputTokens: 40, outputTokens: 24 } });
          return { text: firstTimelineParts.join(""), sessionId: "first-conversation", messageBoundaries: [
            { id: "reply-a", start: 0, end: firstTimelineParts[0].length + firstTimelineParts[1].length },
            { id: "reply-b", start: firstTimelineParts[0].length + firstTimelineParts[1].length, end: firstTimelineParts.join("").length },
          ] };
        }
        if (timelineFixture && options.prompt.endsWith("另一工具并行输出")) {
          options.onSession?.("second-conversation");
          options.onReady?.();
          options.onVisibleText?.("第二栏实时答复。", "reply-a");
          await sessionDelivery.promise;
          return { text: "第二栏实时答复。", sessionId: "second-conversation" };
        }
        if (options.prompt === "等待手动停止") {
          options.onReady?.();
          options.onVisibleText?.("首条派发的实时输出");
          await delay(30_000, undefined, { signal: options.signal });
        }
        if (options.prompt === "等待会话交付" || options.prompt.endsWith("\n本次指令\n等待会话交付")) {
          options.onReady?.();
          options.onVisibleText?.("另一会话的实时输出");
          await sessionDelivery.promise;
        }
        if (options.prompt.includes("固定材料复审失败")) throw new Error("模拟复审失败");
        const sessionId = options.resume?.sessionId ?? /验证默认续聊 ([a-z-]+)$/.exec(options.prompt)?.[1] ??
          (options.prompt.includes("会话预览测试") ? "known-session" : undefined);
        return {
          text: options.prompt.startsWith(echoAnswerPrefix) ? options.prompt.slice(echoAnswerPrefix.length)
            : options.prompt === "浮层布局测试"
            ? Array.from({ length: 100 }, (_, index) => `用于核对阅读位置的第 ${index + 1} 行`).join("\n")
            : `测试结果 ${executions}`,
          ...(sessionId ? { sessionId } : {}),
          ...(options.collectDiffs ? { diffCandidates: { candidates: [
            { id: "sample-1", path: "demo.txt", text: options.prompt.includes("换源后的候选") ? "另一来源的差异" : "第一处差异" },
            { id: "sample-2", path: "demo.txt", text: "第二处差异" },
          ], truncated: true } } : {}),
        };
      } }) });
      app.server.on("connection", socket => {
        if (closing) {
          socket.destroy();
          return;
        }
        connections.add(socket);
        socket.once("close", () => connections.delete(socket));
      });
      const origin = await app.listen({ host: "127.0.0.1", port: 0 });
      await use({
        origin,
        databasePath,
        memoryRoot,
        receivedPrompts,
        get executions() { return executions; },
        releaseDelivery() { sessionDelivery.resolve(); },
        resetDelivery() { sessionDelivery = Promise.withResolvers<void>(); },
      });
    } finally {
      sessionDelivery.resolve();
      try {
        const closed = app?.close();
        closing = true;
        // Chromium may preconnect without sending any HTTP request. Node does
        // not treat these sockets as idle when closing the server.
        for (const socket of connections) {
          if (socket.bytesRead === 0 && socket.bytesWritten === 0) socket.destroy();
        }
        await closed;
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  },
});
