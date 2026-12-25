import { handoffPromptByteLimit } from "../handoff.ts";
import { RequestError } from "../server/request-error.ts";
import type { EffectiveMemoryConfig } from "./config.ts";
import { assembleReviewSections, assembleSections, renderContextSection, type ContextSection } from "./dialects.ts";
import { contentHash, readMemoryFile } from "./fs-store.ts";
import type { MemoryIndexer } from "./indexer.ts";
import { renderTaskWorkingState } from "./l1-projector.ts";
import { ineffectiveness } from "./markdown-store.ts";
import { retrieveMemory } from "./retriever.ts";
import { estimateTokens } from "./tokenizer.ts";
import type { CompiledContext, CompileContextInput, ContextItem, ContextManifest, MemoryItem,
  MemoryProject, MemoryScope, ProjectIdentity, TaskWorkingState } from "./types.ts";

const staticOrder = ["USER", "CONVENTIONS", "REPO_AGENTS", "GLOSSARY"];
const reviewStaticOrder = ["USER", "PREFERENCES", "CONVENTIONS", "REPO_AGENTS", "GLOSSARY"];
const reviewMemoryKinds = new Set(["pitfall", "decision", "preference"]);
export const repeatedPinReason = "原会话已挂载此版本";
export const reviewKindExcludedReason = "审稿模式不召回此类记忆";
const reasonMessages: Record<string, string> = {
  archived: "已归档",
  superseded: "已替代",
  notYetEffective: "尚未生效",
  expired: "已到期",
};
const baseRecord = { confidence: 1, validFrom: null, validUntil: null, supersededBy: null,
  status: "active", trust: "user_explicit", entities: [], tags: [] } as const;
type RenderedSection = { body: string; bytes: number; tokens: number; tokensWithSeparator: number };
const renderedSections = new WeakMap<MemoryItem, Map<string, RenderedSection>>();

function renderSection(item: MemoryItem, toolId: string, review: boolean) {
  const dialect = toolId === "codex" ? "codex" : review ? "markdown-review" : "markdown";
  let entries = renderedSections.get(item);
  if (!entries) renderedSections.set(item, entries = new Map());
  let rendered = entries.get(dialect);
  if (!rendered) {
    const body = renderContextSection(item, toolId, review);
    rendered = { body, bytes: Buffer.byteLength(body), tokens: estimateTokens(body), tokensWithSeparator: estimateTokens(body + "\n\n") };
    entries.set(dialect, rendered);
  }
  return rendered;
}

function asContextItem(item: MemoryItem, tokens: number, reason?: string, pinned = false): ContextItem {
  const layer = item.kind === "task_state" ? "L1" : item.kind === "skill" || item.kind === "intention" ? "L3" : "L2";
  const exposable = item.kind !== "task_state" && item.kind !== "repo_agents";
  return { id: item.id, title: item.title, layer, scope: item.scope, trust: item.trust,
    evidenceRefs: item.evidenceRefs, tokens, ...(exposable ? { etag: item.etag, path: item.path } : {}),
    ...(item.admittedBy ? { admittedBy: item.admittedBy } : {}),
    ...(item.fingerprint ? { fingerprint: item.fingerprint } : {}),
    ...(item.staticName && reviewStaticOrder.includes(item.staticName) ? { static: true } : {}),
    status: item.status, ...(reason ? { reason } : {}), ...(pinned ? { pinned } : {}) };
}

function readRepoAgents(project: MemoryProject, scope: MemoryScope): { item?: MemoryItem; warning?: string } {
  try {
    const file = readMemoryFile(project.cwd, "AGENTS.md");
    if (!file?.content.trim()) return {};
    return { item: { ...baseRecord, entities: [], tags: [], id: "repo:AGENTS", title: "代码仓 AGENTS.md", scope,
      kind: "repo_agents", staticName: "REPO_AGENTS", path: file.path, etag: file.etag, body: file.content,
      content: file.content, evidenceRefs: [], paths: [] } };
  } catch {
    return { warning: "无法读取项目根目录的 AGENTS.md" };
  }
}

type ContextSnapshot = {
  memory: ReturnType<MemoryIndexer["read"]>;
  repoAgents(scope: MemoryScope): ReturnType<typeof readRepoAgents>;
};

// The evaluator owns this index for the duration of a run. Dispatches keep using live reads.
export function createContextSnapshotCompiler(config: EffectiveMemoryConfig, index: MemoryIndexer) {
  const read = index.snapshotReader();
  const repoFiles = new Map<string, ReturnType<typeof readRepoAgents>>();
  return (identity: ProjectIdentity | undefined, input: CompileContextInput, identityWarning?: string, now?: string) => {
    return compileContext(config, index, identity, input, null, identityWarning, now, {
      memory: read(identity),
      repoAgents(scope) {
        const key = JSON.stringify([input.project.cwd, scope]);
        let file = repoFiles.get(key);
        if (!file) {
          file = readRepoAgents(input.project, scope);
          repoFiles.set(key, file);
        }
        return file;
      },
    });
  };
}

