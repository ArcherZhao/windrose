import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { activePreviousCwd, toolLaunchIdentity } from "../tools/adapter.ts";
import type { Project } from "./project-management.ts";
import type { PreviousLaunchPathMap, Tool } from "./service-config.ts";
import { RequestError } from "./request-error.ts";

export function sessionDirectory(project: Project) {
  let cwd: string;
  try { cwd = realpathSync(project.cwd); } catch { throw new RequestError(400, "项目目录不可用"); }
  return { cwd, previousCwd: activePreviousCwd(cwd, project.previousCwd) };
}

export type SessionScopeSet = {
  scope: string;
  previousScopes: string[];
};

function previousLaunchMappings(paths: Tool["previousLaunchPaths"]): readonly PreviousLaunchPathMap[] {
  if (!paths) return [];
  return Array.isArray(paths) ? paths : [paths as PreviousLaunchPathMap];
}

export function sessionScopes(project: Project, tool: Tool, { cwd, previousCwd } = sessionDirectory(project)): SessionScopeSet {
  const scopeFor = (directory: string, command: string, args: string[]) =>
    createHash("sha256").update(JSON.stringify([directory, ...toolLaunchIdentity({ ...tool, command, args })])).digest("hex");
  const scope = scopeFor(cwd, tool.command, tool.args);
  const priorLaunches = previousLaunchMappings(tool.previousLaunchPaths).map(mapping => {
    const mapPath = (value: string) => Object.hasOwn(mapping, value) ? mapping[value]! : value;
    return { command: mapPath(tool.command), args: tool.args.map(mapPath) };
  });
  const previous = new Set<string>();
  const record = (directory: string, command: string, args: string[]) => {
    const candidate = scopeFor(directory, command, args);
    if (candidate !== scope) previous.add(candidate);
  };
  for (const launch of priorLaunches) {
    record(cwd, launch.command, launch.args);
  }
  if (previousCwd) {
    record(previousCwd, tool.command, tool.args);
    for (const launch of priorLaunches) {
      record(previousCwd, launch.command, launch.args);
    }
  }
  return { scope, previousScopes: [...previous] };
}
