import * as adapter from "./adapter.ts";
import { standaloneWorkspace, type ToolWorkspace } from "./tool-workspace.ts";

// Each invocation owns its own session bindings, even when fixtures reuse options.
export function standalone<T extends { cwd: string; workspace: ToolWorkspace }, R>(
  invoke: (tool: adapter.ToolCommand, options: T) => R,
) {
  return (tool: adapter.ToolCommand, options: Omit<T, "workspace">) =>
    invoke(tool, { ...options, workspace: standaloneWorkspace(options.cwd) } as T);
}

export const runTool = standalone(adapter.runTool);

export const readToolSettings = standalone(adapter.readToolSettings);

export const readToolHandshake = standalone(adapter.readToolHandshake);

export const listToolSessions = standalone(adapter.listToolSessions);

export const options = { cwd: process.cwd(), prompt: "Say hello\n\nKeep it short.", timeoutMs: 2_000 };
