import React, { useState } from "react";

const statusText = {
  pending: "待确认", accepted: "已派发", rejected: "已拒绝", obsolete: "已失效", conflict: "目录被占用", failed: "派发失败",
};

const operationLabels = {
  continue: "续聊",
  append: "追加到当前轮",
  cancel: "取消排队",
  stop: "停止执行",
};

const appendStatusLabels = { pending: "等待追加结果", accepted: "工具已受理，请在当前轮核对", rejected: "追加被拒", unknown: "追加结果待核对" };

const operationHints = {
  continue: "如果会话仍在忙，续聊会排队。",
  append: "如果无法追加，指令将留在队列。",
  cancel: "将移除这条排队指令。",
  stop: "将向这轮正在运行的派发请求停止。",
};

export function dispatchOperationLabel(operation) {
  return operationLabels[operation] ?? "派发";
}

export function taskOperationAssignmentId({ operation, outcome, assignmentId, runningAssignmentId }) {
  return operation === "append" && runningAssignmentId && ["accepted", "unknown", "pending"].includes(outcome)
    ? runningAssignmentId : assignmentId;
}

function baseName(path) {
  return path?.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

function directoryName(binding) {
  return typeof binding === "string" ? binding : binding?.cwd ?? binding?.path;
}

/** One dispatch draft, summarized in a sentence. Details stay folded. */
export function DispatchCard({ action, targets, tools, toolOptions, model, baseUrl,
  targetLabel, taskHref, onFollowTask, write, disabled }) {
  const { payload, snapshot } = action;
  const operation = payload.operation;
  const operationLabel = dispatchOperationLabel(operation);
  const hasInstruction = !operation || operation === "continue" || operation === "append";
  const [editing, setEditing] = useState(false);
  const [instruction, setInstruction] = useState(payload.instruction ?? "");
  const [mode, setMode] = useState(payload.mode ?? "");
  const [strictReadOnly, setStrictReadOnly] = useState(payload.strictReadOnly === true);
  const [expanded, setExpanded] = useState(false);
  const isCurrent = action.status === "pending";
  const canRepreview = hasInstruction && (isCurrent || action.status === "conflict");
  const path = operation => `/api/pa/actions/${encodeURIComponent(action.id)}/${operation}`;
  const tool = payload.tool ?? snapshot?.toolId;
  const toolName = tools.find(entry => entry.id === tool)?.name ?? tool;
  const target = targets.find(entry => entry.projectId === payload.projectId);
  const existingTask = action.taskId ?? payload.taskId;
  const existingAssignment = taskOperationAssignmentId({
    operation, outcome: action.outcome, assignmentId: action.assignmentId ?? payload.assignmentId,
    runningAssignmentId: action.runningAssignmentId,
  });
  const existingAnchor = existingAssignment ? `assignment-${existingAssignment}` : "";
  const originalAnchor = payload.assignmentId ? `assignment-${payload.assignmentId}` : "";
  const modes = toolOptions.find(entry => entry.id === tool)?.modes ?? [];
  const directory = snapshot?.workspace;
  const long = (payload.instruction ?? "").split("\n").length > 8 || (payload.instruction ?? "").length > 600;

  function preview(nextPayload) {
    return write(path("preview"), { payload: nextPayload, digest: action.digest });
  }
  function decide(decision) {
    return write(path("decision"), { decision, digest: action.digest });
  }
  function openTask(event) {
    onFollowTask(event, existingTask, false, existingAnchor);
  }
  const actionLabel = operation ? `${operationLabel}草稿` : "派发草稿";
  const statusLabel = operation && action.status === "accepted"
    ? operation === "append" ? appendStatusLabels[action.outcome] ?? "已提交，尚未确认追加" : "已提交"
    : statusText[action.status] ?? action.status;

  return <article className="pa-dispatch" id={`pa-action-${action.id}`} tabIndex={-1} data-status={action.status} aria-label={actionLabel}>
    <header>
      <p className="pa-dispatch-title">
        {operation ? <>{operationLabel} · <strong>{payload.taskTitle || "已有任务"}</strong></>
          : <>在 <strong>{target?.name ?? payload.projectId}</strong> 用 <strong>{toolName}</strong> 执行</>}
      </p>
      <span className="pa-status" data-status={action.status}>{statusLabel}</span>
    </header>
    {operation && <div className="pa-operation-source">
      <a className="pa-link" href={taskHref(payload.taskId, originalAnchor)}
        onClick={event => onFollowTask(event, payload.taskId, false, originalAnchor)}>查看目标轮次</a>
      {toolName && <small>{toolName}</small>}
      {payload.sourceInstruction && <p className="pa-hint">{payload.sourceInstruction}</p>}
      {isCurrent && <p className="pa-hint">{operationHints[operation]}</p>}
    </div>}
    {hasInstruction && !editing && <div className={long && !expanded ? "pa-instruction is-clamped" : "pa-instruction"}>{payload.instruction}</div>}
    {!editing && long && <button type="button" className="pa-link" onClick={() => setExpanded(value => !value)}>
      {expanded ? "收起" : "展开全文"}</button>}
    {!operation && <div className="pa-tags">
      <span title={directoryName(directory?.primary) ?? undefined}>{baseName(directoryName(directory?.primary)) ?? "目录待核实"}</span>
      <span>{snapshot?.mode ?? payload.mode ?? "默认模式"}</span>
      <span>{snapshot?.readOnly ? "强制只读" : "可能写入文件"}</span>
    </div>}
    {operation === "append" && action.warning && <p className="pa-warn" role="status">{action.warning}</p>}
    {action.status === "conflict" && <p className="pa-warn">
      {action.available === true ? "目录已空闲，请重新预览后确认。" : "目录正被其他任务使用，空闲后再重新预览。"}
      {(action.conflicts ?? []).slice(0, 1).map(conflict => <a key={conflict.assignmentId} href={taskHref(conflict.taskId, `assignment-${conflict.assignmentId}`)}
        onClick={event => onFollowTask(event, conflict.taskId, false, `assignment-${conflict.assignmentId}`)}> 查看占用的任务</a>)}
    </p>}
    {editing && <div className="pa-edit">
      <textarea rows={5} value={instruction} disabled={disabled} aria-label="编辑指令" onChange={event => setInstruction(event.target.value)} />
      {!operation && <div className="pa-edit-row">
        <label>权限模式
          <select value={mode} disabled={disabled} onChange={event => setMode(event.target.value)}>
            <option value="">默认</option>
            {mode && !modes.includes(mode) && <option value={mode} disabled>{mode}（不可用）</option>}
            {modes.map(value => <option key={value} value={value}>{value}</option>)}
          </select>
        </label>
        <label className="pa-check"><input type="checkbox" checked={strictReadOnly} disabled={disabled}
          onChange={event => setStrictReadOnly(event.target.checked)} />严格只读</label>
      </div>}
    </div>}
    <div className="pa-actions">
      {editing ? <>
        <button type="button" className="tool-primary" disabled={disabled || !instruction.trim()} onClick={async () => {
          const update = operation ? { instruction: instruction.trim() } : { ...payload, instruction, mode: mode || null, strictReadOnly };
          if (await preview(update)) setEditing(false);
        }}>保存修改</button>
        <button type="button" className="quiet" onClick={() => setEditing(false)}>取消</button>
      </> : <>
        {isCurrent && <button type="button" className="tool-primary" disabled={disabled} onClick={() => void decide("confirm")}>
          确认{operationLabel}</button>}
        {canRepreview && <button type="button" className="quiet" disabled={disabled} onClick={() => setEditing(true)}>修改</button>}
        {canRepreview && !isCurrent && <button type="button" className="quiet" disabled={disabled} onClick={() => void preview(operation ? { instruction: payload.instruction } : payload)}>重新预览</button>}
        {isCurrent && <button type="button" className="quiet" disabled={disabled} onClick={() => void decide("reject")}>拒绝</button>}
        {existingTask && (!operation || existingAssignment !== payload.assignmentId) && <a className="pa-link" href={taskHref(existingTask, existingAnchor)} onClick={openTask}>
          {action.status === "accepted" ? "打开任务" : "到原任务手动处理"}</a>}
      </>}
    </div>
    <details className="pa-more">
      <summary>更多信息</summary>
      <dl>
        <dt>工作机</dt><dd>{targetLabel}</dd>
        {directory?.additional?.length > 0 && <><dt>附加目录</dt><dd>{directory.additional.map(directoryName).join("、")}</dd></>}
        <dt>材料接收方</dt><dd>{model ?? "未配置"}{baseUrl && ` · ${baseUrl}`}</dd>
        {payload.kind === "project" && <><dt>说明</dt><dd>普通项目中的派发可能进入项目复盘。已发送的内容无法收回。</dd></>}
      </dl>
    </details>
  </article>;
}
