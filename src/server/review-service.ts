import { createHash } from "node:crypto";
import type { MemoryService } from "../memory/service.ts";
import type { CompiledContext, ContextOptions } from "../memory/types.ts";
import { selectReviewTool } from "../review-tool-selection.ts";
import { projectDirectoryBinding, projectDirectorySettings, type Project, type ProjectCatalog } from "./project-management.ts";
import { RequestError } from "./request-error.ts";
import { buildReviewPrompt } from "./review-prompt.ts";
import type { ServiceConfig, Tool } from "./service-config.ts";
import type { ReviewSelection, Store } from "./store.ts";
import { captureReviewEvidence, type PrivatePathCheck } from "./worktree-snapshot.ts";

type ReviewSource = ReturnType<Store["reviewSource"]>;
type Options = Omit<ReviewSelection, "toolId"> & { toolId?: string };

export function createReviewService({ config, store, projects, getMemory, requireTool, toolAvailable, isPrivatePath,
  supportsAdditionalDirectories, onMemoryError }: {
  config: ServiceConfig; store: Store; projects: ProjectCatalog; getMemory: (requireIndex?: boolean) => MemoryService | undefined;
  requireTool: (toolId: string) => Tool; toolAvailable: (tool: Tool) => boolean;
  supportsAdditionalDirectories: (tool: Tool, project: Project) => Promise<boolean>;
  isPrivatePath: PrivatePathCheck; onMemoryError: (error: unknown) => void;
}) {
  const review = config.review;
  const defaultToolId = review?.defaultToolId ?? config.tools[0]?.id;
  const fallbackToolId = review?.fallbackToolId ?? config.tools.find(tool => tool.id !== defaultToolId)?.id;
  const selectionDefaults = { defaultToolId, fallbackToolId };

  function defaults() {
    return { ...review, ...selectionDefaults,
      tools: config.tools.map(({ id, name }) => ({ id, name })) };
  }

  function resolveSelection(projectId: string, sourceToolId: string, options: Options): ReviewSelection {
    const toolId = options.toolId ??
      selectReviewTool(config.tools.filter(toolAvailable).map(tool => tool.id), selectionDefaults, sourceToolId);
    if (!toolId) throw new RequestError(400, "未登记可用的审稿工具");
    requireTool(toolId);
    const projectDefaults = store.toolPreferences(projectId, toolId);
    const workstationDefaults = toolId === review?.defaultToolId ? review : undefined;
    const override = review?.toolOverrides?.[toolId];
    const workstationModel = workstationDefaults?.modelId ?? projectDefaults.modelId;
    const defaultModel = override?.modelId ?? workstationModel;
    const modelId = options.modelId ?? defaultModel;
    const reasoningEffort = options.reasoningEffort ??
      (modelId === defaultModel ? override?.reasoningEffort : undefined) ??
      (modelId === workstationModel ? workstationDefaults?.reasoningEffort : undefined) ??
      (modelId === projectDefaults.modelId ? projectDefaults.reasoningEffort : undefined);
    return { toolId, modelId, reasoningEffort, sessionOptions: options.sessionOptions ?? override?.sessionOptions };
  }

  async function prepare(source: ReviewSource, selected: ReviewSelection, triggerKind: "manual" | "auto",
    focus?: string, context?: ContextOptions) {
    // Reject explicit context while the index is unavailable, before collecting review evidence.
    if (triggerKind === "manual" && context) getMemory(true);
    const project = projects.requireActive(source.projectId);
    const tool = requireTool(selected.toolId);
    const directorySettings = projectDirectorySettings(project);
    const primary = projectDirectoryBinding(project.cwd);
    if (!primary) throw new RequestError(400, "项目目录不可用");
    const additional = project.additionalDirectories?.length && await supportsAdditionalDirectories(tool, project)
      ? await projects.additionalDirectoriesForSession(project.id, directorySettings).catch(error => {
        throw new RequestError(422, error instanceof Error ? error.message : "无法核对审稿额外目录");
      }) : undefined;
    const workspace = { primary, additional: additional?.bindings ?? [] };
    const evidence = await captureReviewEvidence(project.cwd, source.text, source.diffCandidates, source.deliveryEvidence,
      review?.diffByteLimit, isPrivatePath, additional?.directories);
    const goal = source.sourceInstruction === source.objective ? source.objective :
      `任务目标\n${source.objective}\n\n本轮派发指令\n${source.sourceInstruction}`;
    const prompt = buildReviewPrompt(selected.toolId, goal, evidence, focus);
    const input = { project, toolId: selected.toolId, mode: "review" as const, prompt, query: [goal, focus].filter(Boolean).join("\n"),
      taskId: source.taskId, reviewChangedPaths: evidence.changedFiles, context };
    let compiled: CompiledContext | undefined;
    const memory = getMemory(triggerKind === "manual" && context !== undefined);
    if (memory) {
      try { compiled = memory.compile(input); }
      catch (error) {
        if (triggerKind === "manual" && error instanceof RequestError &&
            ["CONTEXT_PIN_INVALID", "CONTEXT_PREVIEW_STALE"].includes(error.errorCode ?? "")) throw error;
        onMemoryError(error);
      }
    }
    if (triggerKind === "manual" && context?.pinIds?.some(id => !compiled?.manifest.included.some(item => item.id === id))) {
      throw new RequestError(422, "无法挂载手动审稿指定的固定记忆", "CONTEXT_PIN_INVALID");
    }
    compiled ??= {
      compiledPrompt: prompt,
      previewDigest: createHash("sha256").update(prompt).digest("hex"),
      manifest: {
        mode: "review", enabled: false, included: [],
        filtered: { lowRelevance: [], untrusted: [], budgetExceeded: [], ineffective: [], excluded: [] },
        warnings: [], memoryTokenBudget: 0, memoryTokens: 0, protectedBytes: Buffer.byteLength(prompt), staticTokens: 0,
      },
    };
    if (context?.previewDigest && context.previewDigest !== compiled.previewDigest) {
      throw new RequestError(409, "审稿上下文已变化，请重新确认", "CONTEXT_PREVIEW_STALE");
    }
    const frozen = compiled;
    return () => {
      if (projectDirectorySettings(projects.requireActive(source.projectId)) !== directorySettings ||
          JSON.stringify(projectDirectoryBinding(project.cwd)) !== JSON.stringify(primary)) {
        throw new RequestError(409, "项目目录已变化，请重新采集审稿证据");
      }
      requireTool(selected.toolId);
      return store.enqueueReview(source, {
        toolId: selected.toolId, settings: selected, timeoutMs: store.toolPreferences(project.id, selected.toolId).timeoutMs ?? config.timeoutMs,
        instruction: focus ?? "独立审稿", compiled: frozen, triggerKind, evidenceKind: evidence.evidenceKind,
        diffTruncated: evidence.diffTruncated, changedFiles: evidence.changedFiles, workspace,
      });
    };
  }

  return {
    defaults, resolveSelection,
    async prepareManual(source: ReviewSource, options: Options, instruction?: string, context?: ContextOptions) {
      const commit = await prepare(source, resolveSelection(source.projectId, source.toolId, options), "manual", instruction, context);
      return { commit: () => commit()! };
    },
    async prepareAuto(taskId: string, sourceAssignmentId: string, selected: ReviewSelection) {
      return prepare(store.reviewSource(taskId, sourceAssignmentId), selected, "auto");
    },
  };
}
