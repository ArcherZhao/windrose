import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { activePreviousCwd, toolLaunchIdentity } from "../tools/adapter.ts";
import type { Project } from "./project-management.ts";
import type { Tool } from "./service-config.ts";
import { RequestError } from "./request-error.ts";

export function sessionDirectory(project: Project) {
  let cwd: string;
  try { cwd = realpathSync(project.cwd); } catch { throw new RequestError(400, "项目目录不可用"); }
  return { cwd, previousCwd: activePreviousCwd(cwd, project.previousCwd) };
}

export function sessionScopes(project: Project, tool: Tool, { cwd, previousCwd } = sessionDirectory(project)) {
  const scopeFor = (directory: string, command: string, args: string[]) =>
    createHash("sha256").update(JSON.stringify([directory, ...toolLaunchIdentity({ ...tool, command, args })])).digest("hex");
  const scope = scopeFor(cwd, tool.command, tool.args);
  if ((project.previousCwd && !previousCwd) || (!previousCwd && !tool.previousLaunchPaths)) return { scope };
  const formerPath = (value: string) => {
    const paths = tool.previousLaunchPaths;
    return paths && Object.hasOwn(paths, value) ? paths[value]! : value;
  };
  const previousScope = scopeFor(previousCwd ?? cwd, formerPath(tool.command), tool.args.map(formerPath));
  return { scope, previousScope };
}
