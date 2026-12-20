import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { parsePatch } from "diff";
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

type V2DiffContent = { paths: string[]; fragments: DiffCandidate[]; partial: boolean };
type V2Call = {
  kind?: string;
  status?: string;
  label?: string;
  content: { terminalId?: string; omittedTerminalReference?: true; diff?: V2DiffContent }[];
  truncated: boolean;
};
type V2Terminal = { label?: string; commandReported?: boolean; exitCode?: number; signal?: string };

/** Collect v2 snapshots after the session driver has isolated pre-existing work. */
export function createV2DeliveryEvidence(root: string, agentName?: string, collectDiffs = false, additionalDirectories: readonly string[] = []) {
  const primaryRoot = resolve(root);
  const roots = new Set([primaryRoot, ...additionalDirectories.map(directory => resolve(directory))]);
  const maxPathLength = Math.max(...Array.from(roots, path => path.length + 241));
  const codex = agentName === "@agentclientprotocol/codex-acp" || agentName === "codex-acp";
  const retainDiffs = collectDiffs && codex;
  const calls = new Map<string, V2Call>();
  const terminals = new Map<string, V2Terminal>();
  let truncated = false;
  let omittedCall = false;
  let fragmentBytes = 0;
  let fragmentCount = 0;

  function pathLabel(path: unknown) {
    return typeof path === "string" && isAbsolute(path) ? projectPath(primaryRoot, roots, maxPathLength, path) : undefined;
  }

  function diff(raw: Record<string, unknown>, discarded: boolean): V2DiffContent {
    const paths = new Set<string>();
    const changes = Array.isArray(raw.changes) ? raw.changes : [];
    const fragments: DiffCandidate[] = [];
    let partial = changes.length === 0 || changes.length > maxContent;
    for (const item of changes.slice(0, maxContent)) {
      const change = object(item);
      if (!change || !["add", "delete", "modify", "move", "copy"].includes(String(change.operation))) {
        partial = true;
        continue;
      }
      const path = pathLabel(change.path);
      const pair = change.operation === "move" || change.operation === "copy";
      const oldPath = pair ? pathLabel(change.oldPath) : undefined;
      if (!path || (pair && !oldPath)) {
        partial = true;
        continue;
      }
      if (oldPath && change.operation === "move") paths.add(oldPath);
      paths.add(path);
      if (!retainDiffs) continue;
      const patch = object(raw.patch);
      const text = patch?.format === "git_patch" && typeof patch.text === "string" ? patch.text : undefined;
      // A whole patch may describe several files. Keep a single-file patch only
      // when both paths agree with the structured change and the header.
      if (discarded || changes.length !== 1 || !text || fragmentCount >= maxFragments ||
        fragmentBytes + Buffer.byteLength(text) + Buffer.byteLength(path) > handoffMaterialByteLimit ||
        !matchesSingleGitPatch(text, change, primaryRoot)) {
        partial = true;
        continue;
      }
      const safe = text.toWellFormed();
      fragments.push({ id: randomUUID(), path, text: safe });
      fragmentBytes += Buffer.byteLength(safe) + Buffer.byteLength(path);
      fragmentCount++;
    }
    return { paths: [...paths], fragments, partial };
  }

  function content(item: unknown, discarded: boolean): V2Call["content"][number] {
    const raw = object(item);
    if (raw?.type === "terminal") {
      if (typeof raw.terminalId === "string" && raw.terminalId && raw.terminalId.length <= 128) {
        return { terminalId: raw.terminalId };
      }
      // An unretained terminal ID still represents a reference in this call.
      return { omittedTerminalReference: true };
    }
    if (raw?.type === "diff") return { diff: diff(raw, discarded) };
    return {};
  }

  function releaseFragments(call: V2Call) {
    for (const block of call.content) {
      const diff = block.diff;
      if (!diff?.fragments.length) continue;
      for (const candidate of diff.fragments) {
        fragmentBytes -= Buffer.byteLength(candidate.text) + Buffer.byteLength(candidate.path);
        fragmentCount--;
      }
      diff.fragments = [];
      // Keep file evidence and indicate that the patch is no longer retained
      // if a later update reports completion without replacing content.
      diff.partial = true;
    }
  }

  function observe(update: Record<string, unknown>) {
    if (update.sessionUpdate === "terminal_update") {
      const id = update.terminalId;
      if (typeof id !== "string" || !id || id.length > 128) return;
      if (!terminals.has(id) && terminals.size >= maxCalls) {
        truncated = true;
        return;
      }
      const terminal = terminals.get(id) ?? {};
      if (update.command !== undefined) {
        terminal.commandReported = update.command !== null;
        terminal.label = testLabel(update.command, codex);
      }
      if (update.exitStatus !== undefined) {
        const exit = object(update.exitStatus);
        terminal.exitCode = typeof exit?.exitCode === "number" && Number.isSafeInteger(exit.exitCode) ? exit.exitCode : undefined;
        terminal.signal = typeof exit?.signal === "string" ? exit.signal : undefined;
      }
      terminals.set(id, terminal);
      return;
    }
    const chunk = update.sessionUpdate === "tool_call_content_chunk";
    if (!chunk && update.sessionUpdate !== "tool_call_update") return;
    const id = update.toolCallId;
    if (typeof id !== "string" || !id || id.length > 128 || (!calls.has(id) && calls.size >= maxCalls)) {
      omittedCall = true;
      return;
    }
    const call = calls.get(id) ?? { content: [], truncated: false };
    calls.set(id, call);
    if (chunk) {
      if (call.content.length >= maxContent) call.truncated = true;
      else call.content.push(content(update.content, call.status === "failed" || call.status === "cancelled"));
      return;
    }
    if (update.kind !== undefined) call.kind = typeof update.kind === "string" ? update.kind : undefined;
    if (update.status !== undefined) call.status = typeof update.status === "string" ? update.status : undefined;
    if (update.rawInput !== undefined) call.label = testLabel(object(update.rawInput)?.command, codex);
    const discarded = call.status === "failed" || call.status === "cancelled";
    if (discarded || update.content !== undefined) releaseFragments(call);
    if (update.content !== undefined) {
      const blocks = Array.isArray(update.content) ? update.content : [];
      call.content = blocks.slice(0, maxContent).map(block => content(block, discarded));
      call.truncated = blocks.length > maxContent;
    }
  }

  function finish(): DeliveryEvidence {
    const files = new Set<string>();
    const tests: TestEvidence[] = [];
    const terminalReferences = (call: V2Call) => new Set(call.content.flatMap(item => item.terminalId ? [item.terminalId] : []));
    const referenceCounts = new Map<string, number>();
    // Omitted calls or content can hide a second reference to any known terminal.
    // A full replacement clears content truncation, but omitted call IDs cannot be tracked.
    const referencesIncomplete = omittedCall || [...calls.values()].some(call => call.truncated);
    // A terminal reference is display information, and can appear in several calls.
    // Use each call's final content to verify the exit has a unique attribution.
    for (const call of calls.values()) {
      for (const id of terminalReferences(call)) {
        referenceCounts.set(id, (referenceCounts.get(id) ?? 0) + 1);
      }
    }
    let partial = truncated || referencesIncomplete;
    for (const call of calls.values()) {
      const omittedTerminalReference = call.content.some(item => item.omittedTerminalReference);
      partial ||= omittedTerminalReference;
      if (call.status === "completed") {
        const paths = new Set(call.content.flatMap(item => item.diff?.paths ?? []));
        partial ||= paths.size > maxCallFiles;
        for (const path of [...paths].slice(0, maxCallFiles)) {
          if (files.has(path)) continue;
          if (files.size >= maxFiles) partial = true;
          else files.add(path);
        }
      }
      if (referencesIncomplete || omittedTerminalReference || call.kind !== "execute" ||
          (call.status !== "completed" && call.status !== "failed")) continue;
      const refs = terminalReferences(call);
      if (refs.size !== 1) continue;
      const terminalId = [...refs][0]!;
      if (referenceCounts.get(terminalId) !== 1) continue;
      const terminal = terminals.get(terminalId);
      const label = call.label ?? terminal?.label;
      if (!label || !terminal || terminal.exitCode === undefined || terminal.signal) continue;
      if (terminal.commandReported && !terminal.label) continue;
      if (terminal.label && call.label && terminal.label !== call.label) continue;
      if (tests.length >= maxTests) partial = true;
      else tests.push({ label, status: call.status === "failed" || terminal.exitCode !== 0 ? "failed" : "completed",
        exitCode: terminal.exitCode });
    }
    return { files: [...files], tests, truncated: partial };
  }

  function finishDiffCandidates(): DiffCandidates | undefined {
    if (!retainDiffs) return undefined;
    const candidates: DiffCandidate[] = [];
    let partial = truncated || omittedCall;
    let bytes = 0;
    for (const call of calls.values()) {
      if (call.status !== "completed") continue;
      partial ||= call.truncated;
      for (const block of call.content) {
        if (!block.diff) continue;
        partial ||= block.diff.partial;
        for (const candidate of block.diff.fragments) {
          const size = Buffer.byteLength(candidate.path) + Buffer.byteLength(candidate.text);
          if (candidates.length >= maxFragments || bytes + size > handoffMaterialByteLimit) partial = true;
          else {
            candidates.push(candidate);
            bytes += size;
          }
        }
      }
    }
    return { candidates, truncated: partial };
  }

  return { observe, finish, finishDiffCandidates };
}

