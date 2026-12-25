import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import X from "lucide-react/icons/x";

const shortTitle = title => {
  const characters = Array.from(title.replace(/\s+/g, " ").trim());
  return characters.length > 40 ? `${characters.slice(0, 39).join("")}…` : characters.join("");
};

const dismissedKey = "windrose-pa-organize-dismissed";
const post = (api, path, body) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
export const decideOrganize = (api, id, decision, expectedVersion) =>
  post(api, `/api/pa/organize/proposals/${encodeURIComponent(id)}/decide`,
    decision === "confirm" ? { decision, expectedVersion } : { decision });
export const organizeExpiredHint = "相关任务已有变化，不能再确认。若 PA 再次建议相同操作，此建议会更新。拒绝后将不再推荐相同操作。";
const name = task => `「${shortTitle(task?.title ?? "") || "未命名任务"}」`;

function readDismissed() {
  try { return new Set(JSON.parse(sessionStorage.getItem(dismissedKey) ?? "[]")); }
  catch { return new Set(); }
}

export function organizeSummary(proposal) {
  if (proposal.kind === "merge") return `把任务${name(proposal.source)}并入任务${name(proposal.target)}`;
  const sessions = proposal.sessions.map(session => `「${session.label}」`).join("、");
  const target = proposal.target.new ? `新任务${proposal.target.new.title ? `「${proposal.target.new.title}」` : ""}` : `任务${name(proposal.target)}`;
  return `把会话${sessions}从任务${name(proposal.source)}移到${target}`;
}

// One PA suggestion with its reason. Confirming runs the regular move with the versions PA saw.
function OrganizeItem({ api, proposal, currentTaskId, taskHref, onFollowTask, onDecided, onError, onDismiss }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const expired = proposal.status === "expired";
  const other = proposal.source.taskId === currentTaskId ? proposal.target : proposal.source;
  async function decide(decision) {
    setBusy(true);
    setError("");
    try {
      const result = await decideOrganize(api, proposal.id, decision, proposal.version);
      onDecided(proposal, result);
    } catch (failure) {
      setError(failure.message || "操作未完成，请重试。");
      setBusy(false);
      onError?.();
    }
  }
  return <li className="pa-organize-item" data-status={proposal.status}>
    <p><strong>PA 建议</strong>{organizeSummary(proposal)}{expired && <span className="muted">（已过期）</span>}</p>
    <p className="muted">{proposal.reason}</p>
    {expired && <p className="muted">{organizeExpiredHint}</p>}
    {error && <p className="notice" role="alert">{error}</p>}
    <div className="pa-organize-actions">
      <button type="button" className="tool-primary" disabled={busy || expired} onClick={() => void decide("confirm")}>确认</button>
      <button type="button" className="quiet" disabled={busy} onClick={() => void decide("reject")}>拒绝</button>
      {other?.taskId && <a className="quiet" href={taskHref(other.taskId)} onClick={event => onFollowTask(event, other.taskId)}>查看</a>}
    </div>
    {onDismiss && <button type="button" className="quiet pa-organize-dismiss" aria-label="关闭此建议" onClick={onDismiss}>
      <X size={14} aria-hidden="true" />
    </button>}
  </li>;
}

// Dismissible suggestions at the top of a task page. Hiding one only hides it in this tab.
export function OrganizeBanner({ api, taskId, version, refresh, taskHref, onFollowTask, onMoved }) {
  const [proposals, setProposals] = useState([]);
  const [dismissed, setDismissed] = useState(readDismissed);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let current = true;
    api(`/api/pa/organize/proposals?taskId=${encodeURIComponent(taskId)}`)
      .then(result => { if (current) setProposals(Array.isArray(result.proposals) ? result.proposals : []); })
      .catch(() => { if (current) setProposals([]); });
    return () => { current = false; };
  }, [api, taskId, version, refresh, reload]);
  const visible = proposals.filter(item => !dismissed.has(item.id));
  if (!visible.length) return null;
  const dismiss = id => setDismissed(current => {
    const next = new Set(current).add(id);
    try { sessionStorage.setItem(dismissedKey, JSON.stringify([...next])); } catch { /* storage unavailable */ }
    return next;
  });
  return <section className="pa-organize-banner" aria-label="PA 整理建议">
    <ul>{visible.map(proposal => <OrganizeItem key={proposal.id} api={api} proposal={proposal} currentTaskId={taskId}
      taskHref={taskHref} onFollowTask={onFollowTask} onDismiss={() => dismiss(proposal.id)}
      onError={() => setReload(value => value + 1)}
      onDecided={(item, result) => {
        setProposals(current => current.filter(entry => entry.id !== item.id));
        if (result.receipt) onMoved(item, result.receipt);
      }} />)}</ul>
  </section>;
}

// Opened from the project menu: runs PA organizing for the project now, then lists its pending suggestions.
export function OrganizeDialog({ api, projectId, projectName, taskHref, onFollowTask, onMoved, onClose }) {
  const dialog = useRef(null);
  const mounted = useRef(true);
  const titleId = useId();
  const [view, setView] = useState({ status: "running" });
  useLayoutEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  function refreshProposals() {
    api(`/api/pa/organize/proposals?projectId=${encodeURIComponent(projectId)}`)
      .then(result => { if (mounted.current) setView(state => ({ ...state, proposals: result.proposals ?? [] })); })
      .catch(() => {});
  }
  useEffect(() => {
    let current = true;
    post(api, "/api/pa/organize/run", { projectId })
      .then(result => { if (current) setView({ status: result.status, proposals: result.proposals ?? [] }); })
      .catch(error => {
        if (!current) return;
        setView({ status: "error", message: error.message || "整理未完成，请稍后重试。" });
        api(`/api/pa/organize/proposals?projectId=${encodeURIComponent(projectId)}`)
          .then(result => { if (current) setView(state => ({ ...state, proposals: result.proposals ?? [] })); }).catch(() => {});
      });
    return () => { current = false; };
  }, [api, projectId]);
  const proposals = view.proposals ?? [];
  return <dialog ref={dialog} className="task-history pa-organize-dialog" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <header className="task-history-header">
      <h2 id={titleId}>PA 整理「{projectName}」</h2>
      <button type="button" className="quiet" onClick={onClose}>关闭</button>
    </header>
    <div className="task-history-results">
      {view.status === "running" && <p role="status">PA 正在整理此项目…</p>}
      {view.status === "unchanged" && <p role="status" className="muted">自上次整理后没有任务变化，未重新请求模型。</p>}
      {view.status === "empty" && <p role="status" className="muted">最近 14 天没有可以整理的会话。</p>}
      {view.status === "error" && <p className="notice" role="alert">{view.message}</p>}
      {view.status !== "running" && (proposals.length ? <ul aria-label="待处理的整理建议">
        {proposals.map(proposal => <OrganizeItem key={proposal.id} api={api} proposal={proposal} taskHref={taskHref}
          onFollowTask={(event, taskId) => { onClose(); onFollowTask(event, taskId); }}
          onError={refreshProposals}
          onDecided={(item, result) => {
            setView(state => ({ ...state, proposals: state.proposals.filter(entry => entry.id !== item.id) }));
            if (result.receipt) onMoved(item, result.receipt);
          }} />)}
      </ul> : view.status !== "error" && <p role="status">暂无待处理的整理建议。</p>)}
    </div>
  </dialog>;
}
