import React, { useEffect, useRef, useState } from "react";
import { statusNames } from "../task-status.js";
import { TaskHistory } from "../task-history.jsx";

const mandateStatus = {
  pending: "待确认", active: "进行中", needs_user: "需要你", paused: "已暂停",
  completed: "已完成", stopped: "已停止",
};
const verdictStatus = { pass: "通过", fail: "未通过", missing: "缺少证据" };
const inFlightStates = new Set(["starting", "running", "needs_check"]);

export function mandateStatusLabel(status) {
  return mandateStatus[status] ?? status;
}

export function mandatePhase(status) {
  if (status === "pending" || status === "needs_user") return "attention";
  if (status === "active") return "running";
  return status === "completed" ? "done" : "stopped";
}

function TaskLink({ item, taskHref, onFollowTask, children }) {
  const anchor = item.resultId ? `result-${item.resultId}` : item.assignmentId ? `assignment-${item.assignmentId}` : "";
  return <a href={taskHref(item.taskId, anchor)} onClick={event => onFollowTask(event, item.taskId, false, anchor)}>{children}</a>;
}

function TargetTurns({ target, fallbackTitle, api, onChange, onRemove, disabled }) {
  const [task, setTask] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    setTask(null);
    setError("");
    api(`/api/tasks/${encodeURIComponent(target.taskId)}?view=compact&bodies=none`, { signal: abort.signal }).then(
      value => { if (!abort.signal.aborted) setTask(value); },
      failure => { if (!abort.signal.aborted) setError(failure.message || "暂时读不到任务"); },
    );
    return () => abort.abort();
  }, [api, target.taskId]);
  const options = [];
  const seen = new Set();
  for (const turn of (task?.assignments ?? []).toReversed()) {
    if (turn.review || turn.cancelledAt || turn.settlementKind === "moved_to_append") continue;
    const key = turn.conversationKey;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    options.push(turn);
  }
  const previous = task?.assignments?.find(turn => turn.assignmentId === target.assignmentId);
  const selected = options.find(turn => turn.conversationKey === previous?.conversationKey)?.assignmentId;
  const title = task?.title || fallbackTitle || target.taskId;
  function choose(value) {
    const turn = options.find(item => item.assignmentId === value);
    if (turn) onChange({ taskId: target.taskId, assignmentId: turn.assignmentId, ...(turn.sessionId ? { sessionId: turn.sessionId } : {}) });
  }
  return <li className="pa-mandate-target">
    <label>{title}
      <select aria-label={`${title}的续接会话`} value={selected ?? (target.assignmentId ? "saved" : "")}
        disabled={disabled || !task} onChange={event => choose(event.target.value)}>
        {target.assignmentId && !selected && <option value="saved" disabled>
          {target.sessionId ?? target.assignmentId}
        </option>}
        {!target.assignmentId && <option value="" disabled>默认续接最新一轮</option>}
        {options.map(turn => <option key={turn.assignmentId} value={turn.assignmentId}>
          第 {turn.turn} 轮 · {turn.toolId}{turn.sessionId ? ` · ${turn.sessionId}` : ""}
        </option>)}
      </select>
    </label>
    <button type="button" className="quiet" aria-label={`移除目标任务 ${title}`} onClick={onRemove} disabled={disabled}>移除</button>
    {error && <small className="pa-warn" role="status">{error}</small>}
  </li>;
}

/** The task with its latest resumable turn, if it has one. */
async function readTarget(request, taskId, signal) {
  const detail = await request(`/api/tasks/${encodeURIComponent(taskId)}?view=compact&bodies=none`, { signal });
  const turn = detail.assignments?.findLast(item => !item.review && item.conversationKey && !item.cancelledAt && item.settlementKind !== "moved_to_append");
  return { taskId, ...(turn ? { assignmentId: turn.assignmentId, ...(turn.sessionId ? { sessionId: turn.sessionId } : {}) } : {}) };
}

