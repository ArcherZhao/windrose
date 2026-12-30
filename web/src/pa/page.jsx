import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import Settings2 from "lucide-react/icons/settings-2";
import X from "lucide-react/icons/x";
import { InlineNotice } from "../components/ui/inline-notice.jsx";
import { statusNames } from "../task-status.js";
import { TaskHistory } from "../task-history.jsx";
import { Composer } from "./composer.jsx";
import { taskOperationAssignmentId } from "./dispatch-card.jsx";
import { mergeEvents } from "./events.js";
import { MandateCard } from "./mandate-card.jsx";
import { needsYouCount, Rail } from "./rail.jsx";
import { Settings } from "./settings.jsx";
import { Timeline, timelineItems } from "./timeline.jsx";
import "./pa.css";

async function settle(request) {
  try { return { ok: true, data: await request }; }
  catch (error) { return { ok: false, error }; }
}

const narrowQuery = typeof window === "undefined" ? null : window.matchMedia("(max-width: 960px)");
function subscribeNarrow(callback) {
  narrowQuery?.addEventListener("change", callback);
  return () => narrowQuery?.removeEventListener("change", callback);
}

function mandateFromLocation() {
  return new URLSearchParams(location.search).get("mandate");
}

export function PersonalAgent({ client, api, workstationUuid, targetLabel, tools, tasks = [], projects, projectNames, toolNames, taskHref, onFollowTask,
  historyQueue, workstationKey, localRelay,
  onOrganizeMoved, organizeRefresh = 0, disabled = false }) {
  const [data, setData] = useState(null);
  const [readError, setReadError] = useState("");
  const [writeError, setWriteError] = useState("");
  const [hint, setHint] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [uncertain, setUncertain] = useState(null);
  const [recipientNotice, setRecipientNotice] = useState(false);
  const [text, setText] = useState("");
  const [focusId, setFocusId] = useState(mandateFromLocation);
  const [replyId, setReplyId] = useState(null);
  const [quoteId, setQuoteId] = useState(null);
  const [taskRef, setTaskRef] = useState(null);
  const [receipt, setReceipt] = useState(null);
  const [searchQuery, setSearchQuery] = useState(null);
  const [selecting, setSelecting] = useState(null);
  const taskRequest = useRef(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [railOpen, setRailOpen] = useState(false);
  const activeRecipient = useRef(null);
  const wake = useRef(null);
  const inFlight = useRef(false);
  const readEpoch = useRef(0);
  const olderRequest = useRef(false);
  const mounted = useRef(false);
  const lastOrganizeRefresh = useRef(organizeRefresh);
  const inputRef = useRef(null);
  const endRef = useRef(null);
  const narrow = useSyncExternalStore(subscribeNarrow, () => narrowQuery?.matches ?? false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; taskRequest.current?.abort(); };
  }, []);
  useEffect(() => {
    const events = ["popstate", "windrose-route", "windrose-launch"];
    const focusRoute = () => {
      setFocusId(mandateFromLocation());
      setReplyId(null);
      setRailOpen(false);
    };
    for (const event of events) window.addEventListener(event, focusRoute);
    return () => { for (const event of events) window.removeEventListener(event, focusRoute); };
  }, []);
  useEffect(() => {
    if (organizeRefresh === lastOrganizeRefresh.current) return;
    lastOrganizeRefresh.current = organizeRefresh;
    wake.current?.();
  }, [organizeRefresh]);
  useEffect(() => {
    let current = null;
    olderRequest.current = false;
    setLoadingOlder(false);
    setData(null);
    if (disabled) return;
    return client.pollWhileVisible(async (_, signal) => {
      const epoch = readEpoch.current;
      const params = new URLSearchParams({ window: "1" });
      if (current?.snapshot) {
        params.set("snapshot", current.snapshot);
        if (olderRequest.current) params.set("older", "1");
      }
      const result = await settle(api("/api/pa/events?" + params, { signal }).then(response => mergeEvents(current, response)));
      if (signal.aborted || epoch !== readEpoch.current || inFlight.current) return 2500;
      if (olderRequest.current) {
        olderRequest.current = false;
        setLoadingOlder(false);
      }
      if (result.ok && result.data === current) return 2500;
      if (result.ok) {
        const { recipient } = result.data;
        if (result.data.enabled && (typeof recipient !== "string" || !/^[a-f0-9]{64}$/.test(recipient))) {
          current = null;
          setData(null);
          setReadError("无法核实 PA 材料接收方，请更新工作机后重试。");
        } else {
          if (activeRecipient.current && recipient && recipient !== activeRecipient.current) {
            // Choices made for the previous recipient never carry over.
            setRecipientNotice(true);
            setQuoteId(null); setTaskRef(null); setUncertain(null); setReceipt(null); setReplyId(null);
            taskRequest.current?.abort();
            setSelecting(null); setSearchQuery(null);
          }
          if (recipient) activeRecipient.current = recipient;
          current = result.data;
          setData(current);
          setReadError("");
        }
      } else {
        current = null;
        setData(null);
        setReadError(result.error?.fromApi ? result.error.message : "暂时无法读取 PA。");
      }
      return 2500;
    }, wake);
  }, [client, api, disabled, workstationUuid]);

  function loadOlder() {
    if (!data?.hasOlder || loadingOlder || busy) return;
    olderRequest.current = true;
    setLoadingOlder(true);
    readEpoch.current++;
    wake.current?.();
  }

  async function post(command, onSuccess) {
    if (command.recovery && client.workstation.instanceId) return;
    if (disabled || inFlight.current || (!command.recovery && command.body.recipient !== activeRecipient.current)) return;
    const release = client.beginWrite();
    if (!release) { setWriteError("请等待当前提交结束。"); return; }
    inFlight.current = true;
    readEpoch.current++;
    setWriteError("");
    setHint("");
    setReceipt(null);
    setBusy(true);
    const result = await settle(api(command.path, {
      method: "POST", headers: { "Content-Type": "application/json",
        ...(command.recovery ? { "Idempotency-Key": command.recovery } : {}),
      }, body: JSON.stringify(command.body),
    }));
    if (mounted.current) {
      if (result.ok) {
        setUncertain(null);
        if (command.path.endsWith("/decision") && command.body.decision === "confirm" &&
            result.data?.taskId && result.data.assignmentId) {
          setReceipt({ taskId: result.data.taskId, assignmentId: result.data.assignmentId,
            operation: result.data.operation, warning: result.data.warning,
            outcome: result.data.outcome, runningAssignmentId: result.data.runningAssignmentId });
        }
        onSuccess?.(result.data);
      } else if (result.error.fromApi && result.error.status < 500) {
        setWriteError(result.error.message);
        setUncertain(null);
      } else {
        setWriteError("没有收到明确回执。可以重试同一个请求，或刷新后核对。");
        setUncertain({ command, onSuccess });
      }
    }
    inFlight.current = false;
    release();
    if (mounted.current) {
      setBusy(false);
      wake.current?.();
    }
    return result.ok;
  }

  function write(path, body, onSuccess) {
    if (uncertain || busy || !data?.recipient) return;
    // Bind the command to the recipient rendered for this user, not a fresh lookup.
    return post({ path, body: { ...body, recipient: data.recipient, requestId: crypto.randomUUID() } }, onSuccess);
  }

  const mandates = data?.mandates ?? [];
  const events = data?.events ?? [];
  const readOnly = disabled || !data?.enabled || busy || Boolean(uncertain);
  const focus = mandates.find(m => m.id === focusId);
  const reply = mandates.find(m => m.id === replyId && !["stopped", "completed"].includes(m.status));
  const quote = events.find(event => event.id === quoteId && event.text && ["done", "consumed"].includes(event.status));
  const missingQuote = Boolean(quoteId && !quote);
  const items = data ? timelineItems(events, data.actions ?? [], focus?.id, mandates) : [];
  const needsYou = data ? needsYouCount(data) : 0;
  const receiptAction = receipt?.operation === "append" ? data?.actions?.find(action =>
    action.payload.operation === "append" && action.assignmentId === receipt?.assignmentId) : null;
  const receiptAssignmentId = taskOperationAssignmentId({
    ...receipt, outcome: receiptAction?.outcome ?? receipt?.outcome,
    runningAssignmentId: receiptAction?.runningAssignmentId ?? receipt?.runningAssignmentId,
  });
  const receiptWarning = receipt?.warning && !items.some(item =>
    item.kind === "action" && item.action.assignmentId === receipt?.assignmentId && item.action.warning)
    ? receipt.warning : null;
  const lastItem = items.at(-1)?.key;
  const mandateRef = useRef(null);
  useEffect(() => {
    if (!focusId) endRef.current?.scrollIntoView({ block: "end" });
  }, [lastItem, focusId]);
  useEffect(() => {
    if (focusId) mandateRef.current?.scrollIntoView({ block: "start" });
  }, [focus?.id]);

  function focusMandate(id) {
    if (id !== focusId) setReplyId(null);
    setFocusId(id);
    setRailOpen(false);
  }
  function replyToMandate(id) {
    setReplyId(id);
    inputRef.current?.focus();
  }
  function control(mandate, operation, fields, onSuccess) {
    return write(`/api/pa/mandates/${encodeURIComponent(mandate.id)}/control`, {
      revision: mandate.revision, operation, ...fields,
    }, onSuccess);
  }
  async function pickTask(task) {
    taskRequest.current?.abort();
    const controller = new AbortController();
    taskRequest.current = controller;
    const title = task.title || task.objective || "任务";
    setSelecting({ taskId: task.taskId, title });
    const result = await settle(api(`/api/tasks/${encodeURIComponent(task.taskId)}?view=compact&bodies=none`, { signal: controller.signal }));
    if (controller.signal.aborted) return;
    if (!result.ok) {
      setSelecting({ taskId: task.taskId, title, error: result.error?.message || "无法读取任务轮次" });
      return;
    }
    const turns = (result.data.assignments ?? []).filter(item => item.settlementKind !== "moved_to_append" && !item.cancelledAt).reverse();
    setSelecting({ taskId: task.taskId, title, turns, error: !turns.length && "任务没有可引用的轮次" });
  }
  function pickTurn(assignmentId) {
    const turn = selecting?.turns?.find(item => item.assignmentId === assignmentId);
    if (!turn) return;
    setTaskRef({ taskId: selecting?.taskId, assignmentId, title: selecting?.title, turn: turn.turn });
    setSelecting(null);
    inputRef.current?.focus();
  }
  function cancelSelection() {
    taskRequest.current?.abort();
    setSelecting(null);
    inputRef.current?.focus();
  }
  function quoteEvent(event) {
    setQuoteId(event.id);
    inputRef.current?.focus();
  }
  function retry(event) {
    void write("/api/pa/inputs", { retryId: event.id });
  }
  function cancel(event) {
    void write("/api/pa/inputs", { cancelId: event.id });
  }
  function send() {
    if (readOnly || !data.ready || !text.trim() || missingQuote || selecting || (replyId && !reply)) return;
    void write("/api/pa/inputs", {
      text: text.trim(),
      ...(quote ? { quoteId: quote.id } : {}),
      ...(reply ? { mandateId: reply.id } : {}),
      ...(taskRef ? { reference: { taskId: taskRef.taskId, assignmentId: taskRef.assignmentId } } : {}),
    }, () => {
      setText(""); setQuoteId(null); setTaskRef(null);
    });
  }
  async function clearChat() {
    const ok = await write("/api/pa/chat/clear", {}, result => {
      setHint(result.kept ? `已清除闲聊。${result.kept} 条消息仍被进行中的工作引用，暂时保留。` : "已清除闲聊记录。");
    });
    if (ok) setSettingsOpen(false);
  }
  function onOrganizeDecided(proposal, result) {
    if (!mounted.current) return;
    readEpoch.current++;
    setData(current => current ? {
      ...current,
      organizeProposals: (current.organizeProposals ?? []).filter(item => item.id !== proposal.id),
    } : current);
    // Confirming notifies the parent, whose organizeRefresh increment wakes polling once; rejecting wakes directly.
    if (result.receipt && onOrganizeMoved) onOrganizeMoved(proposal, result.receipt);
    else wake.current?.();
  }
  function onOrganizeError() {
    if (mounted.current) wake.current?.();
  }

  const taskHistory = { request: api, historyQueue, workstationKey, workstationUuid, localRelay, projects, projectNames, toolNames, statusNames, taskHref };

  if (!data) return <section className="pa-shell" aria-label="个人助理对话">
    <div className="pa-main">
      {readError ? <InlineNotice>{readError}</InlineNotice> : <p className="muted" role="status">正在读取 PA…</p>}
    </div>
  </section>;

  return <section className="pa-shell" aria-label="个人助理对话">
    <div className="pa-main">
      <header className="pa-head">
        <div className="pa-title"><h2>PA</h2>{data.model && <span className="muted">{data.model}</span>}</div>
        <div className="pa-head-actions">
          <button type="button" className="quiet pa-rail-open" onClick={() => setRailOpen(true)}>
            跟进{needsYou > 0 && <span className="pa-count" data-alert="true">{needsYou}</span>}</button>
          {data.enabled && <button type="button" className="quiet" aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen(value => !value)}><Settings2 size={16} aria-hidden="true" /> 设置</button>}
        </div>
      </header>
      {readError && <InlineNotice>{readError}</InlineNotice>}
      {!data.enabled && (data.blocked?.length
        ? <InlineNotice>仍有未结束的 PA 派发。请处理这些派发后重启工作机服务：{data.blocked.join("、")}</InlineNotice>
        : <InlineNotice tone="info">当前工作机已关闭 PA。已删除任务的目录占用仍可在右侧核对。</InlineNotice>)}
      {data.enabled && !data.ready && <InlineNotice>模型配置或凭据尚未就绪。</InlineNotice>}
      {recipientNotice && <div className="pa-banner">
        <span>PA 使用的模型已更换为 {data.model ?? "新模型"}。新消息和所需的对话上下文会发给新模型。</span>
        <button type="button" className="quiet" onClick={() => setRecipientNotice(false)}>知道了</button>
      </div>}
      {settingsOpen && data.enabled && <Settings data={data} disabled={readOnly}
        onClose={() => setSettingsOpen(false)} onClearChat={() => void clearChat()} />}
      {focusId && <div className="pa-filter" ref={mandateRef}>
        <span>{focus ? "委托" : "委托不可用"}</span>
        <button type="button" className="quiet" onClick={() => focusMandate(null)}>显示全部</button>
      </div>}
      {focus && <MandateCard key={focus.id} mandate={focus} {...{ data, tools, tasks, taskHistory, control, taskHref, onFollowTask }}
        disabled={readOnly} onReply={() => replyToMandate(focus?.id)} />}
      {data.hasOlder && <button type="button" className="quiet" onClick={loadOlder} disabled={loadingOlder || busy}>
        {loadingOlder ? "正在加载…" : "加载更早的消息"}</button>}
      <Timeline {...{ data, items, tools, targetLabel, taskHref, onFollowTask, write }} disabled={readOnly} onFocusMandate={focusMandate}
        onQuote={quoteEvent} onRetry={retry} onCancel={cancel} />
      <div ref={endRef} />
      {data.enabled && <div className="pa-dock">
        {(writeError || hint) && <div className="pa-error" role="status">
          {writeError ? <InlineNotice>{writeError}</InlineNotice> : <p className="pa-hint">{hint}</p>}
          {uncertain && <div className="pa-actions">
            <button type="button" disabled={busy || disabled} onClick={() => void post(uncertain.command, uncertain.onSuccess)}>重试原请求</button>
            <button type="button" className="quiet" disabled={busy} onClick={() => { setUncertain(null); setWriteError(""); }}>结束核对</button>
          </div>}
        </div>}
        {receipt && <div className="pa-receipt" role="status" aria-label={receipt.operation ? "已受理操作回执" : "已受理派发回执"}>
          <p>{receipt.operation ? ({
            continue: "已受理续聊", append: "已受理追加", cancel: "取消排队已提交", stop: "停止请求已提交",
          })[receipt.operation] : "已受理派发"}</p>
          {receiptWarning && <p className="pa-warn">{receiptWarning}</p>}
          <a href={taskHref(receipt.taskId, `assignment-${receiptAssignmentId}`)}
            onClick={event => onFollowTask(event, receipt.taskId, false, `assignment-${receiptAssignmentId}`)}>查看派发</a>
          <button type="button" className="quiet pa-receipt-close" aria-label="关闭回执" onClick={() => setReceipt(null)}>
            <X size={14} aria-hidden="true" /></button>
        </div>}
        {replyId && !reply && <div className="pa-hint" role="status">
          该委托已不可回复。
          <button type="button" className="pa-link" onClick={() => setReplyId(null)}>移除回复</button>
        </div>}
        {missingQuote && <div className="pa-hint" role="status">
          引用消息暂不可用。请{data.hasOlder ? "加载更早的消息或" : ""}移除引用后再发送。
          <button type="button" className="pa-link" onClick={() => setQuoteId(null)}>移除引用</button>
        </div>}
        <Composer {...{ inputRef, text, setText, taskRef, tasks, projectNames, busy, selecting }} onPickTask={pickTask}
          onSearchTasks={setSearchQuery} onPickTurn={pickTurn} onCancelSelection={cancelSelection}
          onClearTask={() => setTaskRef(null)} reply={reply} onClearReply={() => setReplyId(null)} quote={quote} onClearQuote={() => setQuoteId(null)}
          sendBlocked={missingQuote || Boolean(selecting) || Boolean(replyId && !reply)} disabled={readOnly || !data.ready} onSend={send} />
      </div>}
    </div>
    {searchQuery !== null && <TaskHistory open initialQuery={searchQuery} onClose={() => setSearchQuery(null)}
      {...taskHistory}
      title="引用任务" onPickTask={pickTask} />}
    {(() => {
      // On narrow screens the rail is a drawer. Portal it so workspace
      // containment cannot become its containing block.
      const rail = <aside className={railOpen ? "pa-rail is-open" : "pa-rail"} aria-label="跟进">
      <button type="button" className="quiet pa-rail-close" onClick={() => setRailOpen(false)} aria-label="关闭跟进栏">
        <X size={16} aria-hidden="true" /></button>
      <Rail {...{ data, focusId, api, projectNames, taskHref, onFollowTask, write, post, workstationUuid, onOrganizeDecided, onOrganizeError }}
        onFocus={focusMandate} disabled={readOnly}
        recoveryDisabled={Boolean(client.workstation.instanceId) || disabled || busy || Boolean(uncertain)} />
    </aside>;
      return narrow ? createPortal(<div className="pa-drawer-host">{rail}
        {railOpen && <div className="pa-scrim" onClick={() => setRailOpen(false)} />}</div>, document.body) : rail;
    })()}
  </section>;
}
