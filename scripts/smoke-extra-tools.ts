import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { standaloneWorkspace } from "../src/tools/tool-workspace.ts";
import { runTool } from "../src/tools/adapter.ts";
import { readPaPrivateEnvironment } from "./standalone-pa-environment.ts";

const tools = {
  deepseek: {
    command: process.env.WINDROSE_SMOKE_DEEPSEEK || "dsh",
    args: ["--profile", "acp"],
    marker: "WINDROSE_DEEPSEEK_TEXT",
  },
  antigravity: {
    command: process.env.WINDROSE_SMOKE_ANTIGRAVITY || "agy",
    args: ["acp"],
    marker: "WINDROSE_ANTIGRAVITY_TEXT",
  },
};

const name = process.argv[2];
if (process.argv.length !== 3 || (name !== "deepseek" && name !== "antigravity")) {
  console.error("用法：node scripts/smoke-extra-tools.ts deepseek|antigravity");
  process.exit(2);
}

const tool = tools[name];
readPaPrivateEnvironment();
const command = tool.command.includes("/") ? resolve(tool.command) : tool.command;
const cwd = await mkdtemp(join(tmpdir(), "windrose-tool-smoke-"));
let retainDirectory = false;

try {
  const result = await runTool({ command, args: tool.args }, {
    cwd, workspace: standaloneWorkspace(cwd),
    timeoutMs: 90_000,
    prompt: `Respond with exactly ${tool.marker}. No tools or file operations are needed.`,
  });
  if (result.text.trim() !== tool.marker) {
    throw new Error("工具未返回预期文字标记");
  }
  console.log(`${name}: end_turn, ${tool.marker}`);
} catch (error) {
  retainDirectory = !!(error as { mayStillBeRunning?: boolean } | null)?.mayStillBeRunning;
  if (retainDirectory) console.error(`请核对进程及临时项目目录：${cwd}`);
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  if (!retainDirectory) await rm(cwd, { recursive: true, force: true });
}