function MandateEditor({ mandate, data, tools, taskHistory, disabled, onSubmit, onCancel }) {
  const [card, setCard] = useState(() => ({
    ...mandate.card, goal: mandate.card.goal ?? "", criteria: mandate.card.criteria ?? [],
    rounds: mandate.card.rounds ?? 3, targets: mandate.card.targets ?? [],
  }));
  const [criteriaText, setCriteriaText] = useState(card.criteria.join("\n"));
  const [taskPickerOpen, setTaskPickerOpen] = useState(false);
  const [taskTitles, setTaskTitles] = useState({});
  const controller = useRef(null);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => () => controller.current?.abort(), []);
  const setField = (key, value) => setCard(current => ({ ...current, [key]: value }));
  const toolModes = data.tools?.find(tool => tool.id === card.tool)?.modes ?? [];
  const toolsById = tools ?? [];
  const criteria = criteriaText.split("\n").map(line => line.trim()).filter(Boolean);
  const rounds = Number(card.rounds);
  const valid = Boolean(card.goal.trim() && criteria.length >= 1 && criteria.length <= 10 && card.projectId && card.tool &&
    card.rounds !== "" && Number.isInteger(rounds) && rounds >= (mandate.used ?? 0) && rounds <= 10 &&
    (rounds > 0 || card.targets.length > 0));
  function submit(event) {
    event.preventDefault();
    if (!valid || disabled || picking) return;
    void onSubmit({ ...card, goal: card.goal.trim(), criteria, rounds,
      mode: card.mode || undefined, modelId: card.modelId?.trim() || undefined,
      reasoningEffort: card.reasoningEffort?.trim() || undefined });
  }
  async function addTarget(task) {
    if (task.projectId !== card.projectId) {
      setError("只能添加与执行范围同一项目的任务。");
      return;
    }
    if (card.targets.some(target => target.taskId === task.taskId)) return;
    setTaskTitles(current => ({ ...current, [task.taskId]: task.title || task.objective }));
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setPicking(true);
    setError("");
    try {
      const target = await readTarget(taskHistory.request, task.taskId, abort.signal);
      if (abort.signal.aborted) return;
      setCard(value => {
        if (value.projectId !== task.projectId || value.targets.some(item => item.taskId === task.taskId)) return value;
        return { ...value, targets: [...value.targets, target] };
      });
    } catch (failure) {
      if (!abort.signal.aborted) setError(failure.message || "暂时读不到任务");
    }
    if (!abort.signal.aborted) setPicking(false);
  }
  return <>
    <form className="pa-edit pa-mandate-edit" onSubmit={submit}>
      <label>目标<textarea required rows={3} value={card.goal} disabled={disabled}
        onChange={event => setField("goal", event.target.value)} /></label>
      <label>验收条件（每行一条）<textarea required rows={4} value={criteriaText} disabled={disabled}
        onChange={event => setCriteriaText(event.target.value)} /></label>
      <div className="pa-edit-row">
        <label>项目<select value={card.projectId ?? ""} disabled={disabled || card.targets.length > 0}
          onChange={event => setField("projectId", event.target.value)}>
          <option value="">选择项目</option>
          {(data.targets ?? []).map(target => <option key={target.projectId} value={target.projectId}>{target.name}</option>)}
        </select></label>
        <label>执行工具<select value={card.tool ?? ""} disabled={disabled} onChange={event => {
          const tool = event.target.value;
          setCard(current => ({ ...current, tool, mode: undefined, modelId: undefined, reasoningEffort: undefined }));
        }}>
          <option value="">选择工具</option>
          {(data.tools ?? []).map(tool => <option key={tool.id} value={tool.id}>
            {toolsById.find(item => item.id === tool.id)?.name ?? tool.id}</option>)}
        </select></label>
        <label>权限模式<select value={card.mode ?? ""} disabled={disabled} onChange={event => setField("mode", event.target.value)}>
          <option value="">默认</option>
          {card.mode && !toolModes.includes(card.mode) && <option value={card.mode} disabled>{card.mode}</option>}
          {toolModes.map(mode => <option key={mode} value={mode}>{mode}</option>)}
        </select></label>
        <label>执行模型<input value={card.modelId ?? ""} placeholder="默认模型" disabled={disabled}
          onChange={event => setField("modelId", event.target.value)} /></label>
        <label>推理强度<input value={card.reasoningEffort ?? ""} placeholder="默认强度" disabled={disabled}
          onChange={event => setField("reasoningEffort", event.target.value)} /></label>
        <label>自动派发轮数<input type="number" min={mandate.used ?? 0} max={10} step={1} value={card.rounds} disabled={disabled}
          onChange={event => setField("rounds", event.target.value)} /></label>
      </div>
      <ul className="pa-mandate-targets">
        {card.targets.map(target => <TargetTurns key={target.taskId} target={target} api={taskHistory.request}
          fallbackTitle={taskTitles[target.taskId]} disabled={disabled}
          onChange={next => setCard(current => ({ ...current, targets: current.targets.map(t => t.taskId === target.taskId ? next : t) }))}
          onRemove={() => setCard(current => ({ ...current, targets: current.targets.filter(t => t.taskId !== target.taskId) }))} />)}
      </ul>
      {!card.targets.length && <p className="pa-hint">确认后新建任务和会话。</p>}
      {card.targets.length > 0 && <p className="pa-hint">若所选会话无法续接，会在同一任务中新开会话。</p>}
      {error && <p className="pa-warn" role="alert">{error}</p>}
      <div className="pa-actions">
        <button type="button" className="quiet" disabled={disabled || picking || !card.projectId}
          onClick={() => setTaskPickerOpen(true)}>{picking ? "正在读取任务…" : "添加已有任务"}</button>
        <button type="submit" className="tool-primary" disabled={disabled || picking || !valid}>确认委托</button>
        <button type="button" className="quiet" onClick={onCancel}>返回委托卡</button>
      </div>
    </form>
    {taskPickerOpen && <TaskHistory open {...taskHistory} initialProjectId={card.projectId}
      onClose={() => setTaskPickerOpen(false)} onPickTask={addTarget} title="选择委托任务" />}
  </>;
}

