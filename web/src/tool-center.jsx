import React, { useEffect, useRef, useState } from "react";
import { InlineNotice } from "./components/ui/inline-notice.jsx";
import { LocalApprovalUnlock } from "./dispatch-feedback.jsx";
import { expectedWorkstationHeader } from "./memory-client.js";
import { taskDisplayTitle } from "./workspace-navigation.jsx";
import { sameTargetKind } from "./dispatch-targets.js";

const counts = new Intl.NumberFormat("zh-CN");
const toolManagement = {
  claude: [
    ["Claude 账户与登录说明", "https://docs.anthropic.com/en/docs/claude-code/iam"],
    ["Claude Code 命令行参考", "https://docs.anthropic.com/en/docs/claude-code/cli-reference"],
    ["打开 Anthropic Console", "https://console.anthropic.com/"],
  ],
  codex: [
    ["工具配置与默认模型说明", "https://learn.chatgpt.com/docs/config-file/config-reference"],
    ["审批与权限说明", "https://learn.chatgpt.com/docs/permissions"],
    ["打开 ChatGPT 账号用量", "https://chatgpt.com/settings/usage"],
  ],
  antigravity: [
    ["Antigravity ACP 文档", "https://antigravity.google/docs/ide/extensions/acp/"],
  ],
  hermes: [
    ["配置档、权限、工具与集成说明", "https://hermes-agent.nousresearch.com/docs/user-guide/configuration"],
    ["原生 Dashboard 入口说明", "https://hermes-agent.nousresearch.com/docs/user-guide/features/web-dashboard"],
    ["提供商与账号配置说明", "https://hermes-agent.nousresearch.com/docs/user-guide/configuring-models"],
  ],
  deepseek: [
    ["原生配置目录", "https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/config-catalog.md"],
    ["模型与提供商配置", "https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/providers.md"],
    ["打开 DeepSeek 平台账户", "https://platform.deepseek.com/"],
  ],
};

const sectionStates = { available: "已读取", unsupported: "暂无采集接口", unavailable: "无可用数据", failed: "读取失败" };
const activityLabels = { total: "派发总数", queued: "排队", running: "执行中", succeeded: "已交付",
  failed: "失败", needsCheck: "待核对", interrupted: "已中断", cancelled: "已取消" };
const stateLabels = { queued: "排队中", starting: "启动中", running: "执行中", succeeded: "已交付", failed: "失败", needs_check: "待核对", interrupted: "已中断" };
const tokenLabels = {
  inputTokens: "输入", outputTokens: "输出", totalTokens: "总计",
  cachedInputTokens: "缓存输入", cachedReadTokens: "缓存读取", cachedWriteTokens: "缓存写入", thoughtTokens: "推理",
};

function date(value) {
  return value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "—";
}

function durationLabel(ms) {
  return ms >= 1000 ? `${counts.format(Math.round(ms / 100) / 10)} 秒` : `${counts.format(ms)} 毫秒`;
}

export function UsageSummary({ telemetry, compact = false }) {
  const { context, tokens, tokenScope, cost, toolCalls, firstOutputMs, sessionSettings } = telemetry ?? {};
  const tokenFields = Object.entries(tokenLabels).filter(([key]) => Number.isFinite(tokens?.[key]));
  const scopeLabel = tokenScope === "session" ? "会话累计 token"
    : tokenScope === "turn" ? "本轮 token" : "工具报告 token";
  const contextKnown = Number.isFinite(context?.used) && Number.isFinite(context?.size);
  const costKnown = Number.isFinite(cost?.amount) && cost?.currency;
  if (!contextKnown && !tokenFields.length && !Number.isFinite(toolCalls) && !Number.isFinite(firstOutputMs)
    && !costKnown && !sessionSettings) return <p className="muted">暂无运行统计</p>;
  return <div className="usage-summary">
    {contextKnown && <p className="muted">上下文占用 {counts.format(context.used)} / {counts.format(context.size)} token</p>}
    {tokenFields.length > 0 && <p className="muted">{scopeLabel} · {tokenFields.map(([key, label]) =>
      `${label} ${counts.format(tokens[key])}`).join(" · ")}</p>}
    {costKnown && <p className="muted">工具报告会话累计费用 {cost.amount} {cost.currency}</p>}
    {(!compact || !contextKnown && !tokenFields.length) && Number.isFinite(toolCalls) &&
      <p className="muted">工具调用 {counts.format(toolCalls)} 次</p>}
    {(!compact || !contextKnown && !tokenFields.length) && Number.isFinite(firstOutputMs) &&
      <p className="muted">首段输出 {durationLabel(firstOutputMs)}</p>}
    {sessionSettings && <p className="muted">会话设置（{sessionSettings.source}）
      {sessionSettings.modelId && ` · 模型 ${sessionSettings.modelId}`}
      {sessionSettings.reasoningEffort && ` · 推理强度 ${sessionSettings.reasoningEffort}`}
      {sessionSettings.mode && ` · 模式 ${sessionSettings.mode}`}
    </p>}
    {!compact && <p className="muted">实际运行路由未知</p>}
  </div>;
}

