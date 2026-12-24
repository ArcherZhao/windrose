import React, { useEffect, useRef, useState } from "react";
import { expectedWorkstationHeader } from "./memory-client.js";
import { InlineNotice } from "./components/ui/inline-notice.jsx";
import { statusNames } from "./task-status.js";
import "./personal-agent.css";

const resultScopes = [
  ["status", "仅状态"],
  ["first", "仅首次答复"],
  ["full", "本次完整答复"],
];

const eventNames = {
  input: "你", answer: "PA", notice: "跟进通知", proposal: "行动提案",
};

const states = {
  ...statusNames,
  active: "跟进中", paused: "已暂停", cancelled: "已取消", pending: "待确认",
  obsolete: "已失效", conflict: "目录占用冲突", accepted: "已受理", rejected: "已拒绝",
  failed: "处理失败", processing: "处理中", claimed: "处理中", consumed: "已处理",
  queued: "等待处理", done: "已处理", revoked: "授权已撤回", superseded: "已合并", replaced: "已替代",
};

async function settle(request) {
  try { return { ok: true, data: await request }; }
  catch (error) { return { ok: false, error }; }
}

const sectionPath = (section, id, operation) => `/api/pa/${section}/${encodeURIComponent(id)}/${operation}`;

function scopeLabel(scope) {
  return resultScopes.find(([key]) => key === scope)?.[1] ?? scope ?? "仅状态";
}