function workingMemory(state: TaskWorkingState | null, scope: MemoryItem["scope"]): MemoryItem | undefined {
  if (!state) return;
  const body = renderTaskWorkingState(state);
  if (!body) return;
  const evidenceRefs = [...state.reportedDelivery, ...state.failedAttempts, ...state.interruptedAttempts,
    ...state.pendingVerification].map(row => row.evidenceRef);
  return { ...baseRecord, entities: [], tags: [], id: "task:" + state.taskId, title: "近期任务状态", scope,
    kind: "task_state", trust: "tool_output", path: "", etag: contentHash(body), body, content: body,
    evidenceRefs: [...new Set(evidenceRefs)], paths: state.reportedDelivery.flatMap(report => report.files) };
}

export function compileContext(config: EffectiveMemoryConfig, index: MemoryIndexer, identity: ProjectIdentity | undefined,
  input: CompileContextInput, state: TaskWorkingState | null, identityWarning?: string, now = new Date().toISOString(),
  snapshot?: ContextSnapshot): CompiledContext {
  const context = input.context ?? {};
  const enabled = context.enabled !== false;
  const delta = input.mode === "resume" || input.mode === "fork";
  const review = input.mode === "review";
  const staticNames = review ? reviewStaticOrder : staticOrder;
  const filtered = { lowRelevance: [], untrusted: [], budgetExceeded: [], ineffective: [], excluded: [] } as ContextManifest["filtered"];
  const manifest: ContextManifest = { mode: input.mode, enabled, included: [], filtered, warnings: [],
    memoryTokenBudget: config.tokenBudget, memoryTokens: 0, protectedBytes: Buffer.byteLength(input.prompt), staticTokens: 0 };
  const finish = (compiledPrompt: string, verifiedIdentity?: ProjectIdentity) => {
    const projectProof = verifiedIdentity ? { key: verifiedIdentity.key, metadata: verifiedIdentity.metadata } : undefined;
    const previewDigest = contentHash(`windrose-context-v2\u0000${JSON.stringify(projectProof ?? null)}\u0000${compiledPrompt}`);
    if (context.previewDigest !== undefined && context.previewDigest !== previewDigest) {
      throw new RequestError(409, "记忆或派发内容已变更，请刷新上下文预览", "CONTEXT_PREVIEW_STALE");
    }
    return { compiledPrompt, previewDigest, manifest, ...(projectProof ? { projectProof } : {}) };
  };
  if (!enabled) {
    if (context.pinIds?.length) throw new RequestError(422, "关闭上下文时无法固定记忆", "CONTEXT_PIN_INVALID");
    return finish(input.prompt);
  }
  // Tools only run /compact when it opens the prompt, so it is sent without context sections.
  if (input.mode === "resume" && /^\s*\/compact(?:\s|$)/iu.test(input.prompt)) return finish(input.prompt);

  const source = snapshot?.memory ?? index.read(identity, undefined, input.deferIndexWrites);
  const { relations, projectIdentityValid } = source;
  const items = snapshot ? [...source.items] : source.items;
  const warnings = snapshot ? [...source.warnings] : source.warnings;
  if (identityWarning) warnings.unshift(identityWarning);
  manifest.warnings = warnings;
  const scope = identity && projectIdentityValid ? `project:${identity.key}` as const : undefined;
  if (scope && config.injectRepoAgentsMdTools.includes(input.toolId)) {
    const agents = snapshot?.repoAgents(scope) ?? readRepoAgents(input.project, scope);
    if (agents.item) items.push(agents.item);
    if (agents.warning) warnings.push(agents.warning);
  }
  const l1 = scope ? workingMemory(state, scope) : undefined;
  if (l1) items.push(l1);
  // General preferences form part of the review rubric and stay dynamic elsewhere.
  for (const [i, item] of items.entries()) {
    if (!review && item.staticName === "PREFERENCES") items[i] = { ...item, staticName: undefined };
  }
  const pins = new Set(context.pinIds);
  const excludes = new Set(context.excludeIds);
  const byId = new Map(items.map(item => [item.id, item]));
  for (const id of pins) {
    const item = byId.get(id);
    if (!item || item.kind === "task_state" || item.kind === "repo_agents" || ineffectiveness(item, now) || excludes.has(id)) {
      throw new RequestError(422, "固定条目不在当前作用域中、已失效或本次已剔除", "CONTEXT_PIN_INVALID");
    }
  }
  const mountedHistory = input.history?.flatMap(snapshot => snapshot.included) ?? [];
  const previouslyMounted = new Set(input.history?.filter(snapshot => !snapshot.uncertain)
    .flatMap(snapshot => snapshot.included.flatMap(item => item.fingerprint ? [`${item.id}\u0000item:${item.fingerprint}`]
      : item.etag ? [`${item.id}\u0000file:${item.etag}`] : [])));
  if (delta && mountedHistory.some(prior => {
    if (!prior.etag) return false;
    const current = byId.get(prior.id);
    return !current || Boolean(ineffectiveness(current, now));
  })) warnings.push("原生会话历史中仍可能残留旧结论，请在本次指令中显式纠偏，或用结果交接新开会话。");

  const selected: ContextSection[] = [];
  let skillCount = 0;
  let selectedBytes = 0;
  let envelopeBytes: number | undefined;
  const render = (item: MemoryItem) => renderSection(item, input.toolId, review);
  const isStatic = (item: MemoryItem) => Boolean(item.staticName && staticNames.includes(item.staticName));
  const ordered = (sections: ContextSection[]) => [...sections].sort((a, b) =>
    (isStatic(a.item) ? staticNames.indexOf(a.item.staticName!) : staticNames.length) -
    (isStatic(b.item) ? staticNames.indexOf(b.item.staticName!) : staticNames.length));
  const add = (item: MemoryItem, quota: number, pinned: boolean) => {
    const { body, bytes, tokensWithSeparator: estimated } = render(item);
    const contextItem = asContextItem(item, estimated, undefined, pinned);
    const section = { item, body };
    const combinedBytes = selectedBytes + (selected.length ? 2 : 0) + bytes;
    if (input.hasMaterial) envelopeBytes ??= Buffer.byteLength(assembleSections(input.toolId, delta, [{ item, body: "" }], ""));
    const fitsBytes = envelopeBytes === undefined || manifest.protectedBytes + combinedBytes + envelopeBytes <= handoffPromptByteLimit;
    if (estimated > quota || estimated + manifest.memoryTokens > config.tokenBudget || !fitsBytes ||
        (item.kind === "skill" && (skillCount >= 2 || item.maxTokens !== undefined && estimated > item.maxTokens))) {
      filtered.budgetExceeded.push(contextItem);
      return 0;
    }
    if (item.kind === "skill") skillCount++;
    manifest.memoryTokens += estimated;
    if (isStatic(item)) manifest.staticTokens += estimated;
    manifest.included.push(contextItem);
    selected.push(section);
    selectedBytes = combinedBytes;
    return estimated;
  };

  const eligible = retrieveMemory(index, items.filter(item => item.kind !== "task_state"),
    { query: input.query, scope, toolId: input.toolId, project: input.project, now, relations,
      activityPaths: [...(l1?.paths ?? []), ...(review ? input.reviewChangedPaths ?? [] : [])].map(path => path.toLowerCase()),
      threshold: config.silenceThreshold });
  const automatic: MemoryItem[] = [];
  for (const { item, reason, detail } of eligible) {
    const { tokens } = render(item);
    if (reason === "ineffective") filtered.ineffective.push(asContextItem(item, tokens, reasonMessages[detail!]));
    else if (excludes.has(item.id)) filtered.excluded.push(asContextItem(item, tokens));
    else if (review && !isStatic(item) && !pins.has(item.id) && !reviewMemoryKinds.has(item.kind)) {
      filtered.excluded.push(asContextItem(item, tokens, reviewKindExcludedReason));
    } else if (delta && pins.has(item.id) &&
      (previouslyMounted.has(`${item.id}\u0000file:${item.etag}`) ||
        item.fingerprint && previouslyMounted.has(`${item.id}\u0000item:${item.fingerprint}`))) {
      // A repeat Pin cannot duplicate a memory that is already in the native session.
      filtered.excluded.push(asContextItem(item, tokens, repeatedPinReason));
    } else if (pins.has(item.id)) add(item, config.tokenBudget, true);
    else if (reason === "untrusted") filtered.untrusted.push(asContextItem(item, tokens));
    else if (reason === "lowRelevance" || delta) filtered.lowRelevance.push(asContextItem(item, tokens,
      delta ? "续聊与分叉仅挂载显式固定的新增记忆" : undefined));
    else if (item.body.trim()) automatic.push(item);
  }
  if (!delta) {
    for (const name of staticNames) {
      const item = automatic.find(entry => entry.staticName === name);
      if (item) add(item, config.tokenBudget, false);
    }
    const remaining = config.tokenBudget - manifest.memoryTokens;
    if (l1) {
      if (excludes.has(l1.id)) filtered.excluded.push(asContextItem(l1, render(l1).tokens));
      else add(l1, Math.floor(remaining * 0.25), false);
    }
    let l2 = Math.floor(remaining * (review ? 0.75 : 0.45));
    let l3 = review ? 0 : Math.floor(remaining * 0.30);
    for (const item of automatic) {
      if (isStatic(item)) continue;
      if (item.kind === "skill" || item.kind === "intention") l3 -= add(item, l3, false);
      else l2 -= add(item, l2, false);
    }
  }
  const sections = ordered(selected);
  const order = new Map(sections.map(({ item }, index) => [item.id, index]));
  manifest.included.sort((left, right) => order.get(left.id)! - order.get(right.id)!);
  const prompt = review ? assembleReviewSections(input.toolId, sections, input.prompt)
    : assembleSections(input.toolId, delta, sections, input.prompt);
  return finish(prompt, projectIdentityValid ? identity : undefined);
}
