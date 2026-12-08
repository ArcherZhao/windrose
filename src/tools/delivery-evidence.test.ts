import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { createDeliveryEvidence } from "./delivery-evidence.ts";
import { workspacePathLocation } from "./workspace-paths.ts";

test("Codex ACP 2.9.0 真实编辑样本只在启用且完成后保留，重复路径片段维持顺序", () => {
  const fixture = JSON.parse(readFileSync(new URL("./testdata/codex-acp-2.9.0-edit.json", import.meta.url), "utf8"));
  assert.equal(fixture.adapterVersion, "2.9.0");
  const collector = createDeliveryEvidence("/work/project", fixture.agent, true);
  const disabled = createDeliveryEvidence("/work/project", fixture.agent);
  for (const event of fixture.updates as SessionUpdate[]) {
    disabled.observe(event);
    collector.observe(event);
    if (event.sessionUpdate === "tool_call" && event.kind === "edit") {
      assert.deepEqual(collector.finishDiffCandidates(), { candidates: [], truncated: false });
    }
  }
  assert.equal(disabled.finishDiffCandidates(), undefined);
  const captured = collector.finishDiffCandidates()!;
  assert.equal(captured.truncated, false);
  assert.deepEqual(captured.candidates.map(({ path, text }) => ({ path, text })),
    [{ path: "fixture.txt", text: "修改前\nalpha\n\n\n修改后\nbeta\n" }]);
  collector.observe({ sessionUpdate: "tool_call", toolCallId: "next-change", title: "edit", kind: "edit",
    status: "completed", content: [
      { type: "diff", path: "fixture.txt", oldText: "second before", newText: "second after" },
      { type: "diff", path: "fixture.txt", oldText: "third before", newText: "third after" },
      { type: "diff", path: "other.txt", newText: "丁".repeat(11_000) },
    ] });
  assert.deepEqual(collector.finishDiffCandidates()?.candidates.map(candidate => candidate.path),
    ["fixture.txt", "fixture.txt", "fixture.txt"]);
  assert.match(collector.finishDiffCandidates()!.candidates[2].text, /third before/);
  assert.equal(collector.finishDiffCandidates()?.truncated, true);
});

test("并行编辑按差异到达顺序输出，片段标识不会跨派发重用", () => {
  function sample() {
    const collector = createDeliveryEvidence("/work/project", "@agentclientprotocol/codex-acp", true);
    for (const id of ["a", "b"]) {
      collector.observe({ sessionUpdate: "tool_call", toolCallId: id, title: "编辑", kind: "edit", status: "pending" });
    }
    for (const [id, text] of [["b", "第一段"], ["a", "第二段"]]) {
      collector.observe({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed",
        content: [{ type: "diff", path: "shared.txt", newText: text }] });
    }
    return collector.finishDiffCandidates()!.candidates;
  }
  const candidates = sample();
  assert.deepEqual(candidates.map(({ text }) => text.split("\n").at(-1)), ["第一段", "第二段"]);
  assert.equal(new Set([...candidates, ...sample()].map(({ id }) => id)).size, 4);
});

test("交付证据关联当轮调用，仅保留完成差异和明确的测试命令", () => {
  const collector = createDeliveryEvidence("/work/project", "@agentclientprotocol/codex-acp");
  const observe = (event: object) => collector.observe(event as SessionUpdate);
  observe({ sessionUpdate: "tool_call_update", toolCallId: "edit", kind: "edit", status: "completed" });
  observe({ sessionUpdate: "tool_call", toolCallId: "edit", kind: "edit", status: "pending", content: [
    { type: "diff", path: "/work/project/src/main.ts", oldText: "OLD_SECRET", newText: "NEW_SECRET" },
    { type: "diff", path: "./src/main.ts" },
    { type: "diff", path: "/work/project-other/x" },
    { type: "diff", path: "file:///work/project/file" },
    { type: "diff", path: "src/\nfile" },
    { type: "diff", path: "src/\u0085control.txt" },
  ] });
  observe({ sessionUpdate: "tool_call", toolCallId: "failed-edit", kind: "edit", status: "failed",
    content: [{ type: "diff", path: "/work/project/not-edited.txt" }] });
  observe({ sessionUpdate: "tool_call", toolCallId: "test", kind: "execute", rawInput: { command: "/bin/zsh -lc 'npm test'", secret: "ARG_SECRET" } });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "test", status: "completed", _meta: { terminal_exit: { exit_code: 0, terminal_id: "test" } } });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "test", status: "completed" });
  observe({ sessionUpdate: "tool_call", toolCallId: "compound", kind: "execute", rawInput: { command: "npm test && echo DONE" }, status: "completed" });
  observe({ sessionUpdate: "tool_call", toolCallId: "simple", kind: "execute", rawInput: { command: "pytest" }, status: "failed", rawOutput: { exitCode: 4, token: "OUTPUT_SECRET" } });
  assert.deepEqual(collector.finish(), {
    files: ["src/main.ts"],
    tests: [{ label: "npm test", status: "completed", exitCode: 0 }, { label: "pytest", status: "failed", exitCode: 4 }],
    truncated: false,
  });
});