function ResultScope({ value, onChange, disabled }) {
  return <label className="pa-field">本次结果授权
    <select value={value} onChange={event => onChange(event.target.value)} disabled={disabled}>
      {resultScopes.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
    </select>
    <small>允许 PA 向页面标明的模型服务发送的范围。完整答复限本次父会话的获准后续正文。</small>
  </label>;
}

function TaskLink({ taskId, assignmentId, taskHref, onFollowTask, children }) {
  if (!taskId) return null;
  const anchor = assignmentId ? `assignment-${assignmentId}` : "";
  return <a href={taskHref(taskId, anchor)} onClick={event => onFollowTask(event, taskId, false, anchor)}>{children ?? "查看原任务"}</a>;
}

function ResultLink({ taskId, resultId, taskHref, onFollowTask }) {
  if (!taskId || !resultId) return null;
  const anchor = `result-${resultId}`;
  return <a href={taskHref(taskId, anchor)} onClick={event => onFollowTask(event, taskId, false, anchor)}>查看原结果</a>;
}

function SettlementStatus({ item }) {
  const background = {
    pending: "后台工作未结束", unknown: "后台停止情况待核对", settled: "后台已结算",
    timeout: "后台超时，验收结果待核对", stopped: "后台已停止，验收结果仍待核对",
  }[item.background];
  const settlement = {
    shutdown_interrupted: "工作机关闭中断了后台工作，仍需补充证据",
    automatic_check: "自动核对", manual_stop: "人工确认停止", background_retained: "保留后台并释放会话",
    automatic_stop: "自动停止", automatic_timeout: "后台超时后停止", legacy_unverified: "原后台结算记录未核实",
  }[item.settlement];
  return <div className="pa-settlement">
    <span>{states[item.state] ?? item.state ?? "状态待核对"}
      {item.delivery && <> · {({ delivered: "已收到答复", pending: "尚未交付", missing: "无答复" })[item.delivery]}</>}
    </span>
    {background && <span>{background}</span>}
    {settlement && <span>{settlement}</span>}
    {typeof item.sessionReleased === "boolean" && <span>会话{item.sessionReleased ? "已释放" : "未释放"}
      {typeof item.directoryHeld === "boolean" && <> · {item.directoryHeld ? "目录仍占用" : "无 PA 目录占用"}</>}
    </span>}
  </div>;
}

function SourceLinks({ sources, taskHref, onFollowTask }) {
  return (sources ?? []).map((source, index) => <div className="pa-linked" key={`${source.assignmentId}:${source.resultId ?? ""}:${index}`}>
    <TaskLink {...source} {...{ taskHref, onFollowTask }}>原任务 · {source.assignmentId}</TaskLink>
    {source.kind === "status" && source.observedState && <span>查询时 · {statusNames[source.observedState] ?? states[source.observedState] ?? source.observedState}</span>}
    <ResultLink {...source} {...{ taskHref, onFollowTask }} />
    {(source.state || source.background) && <SettlementStatus item={source} />}
  </div>);
}

function directoryName(binding) {
  return typeof binding === "string" ? binding : binding?.cwd ?? binding?.path;
}

function GrantRevoke({ id, version, disabled, write }) {
  return id != null && version != null && <button type="button" className="quiet" disabled={disabled}
    onClick={() => void write(sectionPath("grants", id, "revoke"), { version })}>撤回授权</button>;
}

function retryInput(event) {
  return event.type === "notice" ? { retryOf: event.id, retrySeq: event.seq } : { retryOf: event.id };
}

function EventCard({ event, mandate, write, onSelect, onAssociate, disabled, modelReady, onRetry, taskHref, onFollowTask }) {
  const canReply = mandate?.status === "active";
  return <article className="pa-event" id={`pa-event-${event.id}`} tabIndex={-1} data-type={event.type} aria-label={eventNames[event.type] ?? "事件"}>
    <div className="pa-card-top">
      <strong>{eventNames[event.type] ?? event.type}</strong>
      {event.status && <span className="muted">{event.type === "input" && event.status === "pending" ? "等待处理" : event.type === "input" && event.status === "running" ? "处理中" : states[event.status] ?? event.status}</span>}
      {event.createdAt && <time className="muted" dateTime={new Date(event.createdAt).toString() !== "Invalid Date" ? new Date(event.createdAt).toISOString() : undefined}>
        {new Date(event.createdAt).toLocaleString()}
      </time>}
    </div>
    {event.statusQuery && !event.evidenceChanged && <p className="muted">以下为当时的状态快照，最新进度请重新查询。</p>}
    {event.previousGoal && <InlineNotice>委托目标已更新，以下总结仅对应当时的要求。</InlineNotice>}
    {event.evidenceChanged && <InlineNotice>原始证据已变化，以下为历史答复，请重新核对。</InlineNotice>}
    {event.text && <p className="pa-pre">{event.text}</p>}
    {mandate && <span className="muted">委托 · {mandate.title}</span>}
    <SourceLinks sources={event.sourceRefs} {...{ taskHref, onFollowTask }} />
    <div className="pa-actions">
      {canReply && <button type="button" className="quiet" disabled={disabled || !onSelect} onClick={() => onSelect(mandate.id)}>回复本委托</button>}
      {onAssociate && event.text && ["input", "answer"].includes(event.type) && ["done", "consumed"].includes(event.status) &&
        <button type="button" className="quiet" disabled={disabled} onClick={() => onAssociate(event)}>引用此条</button>}
      {["input", "notice"].includes(event.type) && event.status === "failed" && <button type="button" className="quiet"
        disabled={disabled || !modelReady || (mandate && !canReply)} onClick={() => onRetry(event)}>重试处理</button>}
      {event.status !== "revoked" && <GrantRevoke id={event.grantId} version={event.grantVersion} disabled={disabled} write={write} />}
    </div>
    {event.type === "input" && event.grantId && event.grantVersion != null && event.text &&
      (!mandate && ["done", "consumed"].includes(event.status) || mandate?.status === "cancelled") &&
      <details><summary>清除对话</summary>
        <p>撤回同一授权范围及其下游引用，清除对应的 PA 正文。原任务、已保存的记忆和防重记录会保留。已发送的内容无法收回，执行中的任务不会停止。</p>
        <button type="button" disabled={disabled} onClick={() => void write(sectionPath("grants", event.grantId, "revoke"), { version: event.grantVersion })}>确认撤权并清除</button>
      </details>}
  </article>;
}

function ActionCard({ action, mandate, currentDraft, targets, tools, toolOptions, model, baseUrl, targetLabel, taskHref, onFollowTask, write, disabled }) {
  const { payload, snapshot } = action;
  const [edit, setEdit] = useState(null);
  const [instruction, setInstruction] = useState(payload.instruction ?? "");
  const [resultGrant, setResultGrant] = useState(payload.resultGrant ?? "status");
  const [mode, setMode] = useState(payload.mode ?? "");
  const [strictReadOnly, setStrictReadOnly] = useState(payload.strictReadOnly === true);
  const targetName = targets.find(target => target.kind === payload.kind && target.projectId === payload.projectId)?.name;
  const isCurrent = mandate?.status === "active" && action.revision === mandate.revision && action.status === "pending";
  const newerDraft = currentDraft && currentDraft.id !== action.id;
  const canRepreview = mandate?.status === "active" && !newerDraft && ["pending", "obsolete", "conflict"].includes(action.status);
  const editable = Boolean(edit && canRepreview);
  const actionPath = operation => sectionPath("actions", action.id, operation);
  const directory = snapshot?.workspace;
  const continuation = Boolean(payload.taskId);
  const existingTask = action.taskId ?? payload.taskId;
  const existingAssignment = action.assignmentId ?? payload.assignmentId;
  const tool = payload.tool ?? snapshot?.toolId;
  const toolLabel = tools.find(entry => entry.id === tool)?.name ?? tool;
  const availableModes = toolOptions.find(entry => entry.id === tool)?.modes ?? [];
  const readOnly = snapshot?.readOnly === true;
  function decide(decision) {
    return write(actionPath("decision"), { decision, revision: action.revision, digest: action.digest });
  }
  function preview() {
    if (!canRepreview) return;
    return write(actionPath("preview"), {
      revision: mandate.revision,
      payload: editable ? { ...payload, instruction, resultGrant, strictReadOnly, mode: mode || null } : payload,
    });
  }
  return <article className="pa-card" aria-label="派发确认卡">
    <div className="pa-card-top">
      <h3>{continuation ? "原任务补充派发" : "新建派发"}</h3>
      <span className="pa-state">{states[action.status] ?? action.status}</span>
    </div>
    {mandate && <p className="muted">委托 · {mandate.title} · 版本 {action.revision}</p>}
    <dl className="pa-facts">
      <dt>工作机</dt><dd>{targetLabel}{snapshot?.workstationUuid && <> · {snapshot.workstationUuid}</>}</dd>
      <dt>目标</dt><dd>{targetName ?? payload.projectId}（{payload.kind === "assistant" ? "个人助理" : "普通项目"}）{targetName && <> · {payload.projectId}</>}</dd>
      <dt>目录</dt><dd>{directoryName(directory?.primary) ?? "待核实"}</dd>
      <dt>附加目录</dt><dd>{directory?.additional?.length ? <ul>{directory.additional.map((entry, index) => <li key={index}>{directoryName(entry)}</li>)}</ul> : "无"}</dd>
      <dt>工具</dt><dd>{toolLabel || "待核实"}</dd>
      <dt>实际权限模式</dt><dd>{snapshot?.mode ?? payload.mode ?? "待核实"}{snapshot?.modeSource && <> · {snapshot.modeSource}</>}</dd>
      <dt>执行范围</dt><dd>{readOnly ? "已验证强制只读" : "可能写入目录内文件"}{payload.strictReadOnly && " · 要求严格只读"}</dd>
      <dt>材料接收方</dt><dd>{model || "待核实"}{baseUrl && <> · {baseUrl}</>}</dd>
      <dt>结果授权</dt><dd>{scopeLabel(payload.resultGrant)}</dd>
      {continuation && <>
        <dt>续聊来源</dt><dd>任务 {payload.taskId} · 派发 {payload.assignmentId}</dd>
        <dt>恢复会话</dt><dd>{snapshot?.continuation?.sessionId ?? "待核实"}</dd>
        <dt>历史位置</dt><dd>按本机最后已结算轮次续接。请将该会话专供 PA 使用，外部改写可能无法检测。</dd>
      </>}
    </dl>
    {payload.kind === "project" && <p className="muted">普通项目中的派发可能进入已有项目复盘。撤回授权无法撤回已发送的内容。</p>}
    {isCurrent && action.statusContext && <p role="status" className="muted">草稿参考了查询时的任务状态。进度可能已变化，请在确认前核对。</p>}
    <h4>完整指令</h4>
    <p className="pa-pre">{payload.instruction}</p>
    {payload.materials?.length > 0 && <><h4>附带材料</h4><pre className="pa-pre">{JSON.stringify(payload.materials, null, 2)}</pre></>}
    {snapshot && <details><summary>冻结的执行快照及材料范围</summary>
      <pre className="pa-pre">{JSON.stringify(snapshot, null, 2)}</pre>
    </details>}
    {!isCurrent && action.status === "pending" && <p role="status" className="muted">该版本已不可确认。</p>}
    {newerDraft && ["pending", "obsolete", "conflict"].includes(action.status) && <p role="status" className="muted">已有更新草稿，请在当前草稿中编辑。</p>}
    {action.status === "conflict" && <p role="status" className="muted">{action.available === true ? "目录已空闲，请重新预览、核对并确认。" : "目录仍可能被占用。空闲后重新预览、核对并确认。"}</p>}
    {action.status === "conflict" && (action.conflicts ?? []).map(conflict => <TaskLink key={conflict.assignmentId} {...conflict} {...{ taskHref, onFollowTask }}>
      {conflict.kind === "manual" ? "查看冲突的普通派发" : "查看占用目录的 PA 派发"}
    </TaskLink>)}
    {editable && <div className="pa-editor">
      <label className="pa-field">编辑指令<textarea rows={4} value={instruction} disabled={disabled}
        onChange={event => setInstruction(event.target.value)} /></label>
      <label className="pa-field">编辑权限模式
        <select value={mode} onChange={event => setMode(event.target.value)} disabled={disabled}>
          <option value="">使用当前默认模式</option>
          {mode && !availableModes.includes(mode) && <option value={mode} disabled>{mode}（当前不可用）</option>}
          {availableModes.map(value => <option key={value} value={value}>{value}</option>)}
        </select>
      </label>
      <label className="pa-check"><input type="checkbox" checked={strictReadOnly} disabled={disabled}
        onChange={event => setStrictReadOnly(event.target.checked)} />要求严格只读</label>
      <ResultScope value={resultGrant} disabled={disabled} onChange={setResultGrant} />
      <div className="pa-actions">
        <button type="button" className="tool-primary" disabled={disabled || !instruction.trim()} onClick={() => void preview()}>生成新预览</button>
        <button type="button" className="quiet" disabled={disabled} onClick={() => setEdit(null)}>结束编辑</button>
      </div>
    </div>}
    <div className="pa-actions">
      {isCurrent && !editable && <>
        <button type="button" className="tool-primary" disabled={disabled} onClick={() => void decide("confirm")}>{continuation ? "确认续聊" : "确认派发"}</button>
        <button type="button" className="quiet" disabled={disabled} onClick={() => void decide("reject")}>拒绝</button>
      </>}
      {canRepreview && !editable && <>
        <button type="button" className="quiet" disabled={disabled} onClick={() => setEdit(true)}>编辑与结果授权</button>
        {!isCurrent && <button type="button" className="quiet" disabled={disabled} onClick={() => void preview()}>按原参数重新预览</button>}
      </>}
      {existingTask && <TaskLink taskId={existingTask} assignmentId={existingAssignment} taskHref={taskHref} onFollowTask={onFollowTask}>
        {action.status === "accepted" ? "查看原任务、审批或停止" : "进入原任务手动处理"}
      </TaskLink>}
    </div>
  </article>;
}

function FollowExisting({ mandate, client, write, disabled }) {
  const taskIds = [...new Set((mandate.links ?? []).map(link => link.taskId))];
  const [chosenTask, setTaskId] = useState("");
  const taskId = taskIds.includes(chosenTask) ? chosenTask : taskIds[0] ?? "";
  const [assignmentId, setAssignmentId] = useState("");
  const [grant, setGrant] = useState("status");
  const [acceptance, setAcceptance] = useState("");
  const [reuseAcceptance, setReuseAcceptance] = useState(false);
  const [options, setOptions] = useState([]);
  const [loadError, setLoadError] = useState("");
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open || !taskId) return;
    const abort = new AbortController();
    client.api(`/api/tasks/${encodeURIComponent(taskId)}?view=compact&bodies=none`, { signal: abort.signal }).then(task => {
      if (!abort.signal.aborted) {
        setOptions((task.assignments ?? []).map(item => ({ id: item.assignmentId, state: item.state, tool: item.toolId })));
        setLoadError("");
      }
    }).catch(() => { if (!abort.signal.aborted) { setOptions([]); setLoadError("无法读取该任务的派发列表，可从原任务复制派发 ID。"); } });
    return () => abort.abort();
  }, [client, taskId, open]);
  if (mandate.status !== "active" || !taskIds.length) return null;
  const unlinked = options.filter(item => !mandate.links.some(link => link.assignmentId === item.id && link.active !== 0 && link.active !== false));
  const ungranted = mandate.links.filter(link => link.taskId === taskId && (link.active === 0 || link.active === false));
  // A revoked assignment can lie outside the compact detail window.
  const eligible = [...unlinked, ...ungranted.filter(link => !unlinked.some(item => item.id === link.assignmentId))
    .map(link => ({ id: link.assignmentId, state: link.state, tool: "已有派发" }))];
  return <details className="pa-editor" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>纳入已手动发出的派发或重新授权</summary>
    {open && <form className="pa-fields" onSubmit={event => {
      event.preventDefault();
      void write(sectionPath("mandates", mandate.id, "links"), {
        taskId, assignmentId: assignmentId.trim(), resultGrant: grant, revision: mandate.revision,
        ...(grant === "status" ? {} : reuseAcceptance ? { reuseAcceptance: true } : { acceptance: acceptance.trim() }),
      }, () => { setAcceptance(""); setReuseAcceptance(false); setAssignmentId(""); });
    }}>
      <label className="pa-field">原任务<select value={taskId} disabled={disabled} onChange={event => {
        setTaskId(event.target.value);
        setAssignmentId("");
        setAcceptance("");
        setReuseAcceptance(false);
        setOptions([]);
      }}>{taskIds.map(id => <option key={id} value={id}>{id}</option>)}</select></label>
      {eligible.length > 0 && <label className="pa-field">选择派发
        <select value={eligible.some(item => item.id === assignmentId) ? assignmentId : ""} disabled={disabled}
          onChange={event => { setAssignmentId(event.target.value); setAcceptance(""); setReuseAcceptance(false); }}>
          <option value="">请选择</option>
          {eligible.map(item => <option key={item.id} value={item.id}>{item.tool} · {states[item.state] ?? item.state} · {item.id}{ungranted.some(link => link.assignmentId === item.id) ? " · 待重新授权" : ""}</option>)}
        </select>
      </label>}
      <label className="pa-field">派发 ID<input value={assignmentId} disabled={disabled}
        onChange={event => { setAssignmentId(event.target.value); setAcceptance(""); setReuseAcceptance(false); }} /></label>
      {loadError && <p className="muted">{loadError}</p>}
      <ResultScope value={grant} onChange={value => { setGrant(value); setReuseAcceptance(false); }} disabled={disabled} />
      {grant !== "status" && <>
        <label className="pa-field">本次验收条件<textarea rows={3} value={acceptance} disabled={disabled || reuseAcceptance}
          maxLength={16000} onChange={event => setAcceptance(event.target.value)} /></label>
        <label className="pa-check"><input type="checkbox" checked={reuseAcceptance} disabled={disabled}
          onChange={event => { setReuseAcceptance(event.target.checked); setAcceptance(""); }} />明确沿用仍有效的原验收条件</label>
        <small>原条件已失效时必须重新填写。</small>
      </>}
      <p className="muted">仅纳入选中的派发或为它重新授权，保留原执行。执行与停止仍由原任务管理。</p>
      <button type="submit" disabled={disabled || !assignmentId.trim() || !taskIds.includes(taskId) || grant !== "status" && !acceptance.trim() && !reuseAcceptance}>纳入本委托</button>
    </form>}
  </details>;
}

