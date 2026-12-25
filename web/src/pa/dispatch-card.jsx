import React, { useState } from "react";
import { resultScopes, scopeLabel, taskTitle } from "./labels.js";

const statusText = {
  pending: "待确认", accepted: "已派发", rejected: "已拒绝", obsolete: "已失效", conflict: "目录被占用", failed: "派发失败",
};

function baseName(path) {
  return path?.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

function directoryName(binding) {
  return typeof binding === "string" ? binding : binding?.cwd ?? binding?.path;
}

/** One dispatch draft, summarized in a sentence. Details stay folded. */
export function DispatchCard({ action, mandate, newerDraft, targets, tools, toolOptions, tasks, model, baseUrl,
  targetLabel, taskHref, onFollowTask, write, disabled }) {
  const { payload, snapshot } = action;
  const [editing, setEditing] = useState(false);
  const [instruction, setInstruction] = useState(payload.instruction ?? "");
  const [mode, setMode] = useState(payload.mode ?? "");
  const [strictReadOnly, setStrictReadOnly] = useState(payload.strictReadOnly === true);
  const [expanded, setExpanded] = useState(false);
  // Pre-guarded values: the compiler may read props above any `&&` guard.
  const active = mandate?.status === "active";
  const mandateRevision = mandate?.revision;
  const isCurrent = active && action.revision === mandateRevision && action.status === "pending";
  const canRepreview = active && !newerDraft && ["pending", "obsolete", "conflict"].includes(action.status);
  const path = operation => `/api/pa/actions/${encodeURIComponent(action.id)}/${operation}`;
  const tool = payload.tool ?? snapshot?.toolId;
  const toolName = tools.find(entry => entry.id === tool)?.name ?? tool;
  const target = targets.find(entry => entry.projectId === payload.projectId);
  const continuation = Boolean(payload.taskId);
  const existingTask = action.taskId ?? payload.taskId;
  const existingAssignment = action.assignmentId ?? payload.assignmentId;
  const modes = toolOptions.find(entry => entry.id === tool)?.modes ?? [];
  const directory = snapshot?.workspace;
  const long = (payload.instruction ?? "").split("\n").length > 8 || (payload.instruction ?? "").length > 600;

  function preview(nextPayload) {
    return write(path("preview"), { revision: mandateRevision, payload: nextPayload });
  }
  function decide(decision) {
    return write(path("decision"), { decision, revision: action.revision, digest: action.digest });
  }
  function setScope(resultGrant) {
    if (resultGrant !== payload.resultGrant) void preview({ ...payload, resultGrant });
  }
  function openTask(event) {
    const anchor = existingAssignment ? `assignment-${existingAssignment}` : "";
    onFollowTask(event, existingTask, false, anchor);
  }

  if (newerDraft || action.status === "obsolete" && !canRepreview)
    return <p className="pa-system">草稿已被新版本替代</p>;

  return <article className="pa-dispatch" id={`pa-action-${action.id}`} tabIndex={-1} data-status={action.status} aria-label="派发草稿">
    <header>
      <p className="pa-dispatch-title">
        {continuation ? <>续接 <strong>{taskTitle(tasks, payload.taskId)}</strong></>
          : <>在 <strong>{target?.name ?? payload.projectId}</strong> 用 <strong>{toolName}</strong> 执行</>}
      </p>
      <span className="pa-status" data-status={action.status}>{statusText[action.status] ?? action.status}</span>
    </header>
    {!editing && <div className={long && !expanded ? "pa-instruction is-clamped" : "pa-instruction"}>{payload.instruction}</div>}
    {!editing && long && <button type="button" className="pa-link" onClick={() => setExpanded(value => !value)}>
      {expanded ? "收起" : "展开全文"}</button>}
    <div className="pa-tags">
      <span title={directoryName(directory?.primary) ?? undefined}>{baseName(directoryName(directory?.primary)) ?? "目录待核实"}</span>
      <span>{snapshot?.mode ?? payload.mode ?? "默认模式"}</span>
      <span>{snapshot?.readOnly ? "强制只读" : "可能写入文件"}</span>
      {isCurrent && !editing ? <label className="pa-scope">结果
        <select value={payload.resultGrant ?? "status"} disabled={disabled} onChange={event => setScope(event.target.value)}>
          {resultScopes.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </select>
      </label> : <span>结果 · {scopeLabel(payload.resultGrant)}</span>}
    </div>
    {action.status === "conflict" && <p className="pa-warn">
      {action.available === true ? "目录已空闲，请重新预览后确认。" : "目录正被其他任务使用，空闲后再重新预览。"}
      {(action.conflicts ?? []).slice(0, 1).map(conflict => <a key={conflict.assignmentId} href={taskHref(conflict.taskId, `assignment-${conflict.assignmentId}`)}
        onClick={event => onFollowTask(event, conflict.taskId, false, `assignment-${conflict.assignmentId}`)}> 查看占用的任务</a>)}
    </p>}
    {isCurrent && action.statusContext && <p className="pa-hint">草稿参考了当时的任务状态，进度可能已变化。</p>}
    {editing && <div className="pa-edit">
      <textarea rows={5} value={instruction} disabled={disabled} aria-label="编辑指令" onChange={event => setInstruction(event.target.value)} />
      <div className="pa-edit-row">
        <label>权限模式
          <select value={mode} disabled={disabled} onChange={event => setMode(event.target.value)}>
            <option value="">默认</option>
            {mode && !modes.includes(mode) && <option value={mode} disabled>{mode}（不可用）</option>}
            {modes.map(value => <option key={value} value={value}>{value}</option>)}
          </select>
        </label>
        <label className="pa-check"><input type="checkbox" checked={strictReadOnly} disabled={disabled}
          onChange={event => setStrictReadOnly(event.target.checked)} />严格只读</label>
      </div>
    </div>}
    <div className="pa-actions">
      {editing ? <>
        <button type="button" className="tool-primary" disabled={disabled || !instruction.trim()} onClick={() => {
          void preview({ ...payload, instruction, mode: mode || null, strictReadOnly });
          setEditing(false);
        }}>保存修改</button>
        <button type="button" className="quiet" onClick={() => setEditing(false)}>取消</button>
      </> : <>
        {isCurrent && <button type="button" className="tool-primary" disabled={disabled} onClick={() => void decide("confirm")}>
          {continuation ? "确认续接" : "确认派发"}</button>}
        {canRepreview && <button type="button" className="quiet" disabled={disabled} onClick={() => setEditing(true)}>修改</button>}
        {canRepreview && !isCurrent && <button type="button" className="quiet" disabled={disabled} onClick={() => void preview(payload)}>重新预览</button>}
        {isCurrent && <button type="button" className="quiet" disabled={disabled} onClick={() => void decide("reject")}>拒绝</button>}
        {existingTask && <a className="pa-link" href={taskHref(existingTask, existingAssignment ? `assignment-${existingAssignment}` : "")} onClick={openTask}>
          {action.status === "accepted" ? "打开任务" : "到原任务手动处理"}</a>}
      </>}
    </div>
    <details className="pa-more">
      <summary>更多信息</summary>
      <dl>
        <dt>工作机</dt><dd>{targetLabel}</dd>
        {directory?.additional?.length > 0 && <><dt>附加目录</dt><dd>{directory.additional.map(directoryName).join("、")}</dd></>}
        <dt>材料接收方</dt><dd>{model ?? "未配置"}{baseUrl && ` · ${baseUrl}`}</dd>
        {continuation && <><dt>续接会话</dt><dd>{snapshot?.continuation?.sessionId ?? "待核实"}。按本机最后已结算的位置续接，请将该会话专供 PA 使用。</dd></>}
        {payload.kind === "project" && <><dt>说明</dt><dd>普通项目中的派发可能进入项目复盘。已发送的内容无法收回。</dd></>}
      </dl>
    </details>
  </article>;
}