function Option({ label, options, value, onChange, disabled }) {
  return <label><span>{label}</span>
    <select value={value} onChange={event => onChange(event.target.value)} disabled={disabled}>
      <option value="">沿用工具默认</option>
      {value && !options?.choices.some(choice => choice.value === value)
        && <option value={value}>{value}（已保存）</option>}
      {options?.choices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
    </select>
  </label>;
}

function ToolPreferences({ tool, projectId, kind, workstationUuid, saved, request, submit, saveError, onDismissSaveError, busy, unlimitedExecution }) {
  const [modelId, setModelId] = useState(saved.modelId ?? "");
  const [reasoningEffort, setReasoningEffort] = useState(saved.reasoningEffort ?? "");
  const [timeoutMs, setTimeoutMs] = useState(saved.timeoutMs ?? "");
  const [editing, setEditing] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [catalog, setCatalog] = useState(null);
  const [models, setModels] = useState(null);
  const result = catalog?.modelId === modelId && catalog.attempt === attempt ? catalog : null;

  useEffect(() => {
    if (!editing || !tool.available) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ projectId, toolId: tool.id });
    if (modelId) query.set("modelId", modelId);
    request(`/api/tool-options?${query}`, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      ...(workstationUuid ? { headers: { [expectedWorkstationHeader]: workstationUuid } } : {}),
    }).then(options => {
      if (controller.signal.aborted) return;
      setCatalog({ modelId, attempt, options });
      setModels(options.model);
    }).catch(error => {
      if (!controller.signal.aborted) setCatalog({ modelId, attempt, error: error.message });
    });
    return () => controller.abort();
  }, [editing, projectId, workstationUuid, tool.id, tool.available, modelId, attempt, request]);

  const unchanged = modelId === (saved.modelId ?? "") && reasoningEffort === (saved.reasoningEffort ?? "")
    && String(timeoutMs) === String(saved.timeoutMs ?? "");
  const timeoutLabel = unlimitedExecution ? "会话准备超时" : "派发超时";
  return <section className="tool-card" id="tool-dispatch-preferences" tabIndex={-1}>
    <h2>项目派发默认</h2>
    <p className="muted">模型和推理强度用于新开会话及交接。续聊沿用会话设置。
      {unlimitedExecution ? "超时适用于工具启动和会话准备，正式执行不限时。" : "超时适用于当前项目中该工具的所有派发。"}</p>
    {saveError && <InlineNotice>{saveError}</InlineNotice>}
    {!editing ? <>
      <dl className="tool-metrics">
        <div><dt>模型</dt><dd>{saved.modelId || "工具默认"}</dd></div>
        <div><dt>推理强度</dt><dd>{saved.reasoningEffort || "工具默认"}</dd></div>
        <div><dt>{timeoutLabel}</dt><dd>{saved.timeoutMs == null ? "工作机默认" : durationLabel(saved.timeoutMs)}</dd></div>
      </dl>
      <button type="button" className="quiet tool-control" onClick={() => setEditing(true)} disabled={busy}>编辑默认设置</button>
    </> : <form className="tool-preference-form" onSubmit={event => {
      event.preventDefault();
      if (unchanged || busy) return;
      const body = { projectId, ...(kind === "assistant" ? { kind } : {}) };
      if (modelId) body.modelId = modelId;
      if (reasoningEffort) body.reasoningEffort = reasoningEffort;
      if (timeoutMs !== "") body.timeoutMs = Number(timeoutMs);
      submit(`/api/tools/${encodeURIComponent(tool.id)}/preferences`, body, "保存工具默认设置");
    }}>
      <div className="tool-pref-fields">
        <Option label="默认模型" options={models} value={modelId} disabled={busy}
          onChange={value => { setModelId(value); setReasoningEffort(""); }} />
        <Option label="默认推理强度" options={result?.options?.reasoning} value={reasoningEffort}
          disabled={busy || (!result?.options?.reasoning && !reasoningEffort)} onChange={setReasoningEffort} />
        <label><span>{timeoutLabel}（毫秒）</span>
          <input type="number" min="1" max="2147483647" step="1" value={timeoutMs} placeholder="工作机默认"
            disabled={busy} onChange={event => setTimeoutMs(event.target.value)} />
        </label>
      </div>
      {!tool.available && <p className="muted">当前工具入口不可用，目录无法读取。</p>}
      {tool.available && !result && <p className="muted" role="status">正在读取模型选项…</p>}
      {result?.error && <div className="tool-inline">
        <p className="muted" role="alert">{result.error}</p>
        <button type="button" className="quiet tool-control" onClick={() => setAttempt(value => value + 1)}>重试读取</button>
      </div>}
      <div className="tool-inline">
        <button type="submit" className="tool-control tool-primary" disabled={busy || unchanged}>保存默认设置</button>
        <button type="button" className="quiet tool-control" disabled={busy} onClick={() => {
          setModelId(saved.modelId ?? "");
          setReasoningEffort(saved.reasoningEffort ?? "");
          setTimeoutMs(saved.timeoutMs ?? "");
          setEditing(false);
          onDismissSaveError({ toolId: tool.id, projectId, kind });
        }}>取消</button>
      </div>
    </form>}
  </section>;
}

