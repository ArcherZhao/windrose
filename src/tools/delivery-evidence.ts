import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { handoffMaterialByteLimit } from "../handoff.ts";
import { workspaceFileLocation, workspacePathLabel } from "./workspace-paths.ts";

type TerminalStatus = "completed" | "failed";
type TestEvidence = { label: string; status: TerminalStatus; exitCode?: number };
export type DeliveryEvidence = { files: string[]; tests: TestEvidence[]; truncated: boolean };
type DiffCandidate = { id: string; path: string; text: string };
export type DiffCandidates = { candidates: DiffCandidate[]; truncated: boolean };

type Call = {
  kind?: string;
  status?: TerminalStatus;
  label?: string;
  exitCode?: number;
  files?: Set<string>;
  fragments?: (DiffCandidate & { order: number })[];
};

const testCommands = new Set(["npm test", "pnpm test", "yarn test", "node --test", "pytest",
  "python -m pytest", "go test ./...", "cargo test"]);
const fileKinds = new Set(["edit", "delete", "move"]);
const maxCalls = 64;
const maxContent = 16;
const maxCallFiles = 8;
const maxFiles = 24;
const maxTests = 12;
const maxFragments = 16;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function testLabel(value: unknown, codex: boolean) {
  if (typeof value !== "string" || value.length > 160 || /[\r\n]/u.test(value)) return;
  let label = value.trim();
  if (codex) {
    const shell = /^(?:\/(?:[\w.-]+\/)*)?(?:bash|zsh|sh) +-(?:lc|cl|c) +(['"])([^'"]+)\1$/u.exec(label);
    if (shell) label = shell[2];
  }
  return testCommands.has(label) ? label : undefined;
}

function projectPath(primaryRoot: string, roots: ReadonlySet<string>, maxLength: number, value: unknown) {
  if (typeof value !== "string" || !value || value.length > maxLength ||
      /[\p{Cc}\\]/u.test(value) || /^[a-z][a-z\d+.-]*:/iu.test(value)) return;
  const location = workspaceFileLocation(resolve(primaryRoot, value), roots);
  if (location && location.relativePath.length <= 240) {
    return workspacePathLabel(location.root, location.relativePath, primaryRoot);
  }
}

export function createDeliveryEvidence(root: string, agentName?: string, collectDiffs = false, additionalDirectories: readonly string[] = []) {
  const primaryRoot = resolve(root);
  const roots = new Set([primaryRoot, ...additionalDirectories.map(directory => resolve(directory))]);
  let maxPathLength = primaryRoot.length + 241;
  for (const path of roots) maxPathLength = Math.max(maxPathLength, path.length + 241);
  const calls = new Map<string, Call>();
  const codex = agentName === "@agentclientprotocol/codex-acp";
  const retainDiffs = collectDiffs && codex;
  let truncated = false;
  let fragmentsTruncated = false;
  let fragmentBytes = 0;
  let fragmentCount = 0;
  let nextFragmentId = 0;

  return {
    observe(update: SessionUpdate) {
      const isStart = update.sessionUpdate === "tool_call";
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
      const { toolCallId, kind, status, content } = update;
      const terminal = status === "completed" || status === "failed";
      const relevantKind = kind === "execute" || Boolean(kind && fileKinds.has(kind));
      let call = calls.get(toolCallId);
      if (!call && !relevantKind) return;
      if (!toolCallId || toolCallId.length > 128 || (!call && calls.size >= maxCalls)) {
        truncated = true;
        if (retainDiffs && kind && fileKinds.has(kind)) fragmentsTruncated = true;
        return;
      }
      if (!call) {
        call = {};
        calls.set(toolCallId, call);
      }
      if (kind) call.kind = kind;
      if (terminal) call.status = status;

      if (call.kind === "execute") {
        if (update.rawInput != null) {
          call.label = testLabel(object(update.rawInput)?.command, codex);
        } else if (isStart && agentName === "hermes-agent" && update.title?.startsWith("terminal: ") &&
          content?.length === 1 && content[0].type === "content" && content[0].content.type === "text" &&
          content[0].content.text.length <= 162 && content[0].content.text.startsWith("$ ")) {
          call.label = testLabel(content[0].content.text.slice(2), false);
        }
        const exit = codex ? object(update._meta?.terminal_exit) : undefined;
        const correlatedExit = exit?.terminal_id === toolCallId ? exit : undefined;
        if (update.rawOutput != null || correlatedExit) {
          const rawOutput = object(update.rawOutput);
          const code = rawOutput?.exitCode ?? rawOutput?.exit_code ?? correlatedExit?.exit_code;
          call.exitCode = typeof code === "number" && Number.isSafeInteger(code) ? code : undefined;
        }
      }
      if (content && call.kind && fileKinds.has(call.kind)) {
        if (content.length > maxContent) {
          truncated = true;
          if (retainDiffs) fragmentsTruncated = true;
        }
        if (retainDiffs) {
          for (const fragment of call.fragments ?? []) {
            fragmentBytes -= Buffer.byteLength(fragment.text) + Buffer.byteLength(fragment.path);
            fragmentCount--;
          }
          call.fragments = [];
        }
        let paths: Set<string> | undefined;
        for (let index = 0; index < Math.min(content.length, maxContent); index++) {
          const block = content[index];
          if (block.type !== "diff") continue;
          paths ??= new Set();
          const path = projectPath(primaryRoot, roots, maxPathLength, block.path);
          if (!path) {
            if (retainDiffs) fragmentsTruncated = true;
            continue;
          }
          if (retainDiffs) {
            const { oldText, newText } = block;
            if (typeof newText !== "string" || (oldText != null && typeof oldText !== "string") ||
              (!oldText && !newText)) {
              fragmentsTruncated = true;
            } else {
              const size = Buffer.byteLength(oldText ?? "") + Buffer.byteLength(newText) + Buffer.byteLength(path);
              if (fragmentCount >= maxFragments || fragmentBytes + size >= handoffMaterialByteLimit) {
                fragmentsTruncated = true;
              } else {
                const text = `修改前\n${oldText ?? ""}\n\n修改后\n${newText}`.toWellFormed();
                const bytes = Buffer.byteLength(text) + Buffer.byteLength(path);
                if (fragmentBytes + bytes > handoffMaterialByteLimit) fragmentsTruncated = true;
                else {
                  call.fragments!.push({ id: randomUUID(), order: ++nextFragmentId, path, text });
                  fragmentBytes += bytes;
                  fragmentCount++;
                }
              }
            }
          }
          if (paths.has(path)) continue;
          if (paths.size >= maxCallFiles) {
            truncated = true;
            continue;
          }
          paths.add(path);
        }
        call.files = paths;
      }
    },
    finish(): DeliveryEvidence {
      const files = new Set<string>();
      const tests: TestEvidence[] = [];
      for (const call of calls.values()) {
        if (call.status === "completed" && call.kind && fileKinds.has(call.kind)) {
          for (const path of call.files ?? []) {
            if (files.has(path)) continue;
            if (files.size === maxFiles) truncated = true;
            else files.add(path);
          }
        }
        if (call.kind !== "execute" || !call.label || !call.status) continue;
        if (tests.length === maxTests) truncated = true;
        else tests.push({ label: call.label, status: call.status,
          ...(call.exitCode === undefined ? {} : { exitCode: call.exitCode }) });
      }
      return { files: [...files], tests, truncated };
    },
    finishDiffCandidates(): DiffCandidates | undefined {
      if (!retainDiffs) return undefined;
      return {
        candidates: Array.from(calls.values()).flatMap(call =>
          call.status === "completed" && call.kind && fileKinds.has(call.kind) ? call.fragments ?? [] : [])
          .sort((left, right) => left.order - right.order).map(({ id, path, text }) => ({ id, path, text })),
        truncated: fragmentsTruncated,
      };
    },
  };
}
