import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { memoryMcpApproval, memoryMcpServer } from "./mcp-mount.ts";
import { handleMcpRequest } from "./mcp-server.ts";

const projectKey = "shared~mcp";

function memoryRoot(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "windrose-mcp-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const key of [projectKey, "shared~other"]) mkdirSync(join(root, "projects", key, "topics"), { recursive: true });
  mkdirSync(join(root, "system"));
  writeFileSync(join(root, "system/USER.md"), "- 个人规则\n");
  writeFileSync(join(root, "projects", projectKey, "topics/fork.md"), "# 会话分叉\n> 摘要：分叉不阻塞\n\n细节\n");
  writeFileSync(join(root, "projects", projectKey, "gotchas.md"), "长".repeat(20_000));
  writeFileSync(join(root, "projects/shared~other/gotchas.md"), "其他项目的会话分叉秘密\n");
  return root;
}

test("记忆服务只读取当前项目和全局文件，越界路径返回工具错误", t => {
  const root = memoryRoot(t);
  const call = (name: string, input: object) => {
    const { result } = handleMcpRequest(root, projectKey, { id: 1, method: "tools/call", params: { name, arguments: input } }) as
      { result: { content: { text: string }[]; isError?: boolean } };
    return { text: result.content[0].text, error: result.isError === true };
  };
  assert.match(call("memory_read", { path: "topics/fork.md" }).text, /仅供参考[\s\S]*细节/);
  assert.equal(call("memory_read", { path: "USER.md" }).text, "- 个人规则\n");
  const long = call("memory_read", { path: "gotchas.md" }).text;
  assert.ok(Buffer.byteLength(long) < 33 * 1024);
  assert.match(long, /长\n（文件过长/);
  for (const path of ["../shared~other/gotchas.md", "projects/shared~other/gotchas.md", "/etc/passwd", "topics/../../shared~other/gotchas.md",
    "project.meta.json", "topics/missing.md", 1]) assert.equal(call("memory_read", { path }).error, true, String(path));
  assert.match(call("memory_search", { query: "会话分叉" }).text, /topics\/fork\.md/);
  assert.doesNotMatch(call("memory_search", { query: "会话分叉" }).text, /秘密/);
  assert.equal(call("memory_search", { query: "支付网关" }).text, "没有匹配的记忆。");
  assert.equal(call("memory_write", {}).error, true);
});

test("独立进程完成握手并声明只读，输入关闭后退出", async t => {
  const { command, args } = memoryMcpServer({ root: memoryRoot(t), projectKey });
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => { child.kill(); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const request = async (id: number, method: string, params = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return JSON.parse((await lines.next()).value);
  };
  assert.equal((await request(1, "initialize", { protocolVersion: "2025-03-26" })).result.protocolVersion, "2025-03-26");
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n不是 JSON\n');
  const { tools } = (await request(2, "tools/list")).result;
  assert.deepEqual(tools.map((tool: any) => [tool.name, tool.annotations.readOnlyHint]), [["memory_read", true], ["memory_search", true]]);
  assert.equal((await request(3, "resources/list")).error.code, -32601);
  child.stdin.end();
  assert.deepEqual(await once(child, "exit"), [0, null]);
});

test("只以一次性选项放行，缺少该选项时不放行", () => {
  const toolCall = { name: "mcp__windrose-memory__memory_read" };
  const always = { kind: "allow_always", optionId: "always" };
  assert.deepEqual(memoryMcpApproval({ toolCall, options: [always, { kind: "allow_once", optionId: "once" }] }),
    { outcome: { outcome: "selected", optionId: "once" } });
  assert.equal(memoryMcpApproval({ toolCall, options: [always] }), undefined);
  assert.equal(memoryMcpApproval({ toolCall: { name: "mcp__other__memory_read" }, options: [{ kind: "allow_once", optionId: "once" }] }), undefined);
});