export function MandateCard({ mandate, data, tools, tasks, taskHistory, disabled, control, taskHref, onFollowTask, onReply }) {
  const { card, status } = mandate;
  const [editing, setEditing] = useState(false);
  const [answer, setAnswer] = useState("");
  const [acting, setActing] = useState(null);
  const [stoppable, setStoppable] = useState([]);
  const ended = status === "stopped" || status === "completed";
  const unanswered = Boolean(mandate.question && !mandate.answer);
  const edit = () => {
    if (status === "pending") setEditing(true);
    else void control(mandate, "edit", {}, () => setEditing(true));
  };
  const rounds = card?.rounds ?? 0;
  const used = mandate.used ?? 0;
  const links = mandate.links ?? [];
  const running = links.filter(link => inFlightStates.has(link.state));
  const titles = new Map(tasks.map(task => [task.taskId, task.title || task.objective]));
  const taskLabel = item => item.taskTitle || titles.get(item.taskId) ||
    links.find(link => link.taskId === item.taskId)?.taskTitle || item.taskId;
  const operation = (name, fields, callback) => control(mandate, name, fields, callback);
  return <article className="pa-dispatch pa-mandate" aria-label="委托详情" id={`pa-mandate-${mandate.id}`} tabIndex={-1}>
    <header>
      <h3>{mandate.title}</h3>
      <span className="pa-phase" data-phase={mandatePhase(status)}>{mandateStatusLabel(status)}</span>
    </header>
    {card && editing ? <MandateEditor {...{ mandate, data, tools, taskHistory }} disabled={disabled || status !== "pending"}
      onSubmit={next => operation("confirm", { card: next }, () => setEditing(false))} onCancel={() => setEditing(false)} />
      : card && <div className="pa-mandate-scope">
        {card.goal && card.goal !== mandate.title && <p>{card.goal}</p>}
        <div className="pa-tags">
          <span>{data.targets?.find(item => item.projectId === card.projectId)?.name ?? card.projectId}</span>
          <span>{tools.find(item => item.id === card.tool)?.name ?? card.tool}</span>
          <span>{card.mode || "默认权限"}</span>
          <span>{card.modelId || "默认模型"}{card.reasoningEffort ? ` · ${card.reasoningEffort}` : ""}</span>
        </div>
        <p>{rounds ? `已用 ${used} 轮，剩余 ${Math.max(0, rounds - used)} 轮` : "仅跟进和验收"}</p>
        {status === "pending" && <p>确认后，PA 可在此范围内自动派发最多 {rounds} 轮，无需逐次确认。</p>}
        {card.targets?.length > 0 ? <ul className="pa-mandate-targets">
          {card.targets.map(target => <li key={target.taskId}>
            <TaskLink item={target} {...{ taskHref, onFollowTask }}>{taskLabel(target)}</TaskLink>
            <small>{target.sessionId ? `续接会话 ${target.sessionId}` : target.assignmentId ? "续接所选轮次的会话" : "新建会话"}</small>
          </li>)}
        </ul> : status === "pending" && <p>新建任务和会话。</p>}
        {status === "pending" && card.targets?.length > 0 && <p className="pa-hint">若所选会话无法续接，会在同一任务中新开会话。</p>}
      </div>}
    {card?.criteria?.length > 0 && !editing && <section aria-label="验收条件" className="pa-mandate-criteria">
      <h4>验收条件{mandate.verdicts?.length > 0 && <small> · 依据答复</small>}</h4>
      <ol>{card.criteria.map((criterion, index) => {
        const verdict = mandate.verdicts?.find(item => item.criterion === criterion);
        const link = verdict?.assignmentId && links.find(item => item.assignmentId === verdict.assignmentId);
        return <li key={index}>
          <span>{criterion}</span>
          {verdict && <small>{verdictStatus[verdict.status] ?? verdict.status}</small>}
          {verdict?.quote && <blockquote>{verdict.quote}</blockquote>}
          {link && <TaskLink item={link} {...{ taskHref, onFollowTask }}>查看原文</TaskLink>}
        </li>;
      })}</ol>
    </section>}
    {mandate.reason && <p className="pa-hint" role="status">{mandate.reason}</p>}
    {mandate.waitingFor && <p className="pa-hint" role="status">等待目录释放 · <TaskLink item={{ taskId: mandate.waitingFor }}
      {...{ taskHref, onFollowTask }}>{titles.get(mandate.waitingFor) ?? "查看占用任务"}</TaskLink></p>}
    {status === "needs_user" && unanswered && <form className="pa-edit" onSubmit={event => {
      event.preventDefault();
      if (answer.trim() && !disabled) void operation("answer", { answer: answer.trim() }, () => setAnswer(""));
    }}>
      <p>{mandate.question}</p>
      <label>回答委托问题<textarea rows={2} value={answer} disabled={disabled} onChange={event => setAnswer(event.target.value)} /></label>
      <button type="submit" className="tool-primary" disabled={disabled || !answer.trim()}>提交回答</button>
    </form>}
    {!editing && <div className="pa-actions">
      {status === "pending" && card && <button type="button" className="tool-primary" disabled={disabled}
        onClick={() => void operation("confirm", { card })}>确认委托</button>}
      {!ended && card && <button type="button" className="quiet" disabled={disabled} onClick={edit}>修改委托</button>}
      {(status === "active" || status === "needs_user") && <button type="button" className="quiet" disabled={disabled}
        onClick={() => void operation("pause")}>暂停</button>}
      {status === "paused" && <button type="button" className="tool-primary" disabled={disabled}
        onClick={() => void operation("resume")}>恢复</button>}
      {status === "needs_user" && !unanswered && <button type="button" className="quiet" disabled={disabled}
        onClick={() => void operation("retry")}>重试验收</button>}
      {status === "needs_user" && <button type="button" className="quiet" disabled={disabled}
        onClick={() => void operation("complete")}>标为完成</button>}
      {!ended && <>
        <button type="button" className="quiet" disabled={disabled} onClick={onReply}>回复委托</button>
        <button type="button" className="quiet" disabled={disabled} onClick={() => setActing("stop")}>停止</button>
      </>}
      {ended && <button type="button" className="quiet" disabled={disabled} onClick={() => setActing("clear")}>清除对话</button>}
    </div>}
    {acting && <div className="pa-danger">
      <p>{acting === "stop" ? "确认停止委托？已在运行的任务可单独停止。" : "确认清除此委托的对话正文？原任务及其结果会保留。"}</p>
      <div className="pa-actions">
        <button type="button" disabled={disabled} onClick={() => void operation(acting, {}, () => {
          if (acting === "stop" && running.length) setStoppable(running);
          setActing(null);
        })}>{acting === "stop" ? "确认停止委托" : "确认清除对话"}</button>
        <button type="button" className="quiet" onClick={() => setActing(null)}>取消</button>
      </div>
    </div>}
    {stoppable.length > 0 && <section aria-label="正在运行的派发">
      <p>还要停止运行中的派发？可以打开原任务操作。</p>
      <ul>{stoppable.map(link => <li key={link.assignmentId}>
        <TaskLink item={{ taskId: link.taskId, assignmentId: link.assignmentId }} {...{ taskHref, onFollowTask }}>{taskLabel(link)}</TaskLink>
      </li>)}</ul>
    </section>}
    {links.length > 0 && <details className="pa-more">
      <summary>委托轮次 · {links.length}</summary>
      <ul>{links.map(link => <li key={link.assignmentId}>
        <TaskLink item={link} {...{ taskHref, onFollowTask }}>{taskLabel(link)}</TaskLink>
        <small>{link.state ? ` · ${statusNames[link.state] ?? link.state}` : ""}</small>
        {link.instruction && <p>{link.instruction}</p>}
      </li>)}</ul>
    </details>}
  </article>;
}
