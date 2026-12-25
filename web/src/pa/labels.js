export const phaseLabels = {
  running: "进行中", attention: "需要你看看", done: "已完成", stopped: "已停止",
};

export const resultScopes = [
  ["first", "仅首次答复"],
  ["status", "仅状态"],
  ["full", "完整答复"],
];

export function scopeLabel(scope) {
  return resultScopes.find(([key]) => key === scope)?.[1] ?? "仅状态";
}

export const attentionLabels = {
  needs_check: "执行结果待核对", failed: "执行失败", interrupted: "执行中断",
  stopped: "已停止，验收待核对", timeout: "执行超时", missing: "执行结束，未取得答复",
  stalled: "长时间没有进展", summary_failed: "总结失败", model_unavailable: "模型未就绪，暂无法总结",
  needs_review: "需要人工核对", gap: "验收缺项",
};

export function mandatePhaseLabel(mandate) {
  if (mandate.status === "paused") return "已暂停";
  return phaseLabels[mandate.phase] ?? "进行中";
}

export function taskTitle(tasks, taskId, fallback = "任务") {
  return tasks?.find(task => task.taskId === taskId)?.title || fallback;
}

export function timeLabel(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleString([], { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
