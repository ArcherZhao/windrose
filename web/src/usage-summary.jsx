import React from "react";

export const counts = new Intl.NumberFormat("zh-CN");
const tokenLabels = {
  inputTokens: "输入", outputTokens: "输出", totalTokens: "总计",
  cachedInputTokens: "缓存输入", cachedReadTokens: "缓存读取", cachedWriteTokens: "缓存写入", thoughtTokens: "推理",
};

export function durationLabel(ms) {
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