const attentionLabels = {
  needs_check: "执行结果待核对", failed: "执行失败", interrupted: "执行中断",
  stopped: "已停止，验收待核对", timeout: "执行超时", missing: "执行结束，未取得答复",
  stalled: "未观察到进展",
  summary_failed: "总结失败", model_unavailable: "模型未就绪，暂无法总结",
  needs_review: "需要人工核对", gap: "验收缺项",
};

function AttentionPanel({ data, taskHref, onFollowTask, write, onPrepare, preparing, disabled }) {
  const groups = new Map();
  const events = new Map(data.events.map(event => [event.id, event]));
  for (const item of data.attention) {
    const mandate = data.mandates.find(m => m.id === item.mandateId && m.status === "active");
    if (!mandate) continue;
    const key = JSON.stringify([item.mandateId, item.reason]);
    if (!groups.has(key)) groups.set(key, { mandate, items: [] });
    groups.get(key).items.push(item);
  }
  if (!groups.size) return null;
  const dismiss = items => write("/api/pa/attention/dismiss", { ids: items.map(item => item.id) });
  return <section className="pa-section" aria-label="待处理">
    <h2>待处理</h2>
    {[...groups].map(([key, { mandate, items }]) => {
      const label = items[0].transient ? "忽略本次" : "已处理";
      return <details key={key} className="pa-card pa-attention" open>
        <summary>{mandate.title} · {attentionLabels[items[0].reason]} · {items.length} 项</summary>
        {items.map(item => {
          const event = events.get(item.eventId);
          const retry = events.get(item.retryOf);
          return <div key={item.id} className="pa-linked">
            {item.reason === "stalled" ? <div className="pa-settlement">
              <span>最后一次可见进展 <time dateTime={item.lastProgressAt}>{new Date(item.lastProgressAt).toLocaleString()}</time></span>
              <strong>已等待 {Math.floor(item.waitedMs / 60_000)} 分钟</strong>
            </div> : <time className="muted" dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time>}
            {event?.text && <p className="pa-pre">{event.text}</p>}
            <div className="pa-actions">
              <TaskLink {...item} {...{ taskHref, onFollowTask }}>原任务 · {item.assignmentId}</TaskLink>
              <ResultLink {...item} {...{ taskHref, onFollowTask }} />
            </div>
            <div className="pa-actions">
              {retry?.status === "failed" && <button type="button" disabled={disabled || !data.ready}
                onClick={() => void write("/api/pa/inputs", retryInput(retry))}>重试处理</button>}
              {item.canRetest && event?.text && <button type="button" disabled={disabled || !data.ready || preparing}
                onClick={() => onPrepare(item, mandate)}>准备补测</button>}
              <button type="button" className="quiet" disabled={disabled} onClick={() => dismiss([item])}>{label}</button>
            </div>
          </div>;
        })}
        {items.length > 1 && <button type="button" className="quiet" disabled={disabled}
          onClick={() => dismiss(items)}>整组{label}</button>}
      </details>;
    })}
  </section>;
}