test("Hermes 命令预览只读取已识别的 terminal 开始事件，且不把完成状态当通过", () => {
  const collector = createDeliveryEvidence("/work/project", "hermes-agent");
  const observe = (event: object) => collector.observe(event as SessionUpdate);
  const content = [{ type: "content", content: { type: "text", text: "$ node --test" } }];
  observe({ sessionUpdate: "tool_call", toolCallId: "a", kind: "execute", title: "terminal: node --test", content });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" });
  observe({ sessionUpdate: "tool_call", toolCallId: "b", kind: "execute", title: "terminal: echo" });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "b", status: "completed", content });
  observe({ sessionUpdate: "tool_call", toolCallId: "c", kind: "read", title: "terminal: misleading", status: "completed", content });
  assert.deepEqual(collector.finish(), { files: [], tests: [{ label: "node --test", status: "completed" }], truncated: false });
});

test("采集状态与交付摘要受预算限制", () => {
  const collector = createDeliveryEvidence("/work/project");
  for (let i = 0; i < 70; i++) {
    collector.observe({ sessionUpdate: "tool_call", toolCallId: `edit-${i}`, title: "edit", kind: "edit",
      status: "completed", content: Array.from({ length: 20 }, (_, path) => ({ type: "diff",
        path: `src/${i}-${path}`, newText: "x" })) });
  }
  const summary = collector.finish();
  assert.equal(summary.files.length, 24);
  assert.equal(summary.truncated, true);
  assert.equal(summary.files[8], "src/1-0");
});

test("无关读取的完成通知不消耗采集槽", () => {
  const collector = createDeliveryEvidence("/work/project");
  for (let i = 0; i < 70; i++) {
    const toolCallId = `read-${i}`;
    collector.observe({ sessionUpdate: "tool_call", toolCallId, title: "read", kind: "read" });
    collector.observe({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
  }
  collector.observe({ sessionUpdate: "tool_call", toolCallId: "test", title: "test", kind: "execute",
    rawInput: { command: "npm test" }, status: "completed" });
  assert.deepEqual(collector.finish(), {
    files: [], tests: [{ label: "npm test", status: "completed" }], truncated: false,
  });
});

test("显式更新替换旧命令、结构化输出和差异候选", () => {
  const collector = createDeliveryEvidence("/work/project", "@agentclientprotocol/codex-acp");
  const observe = (event: object) => collector.observe(event as SessionUpdate);
  observe({ sessionUpdate: "tool_call", toolCallId: "corrected-command", kind: "execute",
    title: "npm test", rawInput: { command: "npm test" } });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "corrected-command", status: "completed",
    rawInput: { command: "echo test" } });
  observe({ sessionUpdate: "tool_call", toolCallId: "corrected-output", kind: "execute",
    title: "node --test", rawInput: { command: "node --test" }, status: "completed", rawOutput: { exitCode: 0 } });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "corrected-output", rawOutput: { message: "code unavailable" } });
  observe({ sessionUpdate: "tool_call", toolCallId: "split-output", kind: "execute",
    title: "pytest", rawInput: { command: "pytest" } });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "split-output", rawOutput: { exit_code: 0 } });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "split-output", status: "completed" });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "split-output", rawOutput: { exit_code: 2 } });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "split-output", rawInput: null, rawOutput: null });
  observe({ sessionUpdate: "tool_call", toolCallId: "corrected-diff", kind: "edit", title: "edit",
    content: [{ type: "diff", path: "expected.js", newText: "planned" }] });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "corrected-diff", status: "completed",
    content: [{ type: "diff", path: "actual.js", newText: "applied" }] });
  observe({ sessionUpdate: "tool_call", toolCallId: "removed-diff", kind: "edit", title: "edit",
    content: [{ type: "diff", path: "removed.js", newText: "planned" }] });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "removed-diff", status: "completed", content: [] });
  observe({ sessionUpdate: "tool_call", toolCallId: "text-only", kind: "edit", title: "edit",
    content: [{ type: "diff", path: "preview.js", newText: "planned" }] });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "text-only", status: "completed",
    content: [{ type: "content", content: { type: "text", text: "No change" } }] });
  assert.deepEqual(collector.finish(), {
    files: ["actual.js"],
    tests: [{ label: "node --test", status: "completed" }, { label: "pytest", status: "completed", exitCode: 2 }],
    truncated: false,
  });
});

