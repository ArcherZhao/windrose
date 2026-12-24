import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { standaloneWorkspace } from "../src/tools/tool-workspace.ts";
import { runTool } from "../src/tools/adapter.ts";
import { readPaPrivateEnvironment } from "./standalone-pa-environment.ts";

readPaPrivateEnvironment();
const cwd = await mkdtemp(join(tmpdir(), "windrose-smoke-"));
const toolOptions = () => ({ cwd, workspace: standaloneWorkspace(cwd), timeoutMs: 90_000 });
let retainDirectory = false;

try {
  const codex = await runTool({
    command: process.env.WINDROSE_SMOKE_CODEX ?? resolve("adapters/codex/node_modules/.bin/codex-acp"),
    args: [],
  }, {
    ...toolOptions(),
    prompt: "Respond with exactly WINDROSE_CODEX_TEXT. No tools or file operations are needed.",
  });
  if (codex.text.trim() !== "WINDROSE_CODEX_TEXT") throw new Error("Codex 未返回预期标记");
  console.log("Codex: end_turn, 可见正文", JSON.stringify(codex.text));

  const hermes = await runTool({
    command: process.env.WINDROSE_SMOKE_HERMES ?? "hermes-acp",
    args: [],
  }, {
    ...toolOptions(),
    prompt: `Read the following result and append _HERMES to its marker. Return only the new marker. No tools or file operations are needed.\n\nResult:\n${codex.text}`,
  });
  if (hermes.text.trim() !== "WINDROSE_CODEX_TEXT_HERMES") throw new Error("Hermes 未返回预期交接标记");
  console.log("Hermes: end_turn, 交接正文", JSON.stringify(hermes.text));
} catch (error) {
  retainDirectory = !!(error as { mayStillBeRunning?: boolean }).mayStillBeRunning;
  throw error;
} finally {
  if (!retainDirectory) await rm(cwd, { recursive: true, force: true });
}
