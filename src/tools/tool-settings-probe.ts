import { accessSync, constants, readFileSync, realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import type { ToolCommand } from "./adapter.ts";

function isDeepSeekLauncher(tool: ToolCommand, cwd: string) {
  const candidates = tool.command.includes("/") ? [resolve(cwd, tool.command)]
    : (tool.env?.PATH ?? process.env.PATH ?? "/usr/bin:/bin").split(delimiter)
      .map(path => resolve(cwd, path, tool.command));
  for (const candidate of candidates) {
    try { accessSync(candidate, constants.X_OK); } catch { continue; }
    try {
      const entry = realpathSync(candidate);
      const root = dirname(dirname(entry));
      const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
      return pkg.name === "@deepseek-ai/dsh" && typeof pkg.bin?.dsh === "string" &&
        resolve(root, pkg.bin.dsh) === entry;
    } catch {
      return false;
    }
  }
  return false;
}

function patchPosition(args: string[]) {
  if (args[0] === "plugin") throw new Error("DeepSeek 工具选项探测需要会话配置档");
  let index = args[0] && !args[0].startsWith("-") ? 1 : 0;
  while (index < args.length) {
    const flag = args[index];
    if (flag === "--from-default-profile" || flag.startsWith("--from-default-profile=")) {
      throw new Error("DeepSeek 工具选项探测不能替换配置档");
    }
    if (flag === "--profile" || flag === "--patch") index += 2;
    else if (flag.startsWith("--profile=") || flag.startsWith("--patch=")) index++;
    else break;
  }
  return index;
}

export async function withProbeStorage<T>(tool: ToolCommand, cwd: string, probe: (entry: ToolCommand) => Promise<T>) {
  if (!isDeepSeekLauncher(tool, cwd)) return probe(tool);

  const position = patchPosition(tool.args);
  const directory = await mkdtemp(join(tmpdir(), "windrose-dsh-probe-"));
  try {
    // DeepSeek persists session/new even when no prompt was sent. Isolate only its log store.
    const patch = join(directory, "session-storage.yml");
    const root = JSON.stringify(join(directory, "sessions"));
    await writeFile(patch, `- id: session-persistence-jsonl\n  config:\n    root: ${root}\n`);
    const args = [...tool.args.slice(0, position), "--patch", patch, ...tool.args.slice(position)];
    return await probe({ ...tool, args });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