const codex = "@agentclientprotocol/codex-acp";
const cwd = "/checkout/main";

function recordEdit(evidence: ReturnType<typeof createDeliveryEvidence>, path: string, status: "completed" | "failed" = "completed") {
  evidence.observe({ sessionUpdate: "tool_call", toolCallId: path, title: "修改文件", kind: "edit", status,
    content: [{ type: "diff", path, oldText: "old", newText: "new" }] });
}

test("交付文件和差异区分主目录与同名额外目录，只保留本轮目录内的完成编辑", () => {
  const evidence = createDeliveryEvidence(cwd, codex, true, ["/checkout/first/shared", "/checkout/second/shared"]);
  for (const path of ["src/file.ts", "/checkout/first/shared/src/file.ts", "/checkout/second/shared/src/file.ts",
    "/checkout/first/shared-old/src/file.ts", "/checkout/second/shared/../secret.ts"]) recordEdit(evidence, path);
  recordEdit(evidence, "/checkout/first/shared/src/failed.ts", "failed");

  const files = ["src/file.ts", "@workspace/shared-287542ccd0cd/src/file.ts", "@workspace/shared-1eb3ba65297f/src/file.ts"];
  assert.deepEqual(evidence.finish().files, files);
  assert.deepEqual(evidence.finishDiffCandidates()?.candidates.map(({ path, text }) => ({ path, text })),
    files.map(path => ({ path, text: "修改前\nold\n\n修改后\nnew" })));
});

test("主目录中形似标签的路径也能在单目录项目中正确还原", () => {
  const path = "@workspace/nested-d14e434b0d05/src/file.ts";
  const single = createDeliveryEvidence(cwd, codex, true);
  recordEdit(single, path);
  assert.deepEqual(single.finish().files, [`./${path}`]);
  assert.deepEqual(workspacePathLocation(cwd, [], single.finish().files[0]!), { root: cwd, relativePath: path });

  const multiple = createDeliveryEvidence(cwd, codex, true, ["/checkout/main/nested"]);
  recordEdit(multiple, path);
  recordEdit(multiple, "nested/src/file.ts");
  assert.deepEqual(multiple.finish().files, [`./${path}`, path]);
});

test("审稿将标签还原到实际授权目录，拒绝已移除目录和越界路径", () => {
  const shared = "/checkout/first/shared";
  const label = "@workspace/shared-287542ccd0cd/src/file.ts";
  assert.deepEqual(workspacePathLocation(cwd, [shared], label), { root: shared, relativePath: "src/file.ts" });
  assert.deepEqual(workspacePathLocation(cwd, [shared], `./${label}`), { root: cwd, relativePath: label });
  const ordinary = "@workspace/src/file.ts";
  assert.deepEqual(workspacePathLocation(cwd, [], ordinary), { root: cwd, relativePath: ordinary });
  assert.equal(workspacePathLocation(cwd, [], label), undefined);
  assert.equal(workspacePathLocation(cwd, [shared], "@workspace/shared-287542ccd0cd/../private.ts"), undefined);
  assert.equal(workspacePathLocation(cwd, [shared], "/checkout/first/private.ts"), undefined);
});
