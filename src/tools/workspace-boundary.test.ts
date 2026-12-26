import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parseSync, traverse } from "@babel/core";

// Keep the raw capabilities at the boundaries. Project code obtains its
// workspace from ProjectCatalog and can only use the guarded drivers.
test("项目工具启动、协议连接及原生请求只能通过受检入口", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const raw: string[] = [];
  for (const area of ["server", "tools"]) {
    for (const name of readdirSync(join(root, area), { recursive: true, encoding: "utf8" })) {
      if (!name.endsWith(".ts") || /\.test[.-]/.test(name)) continue;
      const file = area + "/" + name.replaceAll("\\", "/");
      const source = readFileSync(join(root, file), "utf8");
      if (!/child_process|tool-workspace|acp-v[12]|agentclientprotocol|\.stdin|\.agent\b/.test(source)) continue;
      const tree = parseSync(source, { configFile: false, babelrc: false, parserOpts: { plugins: ["typescript"] } })!;
      traverse(tree, {
        noScope: true,
        ImportDeclaration({ node }) {
          if (node.importKind === "type") return;
          const from = node.source.value;
          for (const item of node.specifiers) {
            if (item.type === "ImportSpecifier" && item.importKind === "type") continue;
            const symbol = item.type === "ImportSpecifier" && item.imported.type === "Identifier" ? item.imported.name : "*";
            if (/^(node:)?child_process$/.test(from)) raw.push(file + ":" + symbol);
            if (/acp-v[12]\.ts$/.test(from)) assert.equal(file, "tools/adapter.ts");
            if (from.startsWith("@agentclientprotocol/sdk") && ["client", "*"].includes(symbol)) {
              assert.match(file, /^tools\/acp-v[12]\.ts$/);
            }
            if (from.endsWith("tool-workspace.ts")) {
              assert.notEqual(symbol, "standaloneWorkspace", file);
              assert.notEqual(symbol, "*", file);
              if (symbol === "projectWorkspace" || symbol === "systemWorkspace") assert.equal(file, "server/project-management.ts");
            }
          }
        },
        CallExpression(path) {
          if (path.node.callee.type !== "Identifier" || path.node.callee.name !== "spawn") return;
          const fn = path.findParent(parent => parent.isFunctionDeclaration());
          raw.push(file + ":" + (fn?.node.type === "FunctionDeclaration" ? fn.node.id?.name : "unknown") + ":spawn");
        },
        MemberExpression(path) {
          const expr = path.toString();
          if (expr === "rawConnection.agent") {
            assert.equal(path.parentPath.toString(), "guardAgent(rawConnection.agent, workspace)");
            raw.push(file + ":guardAgent");
          }
          if (expr.endsWith(".stdin.write")) {
            const fn = path.findParent(parent => parent.isFunctionDeclaration());
            raw.push(file + ":" + (fn?.node.type === "FunctionDeclaration" ? fn.node.id?.name : "unknown") + ":stdin");
          }
        },
      });
    }
  }
  assert.deepEqual(raw.sort(), [
    "server/local-approval.ts:execFile", "server/startup.ts:execFile", "server/worktree-snapshot.ts:git:spawn", "server/worktree-snapshot.ts:spawn",
    "tools/adapter.ts:attemptAgent:stdin", "tools/adapter.ts:execFile", "tools/adapter.ts:guardAgent", "tools/managed-execution.ts:execFile",
    "tools/status-providers.ts:sendNativeRequest:stdin", "tools/tool-workspace.ts:spawn", "tools/tool-workspace.ts:spawnTool:spawn",
  ]);
});
