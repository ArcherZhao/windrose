import { handoffPromptByteLimit } from "../handoff.ts";
import { RequestError } from "../server/request-error.ts";
import type { EffectiveMemoryConfig } from "./config.ts";
import { assembleReviewSections, assembleSections, memoryToolsHint, renderContextSection, type ContextSection, type SectionKind } from "./dialects.ts";
import { contentHash, readMemoryFile } from "./fs-store.ts";
import { renderTaskWorkingState } from "./l1-projector.ts";
import { observedPreferencesPath, userRulesPath } from "./markdown-store.ts";
import { checkProjectIdentity } from "./project-key.ts";
import { estimateTokens } from "./tokenizer.ts";
import type { CompiledContext, CompileContextInput, ContextItem, ContextManifest, MemoryScope, ProjectIdentity,
  TaskWorkingState } from "./types.ts";

type Candidate = Omit<ContextItem, "tokens"> & { kind: SectionKind; content: string };
const indexTruncated = "\n（索引已按预算截断，其余主题未列出）";

export function compileContext(config: EffectiveMemoryConfig, identity: ProjectIdentity | undefined, input: CompileContextInput,
  state: TaskWorkingState | null, identityWarning?: string): CompiledContext {
  const context = input.context ?? {};
  const enabled = context.enabled !== false;
  const delta = input.mode === "resume" || input.mode === "fork";
  const review = input.mode === "review";
  const manifest: ContextManifest = { mode: input.mode, enabled, included: [], warnings: [],
    memoryTokenBudget: config.tokenBudget, memoryTokens: 0, protectedBytes: Buffer.byteLength(input.prompt) };
  const finish = (compiledPrompt: string, verifiedIdentity?: ProjectIdentity) => {
    const projectProof = verifiedIdentity ? { key: verifiedIdentity.key, metadata: verifiedIdentity.metadata } : undefined;
    const previewDigest = contentHash(`windrose-context-v2\u0000${JSON.stringify(projectProof ?? null)}\u0000${compiledPrompt}`);
    if (context.previewDigest !== undefined && context.previewDigest !== previewDigest) {
      throw new RequestError(409, "记忆或派发内容已变更，请刷新上下文预览", "CONTEXT_PREVIEW_STALE");
    }
    return { compiledPrompt, previewDigest, manifest, ...(projectProof ? { projectProof } : {}) };
  };
  if (!enabled) return finish(input.prompt);
  if (identityWarning) manifest.warnings.push(identityWarning);
  const checked = identity && checkProjectIdentity(config.root, identity);
  if (checked?.warning) manifest.warnings.push(checked.warning);
  const project = checked?.valid ? identity : undefined;
  let hasIndex = false;
  try { hasIndex = Boolean(project && readMemoryFile(config.root, `projects/${project.key}/INDEX.md`)); } catch { /* Reported below. */ }
  if (hasIndex) manifest.memoryMcp = true;
  // Tools only run /compact when it opens the prompt, so it is sent without context sections.
  if (input.mode === "resume" && /^\s*\/compact(?:\s|$)/iu.test(input.prompt)) return finish(input.prompt);
  const scope: MemoryScope = project ? `project:${project.key}` : "global";
  const candidates: Candidate[] = [];
  const addFile = (kind: SectionKind, id: string, title: string, path: string, itemScope: MemoryScope, root = config.root) => {
    try {
      const file = readMemoryFile(root, path);
      if (file?.content.trim()) candidates.push({ kind, id, title, path, scope: itemScope, etag: file.etag, content: file.content });
    } catch { manifest.warnings.push(`无法读取 ${title}`); }
  };
  addFile("user", "USER", "USER.md", userRulesPath, "global");
  addFile("observed", "OBSERVED", "observed-preferences.md", observedPreferencesPath, "global");
  if (project && review) addFile("gotchas", "GOTCHAS", "gotchas.md", `projects/${project.key}/gotchas.md`, scope);
  if (project && !review) addFile("index", "INDEX", "INDEX.md", `projects/${project.key}/INDEX.md`, scope);
  if (project && !delta && config.injectRepoAgentsMdTools.includes(input.toolId)) {
    addFile("repo_agents", "repo:AGENTS", "代码仓 AGENTS.md", "AGENTS.md", scope, input.project.cwd);
  }
  const unsettled = state && state.failedAttempts.length + state.interruptedAttempts.length + state.pendingVerification.length > 0;
  if (project && state && (input.mode === "handoff" || (input.mode === "new" && unsettled))) {
    const content = renderTaskWorkingState(state);
    if (content) candidates.push({ kind: "task_state", id: `task:${state.taskId}`, title: "近期任务状态", scope, content,
      evidenceRefs: [...new Set([...state.reportedDelivery, ...state.failedAttempts, ...state.interruptedAttempts,
        ...state.pendingVerification].map(row => row.evidenceRef))] });
  }

  // A resumed session already holds what it was last given. An unconfirmed delivery does not count.
  const mounted = new Map<string, string | undefined>();
  if (delta) for (const snapshot of input.history ?? []) {
    for (const item of snapshot.included) mounted.set(item.id, snapshot.uncertain ? undefined : item.etag);
  }
  const sections: ContextSection[] = [];
  let bytes = input.hasMaterial ? Buffer.byteLength(assembleSections(input.toolId, delta, [{ kind: "user", body: "" }], "")) : 0;
  const measureBody = (body: string) => {
    const tokens = estimateTokens(body + "\n\n");
    const size = Buffer.byteLength(body) + 2;
    return { body, tokens, size, fits: manifest.memoryTokens + tokens <= config.tokenBudget &&
      (!input.hasMaterial || manifest.protectedBytes + bytes + size <= handoffPromptByteLimit) };
  };
  for (const { kind, content, ...item } of candidates) {
    if (item.etag && mounted.get(item.id) === item.etag) continue;
    const measure = (text: string) => measureBody(renderContextSection(kind, text, input.toolId, review));
    let section = measure(content);
    let truncated = false;
    if (!section.fits && kind === "index") {
      const lines = content.trimEnd().split("\n");
      while (!section.fits && lines.length > 1) {
        lines.pop();
        section = measure(lines.join("\n") + indexTruncated);
        truncated = true;
      }
    }
    if (!section.fits) {
      manifest.warnings.push(`${item.title} 超出上下文预算，本次未挂载`);
      continue;
    }
    bytes += section.size;
    manifest.memoryTokens += section.tokens;
    manifest.included.push({ ...item, tokens: section.tokens, ...(truncated ? { truncated } : {}) });
    sections.push({ kind, body: section.body });
  }
  if (manifest.memoryMcp && !delta && sections.length) {
    const hint = measureBody(memoryToolsHint);
    if (hint.fits) {
      manifest.memoryTokens += hint.tokens;
      sections.push({ kind: "index", body: hint.body });
    }
  }
  const prompt = review ? assembleReviewSections(input.toolId, sections, input.prompt)
    : assembleSections(input.toolId, delta, sections, input.prompt);
  return finish(prompt, project);
}