function NativeManagement({ toolId }) {
  const links = toolManagement[toolId];
  if (!links) return null;
  return <section className="tool-card">
    <h2>工具原生管理</h2>
    <p className="muted">全局配置、凭据、审批权限和集成由各工具的原生入口管理。</p>
    <ul className="tool-doc-links">{links.map(([label, url]) => <li key={url}>
      <a href={url} target="_blank" rel="noreferrer">{label}<span className="sr-only">（在新窗口打开）</span></a>
    </li>)}</ul>
  </section>;
}

async function readToolStatus({ projectId, toolId, manualRefresh, setSnapshot, setError, setRefreshing }, read, signal) {
  try {
    const query = new URLSearchParams({ projectId });
    if (manualRefresh.current) {
      query.set("refresh", "1");
      manualRefresh.current = false;
    }
    const data = await read(`/api/tools/${encodeURIComponent(toolId)}/status?${query}`);
    if (!signal.aborted) {
      setSnapshot(data);
      setError("");
    }
  } catch (failure) {
    if (!signal.aborted) setError(failure.message);
  } finally {
    if (!signal.aborted) setRefreshing(false);
  }
  return 60_000;
}

const authStateLabels = {
  authenticated: "已认证",
  unauthenticated: "未登录",
  not_required: "无需登录",
  unknown: "状态未知",
};