function MandateCard({ mandate, selected, onSelect, client, taskHref, onFollowTask, write, disabled }) {
  const control = action => write(sectionPath("mandates", mandate.id, "control"), { action, revision: mandate.revision });
  return <article className="pa-card" aria-label={`委托 ${mandate.title}`}>
    <div className="pa-card-top"><h3>{mandate.title}</h3><span className="pa-state">{states[mandate.status] ?? mandate.status}</span></div>
    {(mandate.links ?? []).map(link => <div className="pa-linked" key={link.assignmentId}>
      <TaskLink {...link} {...{ taskHref, onFollowTask }}>原任务 · {link.assignmentId}</TaskLink>
      {link.active !== 0 && link.active !== false && <ResultLink {...link} {...{ taskHref, onFollowTask }} />}
      <SettlementStatus item={link} />
      {link.state === "running" && link.progressUnknown && <span className="muted">暂无法判断执行进展</span>}
      <span className="muted">{link.active === 0 || link.active === false ? "授权已撤回" : scopeLabel(link.resultGrant)}</span>
      {link.state === "needs_check" && <p role="status">旧执行结果未知，请进入原任务核对。</p>}
      {link.active !== 0 && link.active !== false && <GrantRevoke id={link.grantId} version={link.grantVersion} disabled={disabled} write={write} />}
    </div>)}
    <div className="pa-actions">
      {mandate.status === "active" && <>
        <button type="button" className="quiet" disabled={disabled || !onSelect} aria-pressed={selected}
          onClick={() => onSelect(mandate.id)}>回复委托</button>
        <button type="button" className="quiet" disabled={disabled} onClick={() => void control("pause")}>暂停跟进</button>
      </>}
      {mandate.status === "paused" && <button type="button" className="quiet" disabled={disabled} onClick={() => void control("resume")}>恢复跟进</button>}
      {mandate.status !== "cancelled" && <button type="button" className="quiet" disabled={disabled} onClick={() => void control("cancel")}>取消委托</button>}
    </div>
    {mandate.status === "active" && !!mandate.links?.length && <FollowExisting key={mandate.revision} {...{ mandate, client, write, disabled }} />}
  </article>;
}