function matchesSingleGitPatch(text: string, change: Record<string, unknown>, root: string) {
  if ((text.match(/^diff --git /gm) ?? []).length !== 1 || !text.startsWith("diff --git ")) return false;
  const oldPath = change.oldPath ?? change.path;
  const newPath = change.path;
  if (typeof oldPath !== "string" || typeof newPath !== "string") return false;
  const header = text.split("\n", 1)[0];
  if (header !== `diff --git ${oldPath} ${newPath}` &&
    header !== `diff --git a/${relative(root, oldPath)} b/${relative(root, newPath)}`) return false;
  try {
    const patches = parsePatch(text);
    if (patches.length !== 1) return false;
    const patch = patches[0];
    function matches(filename: string | undefined, expected: unknown, prefix: string) {
      return typeof filename === "string" && typeof expected === "string" &&
        (filename === expected || (filename.startsWith(prefix) && resolve(root, filename.slice(prefix.length)) === expected));
    }
    const empty = patch.hunks.length === 0;
    return (change.operation === "add" && !empty ? patch.oldFileName === "/dev/null" : matches(patch.oldFileName, oldPath, "a/")) &&
      (change.operation === "delete" && !empty ? patch.newFileName === "/dev/null" : matches(patch.newFileName, newPath, "b/"));
  } catch {
    return false;
  }
}