async function readToolAuthState({ toolId, request, signal }) {
  return request(`/api/tools/${encodeURIComponent(toolId)}/auth`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
}

async function submitToolAuthAction({ toolId, path, payload, workstationUuid, request }) {
  return request(`/api/tools/${encodeURIComponent(toolId)}/auth/${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(workstationUuid ? { [expectedWorkstationHeader]: workstationUuid } : {}),
    },
    body: JSON.stringify(payload),
  }, undefined, { shareCooldown: false });
}

function CommandHintList({ methods, onCopyText }) {
  const hints = methods.filter(method => method.commandHint);
  if (!hints.length) return null;
  return <div className="tool-auth-methods">
    {hints.map(method => <div className="tool-auth-method" key={method.id}>
      <div className="tool-auth-method-meta">
        <span>{method.name}</span>
        <code className="tool-auth-command">{method.commandHint}</code>
      </div>
      {onCopyText && <button type="button" className="quiet tool-control"
        onClick={() => onCopyText(method.commandHint, "已复制本机认证命令")}>复制命令</button>}
    </div>)}
  </div>;
}

function currentAccountLabels(snapshot) {
  const section = snapshot?.sections?.find(item => item.title === "ACP 认证状态");
  if (!section?.metrics?.length) return [];
  return section.metrics
    .filter(item => item.label === "当前账户" || item.label.startsWith("账户 "))
    .map(item => String(item.value));
}

function ToolAuthCard({
  tool, projectId, workstation, workstationUuid, snapshot, toolAuthCapability,
  request, onUnlocked, onAuthChanged, onCopyText, selectedAnchor,
}) {
  const cardRef = useRef(null);
  const [operation, setOperation] = useState(null);
  const [authSummary, setAuthSummary] = useState(null);
  const [actionError, setActionError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [switchPicking, setSwitchPicking] = useState(false);
  const [confirmSwitchMethod, setConfirmSwitchMethod] = useState(null);
  const [pollTick, setPollTick] = useState(0);
  const handledTerminalId = useRef(null);
  const observedRunning = useRef(false);
  const onAuthChangedRef = useRef(onAuthChanged);

  useEffect(() => {
    onAuthChangedRef.current = onAuthChanged;
  }, [onAuthChanged]);

  const isRelay = Boolean(workstation?.targetBinding);
  const effectiveReason = isRelay ? "local_only" : toolAuthCapability?.reason;
  const canOperate = !isRelay && toolAuthCapability?.enabled === true;
  const authInfo = snapshot?.auth;
  const methods = authInfo?.methods ?? [];
  const oneClickMethods = methods.filter(method =>
    method.executionMode === "local_agent" || method.executionMode === "local_terminal_browser");
  const visibleOp = canOperate ? operation : null;
  const effectiveSummary = canOperate && authSummary && (!snapshot?.checkedAt || authSummary.at > snapshot.checkedAt)
    ? authSummary.summary : snapshot?.accountSummary;
  const effectiveAuthState = effectiveSummary?.authState;
  const accounts = currentAccountLabels(snapshot);
  const running = visibleOp?.state === "running";
  const runningMethod = visibleOp?.methodId ? methods.find(method => method.id === visibleOp.methodId) : null;

  useEffect(() => {
    if (selectedAnchor === "tool-auth" && cardRef.current) {
      cardRef.current.scrollIntoView({ block: "start" });
      cardRef.current.focus({ preventScroll: true });
    }
  }, [selectedAnchor, tool.id]);

  useEffect(() => {
    if (!canOperate) return;
    let active = true;
    let timer;
    const controller = new AbortController();

    function readAuth() {
      readToolAuthState({ toolId: tool.id, request, signal: controller.signal }).then(data => {
        if (!active) return;
        const nextOp = data.operation ?? null;
        setOperation(nextOp);
        if (data.accountSummary) {
          setAuthSummary({ summary: data.accountSummary, at: new Date().toISOString() });
        }
        setActionError("");
        if (nextOp?.state === "running") {
          observedRunning.current = true;
          timer = setTimeout(readAuth, 1500);
          return;
        }
        if (nextOp && handledTerminalId.current !== nextOp.operationId) {
          handledTerminalId.current = nextOp.operationId;
          // Only trigger refresh/cache invalidation when this view observed the operation running (or initiated it),
          // not when re-mounting while a prior terminal operation is still within its 60s retention window.
          if ((observedRunning.current || pollTick > 0) && (nextOp.state === "succeeded" || nextOp.loggedOutPrevious)) {
            observedRunning.current = false;
            onAuthChangedRef.current();
          }
        }
      }, failure => {
        if (active && !controller.signal.aborted) setActionError(failure.message);
      });
    }

    readAuth();
    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [canOperate, tool.id, pollTick, request]);

  function postAuth(path, payload) {
    setSubmitting(true);
    setActionError("");
    setConfirmLogout(false);
    setSwitchPicking(false);
    setConfirmSwitchMethod(null);
    submitToolAuthAction({ toolId: tool.id, path, payload, workstationUuid, request }).then(data => {
      setSubmitting(false);
      const nextOp = data?.operation ?? null;
      setOperation(nextOp);
      if (nextOp?.state === "running") {
        observedRunning.current = true;
        handledTerminalId.current = null;
        setPollTick(value => value + 1);
      } else if (nextOp && handledTerminalId.current !== nextOp.operationId &&
        (nextOp.state === "succeeded" || nextOp.loggedOutPrevious)) {
        handledTerminalId.current = nextOp.operationId;
        observedRunning.current = false;
        onAuthChangedRef.current();
      }
    }, failure => {
      setActionError(failure.message);
      setSubmitting(false);
    });
  }

  const envRetainedAfterLogout = visibleOp?.action === "logout" && visibleOp.state === "succeeded" &&
    effectiveAuthState === "authenticated";

  return <section className="tool-card" id="tool-auth" ref={cardRef} tabIndex={-1}>
    <div className="tool-card-heading">
      <h2>账户认证</h2>
      {effectiveAuthState && <span className={`tool-section-status ${effectiveAuthState === "authenticated" ? "available"
        : effectiveAuthState === "unauthenticated" ? "failed" : "unavailable"}`}>
        {authStateLabels[effectiveAuthState] ?? effectiveAuthState}
      </span>}
    </div>
    {accounts.length > 0 && <p className="muted">当前账户：{accounts.join(" · ")}</p>}
    {actionError && <InlineNotice>{actionError}</InlineNotice>}
    {visibleOp?.state === "failed" && <InlineNotice>{visibleOp.error || "认证操作失败"}</InlineNotice>}
    {visibleOp?.state === "cancelled" && <InlineNotice tone="status">{visibleOp.error || "认证操作已取消"}</InlineNotice>}
    {visibleOp?.state === "succeeded" && !envRetainedAfterLogout && <InlineNotice tone="status">
      {visibleOp.action === "logout" ? "已退出当前工具账号。" : "认证已完成，已刷新工具状态。"}
    </InlineNotice>}
    {envRetainedAfterLogout && <InlineNotice>
      退出已完成，但当前仍由工作机环境变量或密钥助手提供认证。
    </InlineNotice>}

    {effectiveReason === "local_only" ? <>
      <p className="muted">工具认证仅支持在工作机本机操作。远程页面仅展示只读状态与本机命令提示。</p>
      <CommandHintList methods={methods} onCopyText={onCopyText} />
    </> : effectiveReason === "local_disabled" ? <>
      <p className="muted">工作机未开启本机工具认证。请在工作机配置中设置 <code>localToolAuth: true</code>（或 <code>localToolApprovals: true</code>），或在工作机终端运行认证命令。</p>
      <CommandHintList methods={methods} onCopyText={onCopyText} />
    </> : effectiveReason === "local_unlock_required" ? <>
      <p className="muted">请先通过本机确认码授权此页面后再操作工具登录、退出登录或切换账号。</p>
      <div className="tool-inline">
        <LocalApprovalUnlock api={request} workstation={workstation} onUnlocked={onUnlocked}
          buttonLabel="允许此页面管理本机工具认证" unlockedLabel="已授权，正在更新认证状态…" />
      </div>
    </> : !snapshot ? <p className="muted">等待读取工具认证能力…</p>
      : !authInfo?.supported ? <p className="muted">当前工具通过原生配置或独立面板管理账号，请参考下方「工具原生管理」。</p>
      : running ? <>
        <p className="muted" role="status">
          {visibleOp.action === "logout"
            ? "正在退出登录…"
            : runningMethod?.envConfigured !== undefined
              ? `正在使用工作机环境变量执行「${visibleOp.methodName ?? runningMethod.name}」认证…`
              : `正在执行${visibleOp.methodName ? `「${visibleOp.methodName}」` : "本机认证"}，请在工作机打开的浏览器中完成登录…`}
          {visibleOp.expiresAt && `（截止 ${date(visibleOp.expiresAt)}）`}
        </p>
        <div className="tool-inline">
          <button type="button" className="quiet tool-control" disabled={submitting}
            onClick={() => postAuth("cancel", { operationId: visibleOp.operationId })}>取消</button>
        </div>
      </> : <>
        {effectiveAuthState === "authenticated" && (authInfo.canLogout ? <div className="tool-inline">
          <button type="button" className="quiet tool-control" disabled={submitting || !tool.available}
            onClick={() => { setConfirmLogout(value => !value); setSwitchPicking(false); setConfirmSwitchMethod(null); }}>退出登录</button>
          {oneClickMethods.length > 0 && <button type="button" className="quiet tool-control" disabled={submitting || !tool.available}
            onClick={() => { setSwitchPicking(value => !value); setConfirmLogout(false); setConfirmSwitchMethod(null); }}>切换账号</button>}
        </div> : <p className="muted">当前工具已完成认证，未声明退出登录入口。</p>)}

        {confirmLogout && <div className="tool-auth-confirm" role="region" aria-label="确认退出登录">
          <p className="muted">确认退出当前工具账号？退出后在重新登录前无法继续派发。</p>
          <div className="tool-inline">
            <button type="button" className="tool-control tool-primary" disabled={submitting}
              onClick={() => postAuth("logout", { projectId })}>确认退出</button>
            <button type="button" className="quiet tool-control" disabled={submitting}
              onClick={() => setConfirmLogout(false)}>取消</button>
          </div>
        </div>}

        {switchPicking && <div className="tool-auth-confirm" role="region" aria-label="选择切换账号方式">
          <p className="muted">请选择切换后的登录方式：</p>
          <div className="tool-auth-methods">
            {oneClickMethods.map(method => {
              const missingEnv = method.envConfigured === false;
              return <div className="tool-auth-method" key={method.id}>
                <div className="tool-auth-method-meta">
                  <span>{method.name}{method.envConfigured !== undefined ? "（使用工作机环境变量）" : ""}</span>
                  {missingEnv && <span className="muted">工作机未配置对应环境变量</span>}
                </div>
                <button type="button" className="quiet tool-control" disabled={submitting || !tool.available || missingEnv}
                  onClick={() => setConfirmSwitchMethod(method)}>选择此方式</button>
              </div>;
            })}
          </div>
          {confirmSwitchMethod && <>
            <p className="muted">将先退出当前账号，再通过「{confirmSwitchMethod.name}」发起新登录。中途取消无法恢复原登录；未保存的默认设置修改将被丢弃。</p>
            <div className="tool-inline">
              <button type="button" className="tool-control tool-primary" disabled={submitting}
                onClick={() => postAuth("login", { projectId, methodId: confirmSwitchMethod.id, switchAccount: true })}>确认切换账号</button>
              <button type="button" className="quiet tool-control" disabled={submitting}
                onClick={() => { setConfirmSwitchMethod(null); setSwitchPicking(false); }}>取消</button>
            </div>
          </>}
        </div>}

        {effectiveAuthState !== "authenticated" && methods.length > 0 && <div className="tool-auth-methods">
          {methods.map(method => {
            const missingEnv = method.envConfigured === false;
            const clickable = method.executionMode === "local_agent" || method.executionMode === "local_terminal_browser";
            return <div className="tool-auth-method" key={method.id}>
              <div className="tool-auth-method-meta">
                <span>{method.name}{method.envConfigured !== undefined ? "（使用工作机环境变量）" : ""}</span>
                {method.description && <span className="muted">{method.description}</span>}
                {missingEnv && <span className="muted">工作机未配置对应环境变量</span>}
                {method.executionMode === "manual_terminal" && method.commandHint &&
                  <code className="tool-auth-command">{method.commandHint}</code>}
              </div>
              {clickable ? <button type="button" className="tool-control tool-primary"
                disabled={submitting || !tool.available || missingEnv}
                onClick={() => postAuth("login", { projectId, methodId: method.id })}>发起登录</button>
                : method.commandHint && onCopyText && <button type="button" className="quiet tool-control"
                  onClick={() => onCopyText(method.commandHint, "已复制本机认证命令")}>复制终端命令</button>}
            </div>;
          })}
        </div>}
      </>}
  </section>;
}

function ToolSnapshot({
  tool, projectId, kind, workstation, workstationUuid, toolAuthCapability, onUnlocked, onAuthSettled, onCopyText, selectedAnchor,
  request, poll, submit, saveError, onDismissSaveError, busy, reload, taskHref, followTaskLink, unlimitedExecution,
}) {
  const [snapshot, setSnapshot] = useState(null);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [authRevision, setAuthRevision] = useState(0);
  const manualRefresh = useRef(false);

  useEffect(() => {
    setRefreshing(true);
    return poll((read, signal) => readToolStatus({ projectId, toolId: tool.id, manualRefresh, setSnapshot, setError, setRefreshing }, read, signal));
  }, [projectId, tool.id, attempt, reload, poll]);

  function handleAuthChanged() {
    setAuthRevision(value => value + 1);
    onAuthSettled?.();
    manualRefresh.current = true;
    setAttempt(value => value + 1);
  }

  return <>
    <div className="tool-snapshot-heading">
      <div>
        <h2>{tool.name}</h2>
        <p className="muted">
          {snapshot?.checkedAt ? `上次检查 ${date(snapshot.checkedAt)}` : "尚无状态快照"}
        </p>
      </div>
      <div className="tool-inline">
        {snapshot && <a className="quiet tool-control" href="#tool-dispatch-preferences">派发设置</a>}
        <button type="button" className="quiet tool-control" disabled={refreshing}
        onClick={() => {
          manualRefresh.current = true;
          setAttempt(value => value + 1);
        }}>{refreshing ? "读取中…" : "刷新状态"}</button>
      </div>
    </div>
    {error && <div className="notice" role="alert">{error}</div>}
    {snapshot?.accountSummary?.authState === "unauthenticated" && <InlineNotice>
      当前工具未登录，请在下方「账户认证」完成本机认证后再派发或刷新状态。
    </InlineNotice>}
    {snapshot?.accountSummary?.quotaExhausted && <InlineNotice>
      当前工具账户额度已用尽{snapshot.accountSummary.quotaResetsAt ? `，预计重置时间 ${date(snapshot.accountSummary.quotaResetsAt)}` : ""}。
    </InlineNotice>}
    {!snapshot?.accountSummary?.quotaExhausted && snapshot?.accountSummary?.partialQuotaExhausted && <InlineNotice>
      当前工具有部分额度池已用尽{snapshot.accountSummary.quotaResetsAt ? `（预计重置时间 ${date(snapshot.accountSummary.quotaResetsAt)}）` : ""}，其他可用额度池仍可继续使用。
    </InlineNotice>}
    {!snapshot && saveError && <InlineNotice>{saveError}</InlineNotice>}
    {refreshing && !snapshot && <p className="muted" role="status">正在读取工具状态…</p>}
    <ToolAuthCard tool={tool} projectId={projectId} workstation={workstation}
      workstationUuid={workstationUuid} snapshot={snapshot} toolAuthCapability={toolAuthCapability}
      request={request} onUnlocked={onUnlocked} onAuthChanged={handleAuthChanged}
      onCopyText={onCopyText} selectedAnchor={selectedAnchor} />
    <div className="tool-grid">
      <section className="tool-card">
        <h2>工作机入口</h2>
        <p className="muted">{(snapshot?.tool.available ?? tool.available) ? "可执行" : "不可执行"} · Windrose 登记配置</p>
      </section>
      {snapshot?.activity && <section className="tool-card">
        <h2>当前项目派发</h2>
        <dl className="tool-metrics">
          {Object.entries(activityLabels).filter(([key]) => snapshot.activity[key] != null).map(([key, label]) =>
            <div key={key}><dt>{label}</dt><dd>{counts.format(snapshot.activity[key])}</dd></div>)}
        </dl>
      </section>}
      {!error && snapshot?.sections.map((item, index) => <section className="tool-card" key={`${item.title}-${index}`}>
        <div className="tool-card-heading">
          <h2>{item.title}</h2>
          <span className={`tool-section-status ${item.state}`}>{sectionStates[item.state] ?? item.state}</span>
        </div>
        <p className="muted tool-source">{item.source}</p>
        {item.checkedAt && <p className="muted">{item.state === "available" ? "采集于" : "检查于"} {date(item.checkedAt)}</p>}
        {item.metrics?.length > 0 && <dl className="tool-metrics">
          {item.metrics.map(({ label, value }, metricIndex) =>
            <div key={`${label}-${metricIndex}`}><dt>{label}</dt><dd>{typeof value === "boolean" ? (value ? "是" : "否") : value ?? "—"}</dd></div>)}
        </dl>}
      </section>)}
    </div>
    {snapshot && <>
      <ToolPreferences key={JSON.stringify([snapshot.preferences ?? {}, authRevision])} tool={snapshot.tool} projectId={projectId} kind={kind} workstationUuid={workstationUuid}
        saved={snapshot.preferences ?? {}} request={request} submit={submit} saveError={saveError} onDismissSaveError={onDismissSaveError}
        busy={busy} unlimitedExecution={unlimitedExecution} />
      <section className="tool-card">
        <h2>最近派发</h2>
        {!snapshot.recent?.length ? <p className="muted">当前项目暂无该工具的派发记录</p> :
          <ul className="tool-recent">{snapshot.recent.map(row => <li key={row.assignmentId}>
            <div className="tool-recent-heading">
              <a href={taskHref(row.taskId) + `#assignment-${encodeURIComponent(row.assignmentId)}`}
                onClick={event => followTaskLink(event, row.taskId, false, `assignment-${row.assignmentId}`)}>
                {taskDisplayTitle(row) || `查看派发 · ${row.assignmentId.slice(0, 8)}`}
              </a>
              <span className={`badge ${row.cancelledAt ? "cancelled" : row.state}`}>
                {row.cancelledAt ? "已取消" : stateLabels[row.state] ?? row.state}</span>
            </div>
            {(row.finishedAt || row.startedAt) && <p className="muted">
              {row.finishedAt ? "结束于 " : "开始于 "}{date(row.finishedAt ?? row.startedAt)}
              {row.startedAt && row.finishedAt && ` · ${durationLabel(Date.parse(row.finishedAt) - Date.parse(row.startedAt))}`}
            </p>}
            {row.error && <p className="muted">{row.error}</p>}
            {(row.modelId || row.reasoningEffort) && <p className="muted">派发设置
              {row.modelId && ` · 模型 ${row.modelId}`}{row.reasoningEffort && ` · 推理强度 ${row.reasoningEffort}`}
            </p>}
            <UsageSummary telemetry={row.telemetry} compact />
          </li>)}</ul>}
      </section>
    </>}
    <NativeManagement toolId={tool.id} />
  </>;
}