// Local inspection never authorizes a model request, including when a user
// switches mode using a mandate card rather than the composer dropdown.
function useMaterialSelection() {
  const [projectIds, setProjectIds] = useState([]);
  const [allowTasks, setAllowTasks] = useState(false);
  const [referenceTask, setReferenceTask] = useState("");
  const [referenceAssignment, setReferenceAssignment] = useState("");
  return { projectIds, setProjectIds, allowTasks, setAllowTasks, referenceTask, setReferenceTask,
    referenceAssignment, setReferenceAssignment };
}

export function PersonalAgent({ client, workstationUuid, targetLabel, tools, taskHref, onFollowTask, disabled = false }) {
  const [data, setData] = useState(null);
  const [readError, setReadError] = useState("");
  const [writeError, setWriteError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [uncertain, setUncertain] = useState(null);
  const [receipt, setReceipt] = useState(null);
  const [bindingNotice, setBindingNotice] = useState(false);
  const [recipientChanged, setRecipientChanged] = useState(false);
  const activeRecipient = useRef(null);
  const recipientBlocked = useRef(false);
  const wake = useRef(null);
  const inFlight = useRef(false);
  const readEpoch = useRef(0);
  const mounted = useRef(false);
  const composer = useRef(null);
  const [text, setText] = useState("");
  const [mode, setMode] = useState("auto");
  const [modelMandateId, setMandateId] = useState("");
  const [modelRevision, setMandateRevision] = useState(null);
  const [localBinding, setLocalBinding] = useState(null);
  const mandateId = mode === "status" ? localBinding?.id ?? "" : modelMandateId;
  const mandateRevision = mode === "status" ? localBinding?.revision : modelRevision;
  const [referenceInputId, setReferenceInputId] = useState("");
  const [retest, setRetest] = useState(null);
  const localScope = useMaterialSelection();
  const modelScope = useMaterialSelection();
  const { projectIds, setProjectIds, allowTasks, setAllowTasks, referenceTask, setReferenceTask,
    referenceAssignment, setReferenceAssignment } = mode === "status" ? localScope : modelScope;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (retest?.id) composer.current?.focus();
  }, [retest?.id]);
  useEffect(() => {
    if (disabled) { setData(null); return; }
    return client.pollWhileVisible(async (read, signal) => {
      if (recipientBlocked.current) return 0;
      const epoch = readEpoch.current;
      const result = await settle(read("/api/pa/events"));
      if (!signal.aborted && epoch === readEpoch.current && !inFlight.current) {
        if (result.ok) {
          const recipient = result.data.recipient;
          if (activeRecipient.current !== null && recipient !== activeRecipient.current) {
            recipientBlocked.current = true;
            setRecipientChanged(true);
            setData(null);
            setReadError("");
            setWriteError("");
            setUncertain(null);
            setReceipt(null);
            setBindingNotice(false);
            setText("");
            setMode("auto");
            setMandateId("");
            setMandateRevision(null);
            setLocalBinding(null);
            setReferenceInputId("");
            setRetest(null);
            for (const scope of [localScope, modelScope]) {
              scope.setProjectIds([]);
              scope.setAllowTasks(false);
              scope.setReferenceTask("");
              scope.setReferenceAssignment("");
            }
            return 0;
          }
          if (result.data.enabled && (typeof recipient !== "string" || !/^[a-f0-9]{64}$/.test(recipient))) {
            setData(null);
            setReadError("无法核实 PA 材料接收方，请更新工作机后重试。");
          } else {
            if (recipient) activeRecipient.current = recipient;
            setData(result.data);
            setReadError("");
          }
        } else {
          setData(null);
          setReadError(result.error?.fromApi ? result.error.message : "暂时无法读取 PA。");
        }
        setRefreshing(false);
      }
      return 2500;
    }, wake);
  }, [client, disabled, workstationUuid]);

  async function post(command, onSuccess) {
    if (disabled || inFlight.current || recipientBlocked.current ||
        (!command.recovery && command.body.recipient !== activeRecipient.current)) return;
    const release = client.beginWrite();
    if (!release) { setWriteError("请等待当前提交结束。"); return; }
    inFlight.current = true;
    readEpoch.current++;
    setWriteError("");
    setBusy(true);
    const result = await settle(client.api(command.path, {
      method: "POST", headers: { "Content-Type": "application/json",
        ...(command.recovery ? { [expectedWorkstationHeader]: workstationUuid, "Idempotency-Key": command.recovery } : {}),
      }, body: JSON.stringify(command.body),
    }));
    if (mounted.current) {
      if (result.ok) {
        setUncertain(null);
        setReceipt({ ...result.data, stopRequested: Boolean(command.recovery && command.path.endsWith("/stop")), queryMandateId: command.body.mode === "status" ? command.body.mandateId : undefined });
        onSuccess?.(result.data);
      } else if (result.error.fromApi && result.error.status < 500) {
        setWriteError(result.error.message);
        setUncertain(null);
      } else {
        setWriteError("尚未收到明确回执。可核对已恢复的卡片，或重试同一个请求。");
        setUncertain({ command, onSuccess });
      }
    }
    inFlight.current = false;
    release();
    if (mounted.current) {
      setBusy(false);
      setRefreshing(true);
      wake.current?.();
    }
  }

  function write(path, body, onSuccess) {
    if (uncertain || busy || refreshing || !data?.recipient) return;
    // Bind the command to the recipient rendered for this user, not a fresh lookup.
    return post({ path, body: { ...body, recipient: data.recipient, requestId: crypto.randomUUID() } }, onSuccess);
  }

  const mandates = data?.mandates ?? [];
  const selected = mandates.find(item => item.id === mandateId);
  const statusItems = receipt?.statusItems?.filter(item => !receipt.queryMandateId ||
    mandates.find(mandate => mandate.id === receipt.queryMandateId)?.links?.some(link =>
      link.taskId === item.taskId && link.assignmentId === item.assignmentId && link.active !== 0 && link.active !== false));
  const targets = data?.targets ?? [];
  const allowedProjectIds = projectIds.filter(id => targets.some(target => target.projectId === id));
  const referenceIncomplete = Boolean(referenceTask.trim()) !== Boolean(referenceAssignment.trim());
  const readOnly = disabled || !data?.enabled || busy || refreshing || Boolean(uncertain);
  const statusQuery = mode === "status";
  const mandateQuery = statusQuery && Boolean(mandateId);
  const boundQuery = mode === "bound" || mandateQuery;
  const staleBinding = Boolean(boundQuery && selected && selected.revision !== mandateRevision);
  const retestMandate = mandates.find(item => item.id === retest?.mandateId);
  const retestValid = retest && data?.followUp && retestMandate?.status === "active" &&
    retestMandate.revision === retest.revision && data.attention?.some(item => item.id === retest.id &&
      item.canRetest && item.mandateId === retest.mandateId && item.eventId === retest.eventId) &&
    data.events?.some(event => event.id === retest.eventId && event.status === "done" && event.text);
  function prepareRetest(item, mandate) {
    setRetest({
      id: item.id, mandateId: mandate.id, revision: mandate.revision, eventId: item.eventId,
      text: "请根据本次核对结果准备补测草稿",
    });
  }
  const sendDisabled = readOnly || !statusQuery && (!data?.ready || !text.trim()) ||
    !mandateQuery && referenceIncomplete ||
    !mandateQuery && referenceTask.trim() && (!allowedProjectIds.length || !allowTasks) ||
    mode === "bound" && selected?.status !== "active" || boundQuery && (!selected || staleBinding) ||
    statusQuery && !mandateQuery && !referenceTask.trim();
  function chooseMandate(id, revision) {
    setMandateId(id);
    setMandateRevision(revision ?? mandates.find(item => item.id === id)?.revision ?? null);
  }
  function chooseTarget(id) {
    if (statusQuery) setLocalBinding({ id, revision: mandates.find(item => item.id === id)?.revision });
    else chooseMandate(id);
  }
  function selectMandate(id) {
    chooseMandate(id);
    setMode("bound");
    composer.current?.focus();
  }
  function associateInput(source) {
    chooseMandate("");
    setMode("question");
    setReferenceInputId(source.id);
    setText("");
    composer.current?.focus();
  }
  const referenceInput = (data?.events ?? []).find(event => event.id === referenceInputId && event.text && ["done", "consumed"].includes(event.status));
  const pendingInput = mode === "bound" && data?.events?.find(item => item.mandateId === mandateId &&
    item.type === "input" && ["pending", "running"].includes(item.status));
  function submitInput(event) {
    event.preventDefault();
    if (retest) {
      if (readOnly || !data?.ready || !retestValid || !retest.text.trim()) return;
      void write("/api/pa/inputs", {
        mode: "bound", mandateId: retest.mandateId, revision: retest.revision,
        referenceInputId: retest.eventId, retestAttentionId: retest.id,
        text: retest.text.trim(), projectIds: [], allowTasks: false,
      }, () => setRetest(null));
      return;
    }
    if (sendDisabled || !statusQuery && referenceInputId && !referenceInput) return;
    const replaceEarlier = new FormData(event.currentTarget).get("replaceEarlier");
    const input = { ...(replaceEarlier ? { replaceEarlier } : {}), text: statusQuery ? "查询任务状态" : text.trim(), mode, projectIds: allowedProjectIds, allowTasks,
      ...(boundQuery ? { mandateId, revision: mandateRevision } : {}),
      ...(!statusQuery && referenceInput ? { referenceInputId } : {}),
      ...(!mandateQuery && referenceTask.trim() ? { taskId: referenceTask.trim(), assignmentId: referenceAssignment.trim() } : {}),
    };
    void write("/api/pa/inputs", input, result => {
      if (result.binding) {
        chooseMandate(result.binding.mandateId, result.binding.revision);
        setMode("bound");
        setBindingNotice(true);
        return;
      }
      setBindingNotice(false);
      if (statusQuery) return;
      if (mode === "bound" && Number.isSafeInteger(result.revision)) setMandateRevision(result.revision);
      setText("");
      setReferenceInputId("");
      setReferenceTask("");
      setReferenceAssignment("");
    });
  }

  return <section className="pa-page" aria-label="个人助理对话">
    {readError && <InlineNotice>{readError}</InlineNotice>}
    {recipientChanged && <div className="pa-error"><InlineNotice>PA 材料接收方已变化。旧页面的材料、授权选择和未提交编辑已清除。请重新打开页面，核对新的接收方后再授权或发送；先前提交可在原任务中核对。</InlineNotice>
      <button type="button" onClick={() => window.location.reload()}>重新打开 PA</button>
    </div>}
    {!data && !readError && !recipientChanged && <p className="muted" role="status">正在读取 PA…</p>}
    {data && <>
      <header className="pa-intro">
        <div><h2>对话与任务跟进</h2><p className="muted">PA 在工作机上跟进已委托的事项。每次派发都由你确认。</p></div>
        <button type="button" className="quiet" disabled={busy || refreshing || disabled} onClick={() => wake.current?.()}>刷新</button>
      </header>
      {data.deletedPaChecks?.map(item => <form className="pa-card" key={item.assignmentId} onSubmit={event => {
        event.preventDefault();
        const note = new FormData(event.currentTarget).get("note")?.trim();
        if (!note || !workstationUuid) return;
        void post({ path: `/api/assignments/${encodeURIComponent(item.assignmentId)}/confirm-stopped`,
          recovery: crypto.randomUUID(), body: { confirmedStopped: true, note } });
      }}>
        <h3>已删除任务仍占用目录</h3>
        <p>任务 {item.taskId} · 派发 {item.assignmentId}</p>
        <SettlementStatus item={{ state: "needs_check", settlement: item.settlementKind }} />
        {item.canRequestStop && <button type="button" disabled={disabled || busy || refreshing || Boolean(uncertain) || !workstationUuid}
          onClick={() => void post({ path: `/api/assignments/${encodeURIComponent(item.assignmentId)}/stop`,
            recovery: crypto.randomUUID(), body: {} })}>请求停止旧执行</button>}
        {receipt?.assignmentId === item.assignmentId && receipt.stopRequested &&
          <p role="status">停止请求已受理，请等待核对完成。</p>}
        <p>请在本机核实旧执行和后台写入均已停止。确认后释放占用，不会恢复已删除的内容。</p>
        <label className="pa-field">本机核对备注<input name="note" required maxLength={4096} pattern=".*\S.*" /></label>
        <button type="submit" disabled={disabled || busy || refreshing || Boolean(uncertain) || !workstationUuid}>
          确认已停止并释放占用
        </button>
      </form>)}
      {!data.enabled && <InlineNotice tone="info">当前工作机已关闭 PA。可使用原任务入口。</InlineNotice>}
      {data.enabled && !data.ready && <InlineNotice>模型配置或凭据尚未就绪。已有委托可核对。</InlineNotice>}
      {data.enabled && <><p className="pa-model muted">材料接收方 · {data.model ?? "未配置模型"}{data.baseUrl && <> · {data.baseUrl}</>}</p>
      <p className="muted">授权撤回后停止后续发送。已经发送给模型或工具的内容无法撤回。</p></>}
      {writeError && <div className="pa-error"><InlineNotice>{writeError}</InlineNotice>
        {uncertain && <div className="pa-actions">
          <button disabled={busy || disabled} type="button" onClick={() => void post(uncertain.command, uncertain.onSuccess)}>重试原请求</button>
          <button disabled={busy || disabled} type="button" className="quiet" onClick={() => {
            setUncertain(null);
            setWriteError("");
          }}>结束提交核对</button>
        </div>}
      </div>}
      {data.enabled && data.followUp && data.attention?.length > 0 &&
        <AttentionPanel {...{ data, taskHref, onFollowTask, write }} onPrepare={prepareRetest}
          preparing={Boolean(retest)} disabled={readOnly} />}
      {receipt?.acceptedAssignments?.length > 0 && <section className="pa-card" aria-label="已受理派发回执">
        <h3>{receipt.revoked ? "撤权前已有派发，停止请到原任务" : "修改受理前已有派发"}</h3>
        {receipt.acceptedAssignments.map(item => <TaskLink key={item.assignmentId} {...item} {...{ taskHref, onFollowTask }}>查看已受理派发、审批或停止 · {item.assignmentId}</TaskLink>)}
      </section>}
      {Array.isArray(statusItems) && <section className="pa-card" aria-label="任务状态查询结果">
        <h3>任务状态查询结果</h3>
        <span className="muted">本次查询快照</span>
        {statusItems.length ? <SourceLinks sources={statusItems} {...{ taskHref, onFollowTask }} /> : <p>暂无可查看的关联派发。</p>}
      </section>}
      {mandates.length > 0 && <section className="pa-section" aria-label="委托">
        <h2>委托</h2>
        {mandates.map(mandate => <MandateCard key={mandate.id} mandate={mandate} selected={retest
          ? retest.mandateId === mandate.id : mode === "bound" && mandateId === mandate.id}
          onSelect={retest ? undefined : selectMandate} {...{ client, taskHref, onFollowTask, write }} disabled={readOnly} />)}
      </section>}
      <section className="pa-section" aria-label="对话记录">
        <h2>对话记录</h2>
        {!data.events?.length && <p className="muted">暂无对话。</p>}
        {(data.events ?? []).map(event => <EventCard key={event.id} event={event} mandate={mandates.find(item => item.id === event.mandateId)}
          onSelect={retest ? undefined : selectMandate} onAssociate={retest ? undefined : associateInput}
          {...{ taskHref, onFollowTask, write }} disabled={readOnly} modelReady={data.ready} onRetry={item => void write("/api/pa/inputs", retryInput(item))} />)}
        {(data.actions ?? []).filter(action => action.status !== "revoked" && action.payload?.instruction).map(action => <ActionCard
          key={`${action.id}:${action.digest}:${action.status}:${mandates.find(item => item.id === action.mandateId)?.revision}`} action={action} mandate={mandates.find(item => item.id === action.mandateId)}
          currentDraft={(data.actions ?? []).find(item => item.mandateId === action.mandateId && item.status === "pending")}
          {...{ targets, tools, targetLabel, taskHref, onFollowTask, write }} toolOptions={data.tools ?? []} model={data.model} baseUrl={data.baseUrl} disabled={readOnly} />)}
      </section>
      {data.enabled && retest && <form className="pa-composer" onSubmit={submitInput}>
        <label className="pa-field">输入方式
          <select value="bound" disabled><option value="bound">回复指定委托</option></select>
        </label>
        <label className="pa-field">目标委托
          <select value={retest.mandateId} disabled><option value={retest.mandateId}>{retestMandate?.title ?? "已失效"}</option></select>
        </label>
        {retestValid ? <p className="muted">仅引用本次核对结果。
          <button type="button" className="quiet" onClick={() => document.getElementById(`pa-event-${retest.eventId}`)?.focus()}>查看引用的消息</button>
        </p> : <InlineNotice>补测来源或委托版本已变化，无法发送。请核对后重新准备。</InlineNotice>}
        <label className="pa-field">消息<textarea ref={composer} value={retest.text} maxLength={16000} rows={4}
          disabled={readOnly} onChange={event => setRetest({ ...retest, text: event.target.value })} /></label>
        <div className="pa-actions">
          <button type="submit" className="tool-primary" disabled={readOnly || !data.ready || !retestValid || !retest.text.trim()}>
            {busy ? "正在提交…" : "发送给 PA"}
          </button>
          <button type="button" className="quiet" disabled={readOnly} onClick={() => setRetest(null)}>取消补测</button>
        </div>
      </form>}
      {data.enabled && !retest && <form className="pa-composer" onSubmit={submitInput}>
        <label className="pa-field">输入方式
          <select value={mode} onChange={event => { setMode(event.target.value); setBindingNotice(false); }} disabled={readOnly}>
            <option value="auto">交给 PA</option>
            <option value="question">独立问答（不影响进行中的任务）</option>
            <option value="new">新建委托</option>
            <option value="bound">回复指定委托</option>
            <option value="status">查询任务状态（无需模型）</option>
          </select>
        </label>
        {(mode === "bound" || statusQuery) && <label className="pa-field">目标委托
          <select value={mandateId} onChange={event => { chooseTarget(event.target.value); setBindingNotice(false); }} disabled={readOnly}>
            <option value="">{statusQuery ? "指定任务与派发" : "请选择委托"}</option>
            {mandates.filter(item => statusQuery || item.status === "active").map(item => <option key={item.id} value={item.id}>{item.title}{mandates.some(other => other.id !== item.id && other.title === item.title) && ` · ${item.id}`}</option>)}
          </select>
        </label>}
        {pendingInput && <label className="pa-check" key={pendingInput.id}>
          <input type="checkbox" name="replaceEarlier" value={pendingInput.id} disabled={readOnly} />
          替代本委托尚未处理的要求和引用（默认合并补充）
        </label>}
        {staleBinding && <p role="status" className="muted">委托版本已变化，请重新核对目标。<button type="button" className="quiet" disabled={readOnly} onClick={() => chooseTarget(mandateId)}>选择当前版本</button></p>}
        {bindingNotice && <p role="status">已定位关联委托，请核对目标后再次提交消息。</p>}
        {!statusQuery && referenceInputId && <p className="muted" role="status">
          {referenceInput ? <>已关联此前事件与获准来源，可独立提问或选择委托。<button type="button" className="quiet"
            onClick={() => document.getElementById(`pa-event-${referenceInput.id}`)?.focus()}>查看引用的消息</button></> : "原引用已失效，请重新填写消息。"}
          <button type="button" className="quiet" disabled={readOnly} onClick={() => { setText(""); setReferenceInputId(""); }}>取消关联</button>
        </p>}
        {!statusQuery && <label className="pa-field">消息<textarea ref={composer} value={referenceInputId && !referenceInput ? "" : text} maxLength={16000} disabled={readOnly}
          placeholder="要 PA 帮忙做什么？" rows={4} onChange={event => setText(event.target.value)} /></label>}
        {!mandateQuery && <fieldset disabled={readOnly}>
          <legend>{statusQuery ? "本机查询范围" : "允许发送给模型的材料"}</legend>
          <p className="muted">{statusQuery ? "选择要查询的项目和任务状态，仅在本机读取。" : "当前输入和必要对话用于回答。其他材料请逐项选择。"}</p>
          <div className="pa-grant-options">{targets.map(target => <label className="pa-check" key={target.projectId}>
            <input type="checkbox" checked={allowedProjectIds.includes(target.projectId)} onChange={event => {
              const checked = event.target.checked;
              setProjectIds(previous => checked ? [...previous, target.projectId] : previous.filter(id => id !== target.projectId));
            }} />{target.name}（{target.kind === "assistant" ? "个人助理" : "项目"}）{targets.some(other => other.projectId !== target.projectId && other.name === target.name) && <> · {target.projectId}</>}
          </label>)}</div>
          <label className="pa-check"><input type="checkbox" checked={allowTasks} onChange={event => setAllowTasks(event.target.checked)} />任务列表与执行状态</label>
          <details open={statusQuery || undefined}><summary>指定已有任务或派发引用</summary>
            <label className="pa-field">任务 ID<input value={referenceTask} onChange={event => setReferenceTask(event.target.value)} /></label>
            <label className="pa-field">派发 ID<input value={referenceAssignment} onChange={event => setReferenceAssignment(event.target.value)} /></label>
            <p className="muted">{statusQuery ? "两项均需填写，同时选择该项目和任务状态权限。" : "两项均需填写，同时授权该目标项目和任务状态。正文通过派发结果授权单独选择。"}</p>
          </details>
        </fieldset>}
        <div className="pa-actions"><button type="submit" className="tool-primary" disabled={Boolean(sendDisabled || !statusQuery && referenceInputId && !referenceInput)}>{busy ? "正在提交…" : statusQuery ? "查询状态" : "发送给 PA"}</button>
          {refreshing && <span className="muted" role="status">正在核对最新状态…</span>}
        </div>
      </form>}
    </>}
  </section>;
}