export function ToolCenter({ projects, tools, saveFailure, onDismissSaveFailure, initialToolId = "", initialProjectId = "", ...props }) {
  const [selectedToolId, setToolId] = useState(initialToolId);
  const [selectedProjectId, setProjectId] = useState(initialProjectId);

  useEffect(() => {
    if (initialToolId) setToolId(initialToolId);
  }, [initialToolId]);

  useEffect(() => {
    if (initialProjectId) setProjectId(initialProjectId);
  }, [initialProjectId]);

  const tool = tools.find(item => item.id === selectedToolId) ?? tools[0];
  const project = projects.find(item => item.id === selectedProjectId) ?? projects[0];
  const saveError = saveFailure && tool?.id === saveFailure.toolId && project?.id === saveFailure.projectId && sameTargetKind(project, saveFailure.kind)
    ? saveFailure.text : null;
  const failedTool = saveFailure && !saveError && tools.find(item => item.id === saveFailure.toolId)?.name;
  const failedProject = saveFailure && !saveError && projects.find(item => item.id === saveFailure.projectId && sameTargetKind(item, saveFailure.kind))?.name;
  return <section className="tool-center" aria-label="工具中心">
    <div className="tool-filters">
      <label><span>工具</span><select value={tool?.id ?? ""} onChange={event => setToolId(event.target.value)}>
        {!tool && <option value="">暂无登记工具</option>}
        {tools.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <label><span>项目</span><select value={project?.id ?? ""} onChange={event => setProjectId(event.target.value)}>
        {!project && <option value="">暂无登记项目</option>}
        {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
    </div>
    {saveFailure && !saveError && <InlineNotice>
      {failedProject ?? saveFailure.projectId} · {failedTool ?? saveFailure.toolId} 的默认设置保存失败。{saveFailure.text}
    </InlineNotice>}
    {tool && project ? <ToolSnapshot key={JSON.stringify([tool.id, project.id, project.kind === "assistant"])} tool={tool}
      projectId={project.id} kind={project.kind} saveError={saveError} onDismissSaveError={onDismissSaveFailure} {...props} />
      : <p className="muted">工具状态需要已登记的工具和项目。</p>}
  </section>;
}
