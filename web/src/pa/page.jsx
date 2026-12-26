import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import Settings2 from "lucide-react/icons/settings-2";
import X from "lucide-react/icons/x";
import { InlineNotice } from "../components/ui/inline-notice.jsx";
import { statusNames } from "../task-status.js";
import { Composer } from "./composer.jsx";
import { mergeEvents } from "./events.js";
import { needsYouCount, Rail } from "./rail.jsx";
import { Settings } from "./settings.jsx";
import { Timeline, timelineItems } from "./timeline.jsx";
import "./pa.css";

async function settle(request) {
  try { return { ok: true, data: await request }; }
  catch (error) { return { ok: false, error }; }
}

/** Assignment states that keep running after a new message or a revocation. */
const liveStates = new Set(["queued", "starting", "running", "needs_check"]);
const narrowQuery = typeof window === "undefined" ? null : window.matchMedia("(max-width: 960px)");
function subscribeNarrow(callback) {
  narrowQuery?.addEventListener("change", callback);
  return () => narrowQuery?.removeEventListener("change", callback);
}

function readFlag(key) {
  try { return localStorage.getItem(key) === "1"; } catch { return false; }
}

export function PersonalAgent({ client, api, workstationUuid, targetLabel, tools, tasks = [], projectNames, taskHref, onFollowTask,
  onOrganizeMoved, organizeRefresh = 0, disabled = false }) {
  const [data, setData] = useState(null);
  const [readError, setReadError] = useState("");
  const [writeError, setWriteError] = useState("");
  const [hint, setHint] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [uncertain, setUncertain] = useState(null);
  const [recipientNotice, setRecipientNotice] = useState(false);
  const [statusByMandate, setStatusByMandate] = useState({});
  const [taskStatus, setTaskStatus] = useState(null);
  const [text, setText] = useState("");
  const [focusId, setFocusId] = useState(null);
  const [replyId, setReplyId] = useState(null);
  const [quoteId, setQuoteId] = useState(null);
  const [taskRef, setTaskRef] = useState(null);
  const [retest, setRetest] = useState(null);
  const [receipt, setReceipt] = useState(null);
  // Read by the polling callback, whose closure may predate the latest retest.
  const retestRef = useRef(null);
  useEffect(() => { retestRef.current = retest; }, [retest]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [railOpen, setRailOpen] = useState(false);
  const introKey = `windrose.pa.intro.${workstationUuid}`;
  const [introDismissed, setIntroDismissed] = useState(() => readFlag(introKey));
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
    return () => { mounted.current = false; };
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
            setReplyId(null); setQuoteId(null); setTaskRef(null); setUncertain(null); setReceipt(null);
            // Give back the draft a retest set aside; its chips belong to the old recipient.
            if (retestRef.current) setText(retestRef.current.saved?.text ?? "");
            setRetest(null);
            setStatusByMandate({}); setTaskStatus(null);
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
        // A new message or a revocation does not stop dispatches already accepted.
        const running = (result.data?.acceptedAssignments ?? []).filter(item => liveStates.has(item.state));
        if (running.length) setReceipt({ revoke: !command.path.endsWith("/inputs"), items: running });
        if (command.path.endsWith("/decision") && command.body.decision === "confirm" &&
            result.data?.taskId && result.data.assignmentId) {
          setReceipt({ confirmed: true, items: [{ taskId: result.data.taskId, assignmentId: result.data.assignmentId }] });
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
  const replyMandate = mandates.find(m => m.id === (retest?.mandateId ?? replyId) && m.status === "active");
  const quote = events.find(event => event.id === quoteId && event.text && ["done", "consumed"].includes(event.status));
  const missingQuote = Boolean(!retest && quoteId && !quote);
  const missingReply = Boolean(!retest && replyId && !replyMandate);
  const items = data ? timelineItems(events, data.actions ?? [], focusId) : [];
  const pendingReplace = replyMandate && events.some(event => event.mandateId === replyMandate.id &&
    event.type === "input" && event.status === "pending");
  const needsYou = data ? needsYouCount(data) : 0;
  // A prepared retest is bound to one attention item and mandate revision.
  const retestMandate = retest && mandates.find(m => m.id === retest.mandateId);
  const retestStale = Boolean(retest && data && (retestMandate?.status !== "active" ||
    retestMandate?.revision !== retest.revision || !(data.attention ?? []).some(item => item.id === retest.id)));
  const sendBlocked = retestStale || missingQuote || missingReply;

  const lastItem = items.at(-1)?.key;
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [lastItem, focusId]);

  // The active mandate following any dispatch of this task, if one does.
  function ownerOf(taskId) {
    return mandates.find(m => m.status === "active" && m.links?.some(link =>
      link.taskId === taskId && !link.taskDeleted && link.active !== 0 && link.active !== false));
  }
  function pickTask(ref) {
    const owner = ownerOf(ref.taskId);
    // A task already followed by a mandate is a reply to that mandate.
    if (owner && (!replyMandate || replyMandate === owner)) {
      setReplyId(owner.id);
      setTaskRef(null);
      setHint(`这个任务属于委托「${owner.title}」，已改为回复该委托。`);
      return;
    }
    setTaskRef(ref);
  }
  function focusMandate(id) {
    setFocusId(id);
    const mandate = mandates.find(m => m.id === id);
    setReplyId(mandate?.status === "active" ? id : null);
    setRailOpen(false);
  }
  function reply(mandate) {
    setReplyId(mandate.id);
    inputRef.current?.focus();
  }
  function quoteEvent(event) {
    setQuoteId(event.id);
    inputRef.current?.focus();
  }
  function retry(event) {
    void write("/api/pa/inputs", event.type === "notice" ? { retryOf: event.id, retrySeq: event.seq } : { retryOf: event.id });
  }
  function prepareRetest(item, mandate) {
    // Keep the unsent draft and its chips; they come back after the retest.
    const saved = retest?.saved ?? { text, replyId, quoteId, taskRef, focusId };
    setRetest({ id: item.id, mandateId: mandate.id, revision: mandate.revision, eventId: item.eventId, saved });
    setText("请根据本次核对结果准备补测草稿");
    setQuoteId(null);
    setTaskRef(null);
    setFocusId(mandate.id);
    setRailOpen(false);
    requestAnimationFrame(() => inputRef.current?.focus());
  }
  function endRetest() {
    const saved = retest?.saved;
    setRetest(null);
    setText(saved?.text ?? "");
    setReplyId(saved?.replyId ?? null);
    setQuoteId(saved?.quoteId ?? null);
    setTaskRef(saved?.taskRef ?? null);
    setFocusId(saved?.focusId ?? null);
  }
  function mandateStatus(mandate) {
    void write("/api/pa/inputs", { mode: "status", mandateId: mandate.id, revision: mandate.revision, text: "查询任务状态" },
      result => setStatusByMandate(current => ({ ...current, [mandate.id]: result.statusItems ?? [] })));
  }
  function referenceStatus() {
    if (!taskRef) return;
    const ref = taskRef;
    void write("/api/pa/inputs", { mode: "status", taskId: ref.taskId, assignmentId: ref.assignmentId, text: "查询任务状态" },
      result => setTaskStatus({ ref, items: result.statusItems ?? [] }));
  }
  function choose(choice) {
    if (choice.focus) { focusMandate(choice.focus.id); return; }
    return write("/api/pa/inputs", choice);
  }
  function send() {
    if (readOnly || !text.trim() || sendBlocked) return;
    if (retest) {
      void write("/api/pa/inputs", {
        mode: "bound", mandateId: retest.mandateId, revision: retest.revision,
        referenceInputId: retest.eventId, retestAttentionId: retest.id, text: text.trim(),
      }, endRetest);
      return;
    }
    // Referencing a task that already belongs to a mandate continues that mandate.
    const owner = taskRef && ownerOf(taskRef.taskId);
    const target = replyMandate ?? owner;
    if (replyMandate && owner && owner !== replyMandate) {
      setHint("引用的任务属于另一个委托。请移除引用，或改为回复那个委托。");
      return;
    }
    const body = {
      text: text.trim(),
      ...(target ? { mode: "bound", mandateId: target.id, revision: target.revision } : { mode: "auto" }),
      ...(quote ? { referenceInputId: quote.id } : {}),
      // The owning mandate already grants this task; elsewhere send the reference.
      ...(taskRef && (!owner || target !== owner) ? { taskId: taskRef.taskId, assignmentId: taskRef.assignmentId } : {}),
    };
    void write("/api/pa/inputs", body, result => {
      if (result.binding) {
        setReplyId(result.binding.mandateId);
        setHint("这项任务已归属一个委托，已切换为回复该委托。确认后再发送一次。");
        return;
      }
      setText(""); setQuoteId(null); setTaskRef(null); setTaskStatus(null);
    });
  }
  async function clearChat() {
    const ok = await write("/api/pa/chat/clear", {}, result => {
      if (result.kept) setHint(`已清除闲聊。${result.kept} 条消息仍被进行中的工作引用，暂时保留。`);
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
      {!data.enabled && <InlineNotice tone="info">当前工作机已关闭 PA。已删除任务的目录占用仍可在右侧核对。</InlineNotice>}
      {data.enabled && !data.ready && <InlineNotice>模型配置或凭据尚未就绪。已有委托仍可查看。</InlineNotice>}
      {recipientNotice && <div className="pa-banner">
        <span>PA 使用的模型已更换为 {data.model ?? "新模型"}。此前的对话、可见范围和派发草稿都沿用，之后会发给新模型。</span>
        <button type="button" className="quiet" onClick={() => setRecipientNotice(false)}>知道了</button>
      </div>}
      {data.standing?.recipientChanged && <div className="pa-banner">
        <span>可见范围是为之前的模型设置的，已恢复为默认，请在设置中核对。</span>
        <button type="button" className="quiet" onClick={() => setSettingsOpen(true)}>打开设置</button>
      </div>}
      {settingsOpen && data.enabled && <Settings key={JSON.stringify(data.standing)} {...{ data, write }} disabled={readOnly}
        onClose={() => setSettingsOpen(false)} onClearChat={() => void clearChat()} />}
      {data.enabled && !introDismissed && !data.standing?.configured && !data.standing?.recipientChanged && <div className="pa-banner">
        <span>PA 目前能看到：{(data.standing?.projectIds ?? []).map(id => data.targets?.find(t => t.projectId === id)?.name ?? id).join("、") || "仅对话本身"}。
          需要 PA 了解其他项目时，在设置里加上。</span>
        <button type="button" className="quiet" onClick={() => setSettingsOpen(true)}>调整可见范围</button>
        <button type="button" className="quiet" aria-label="不再提示" onClick={() => {
          setIntroDismissed(true);
          try { localStorage.setItem(introKey, "1"); } catch {}
        }}><X size={14} aria-hidden="true" /></button>
      </div>}
      {focus && <div className="pa-filter">只看：{focus.title}
        <button type="button" className="quiet" onClick={() => focusMandate(null)}>显示全部</button></div>}
      {data.hasOlder && <button type="button" className="quiet" onClick={loadOlder} disabled={loadingOlder || busy}>
        {loadingOlder ? "正在加载…" : "加载更早的消息"}</button>}
      <Timeline {...{ data, items, tasks, tools, targetLabel, taskHref, onFollowTask, write }} disabled={readOnly}
        onQuote={quoteEvent} onReply={reply} onRetry={retry} onChoose={choose} />
      <div ref={endRef} />
      {data.enabled && <div className="pa-dock">
        {(writeError || hint) && <div className="pa-error" role="status">
          {writeError ? <InlineNotice>{writeError}</InlineNotice> : <p className="pa-hint">{hint}</p>}
          {uncertain && <div className="pa-actions">
            <button type="button" disabled={busy || disabled} onClick={() => void post(uncertain.command, uncertain.onSuccess)}>重试原请求</button>
            <button type="button" className="quiet" disabled={busy} onClick={() => { setUncertain(null); setWriteError(""); }}>结束核对</button>
          </div>}
        </div>}
        {receipt && <div className="pa-receipt" role="status" aria-label="已受理派发回执">
          <p>{receipt.confirmed ? "已受理派发，查看任务详情" :
            receipt.revoke ? "撤回授权不会停止已在执行的派发，需要时可到原任务审批或停止" :
            "新消息不会停止已在执行的派发，需要时可到原任务审批或停止"}</p>
          <ul>{receipt.items.map(item => {
            const anchor = `assignment-${item.assignmentId}`;
            const task = tasks.find(entry => entry.taskId === item.taskId);
            const title = task?.title || task?.objective;
            return <li key={item.assignmentId}><a href={taskHref(item.taskId, anchor)}
              onClick={event => onFollowTask(event, item.taskId, false, anchor)}>{title || "查看派发"}
              {item.state && ` · ${statusNames[item.state] ?? item.state}`}</a></li>;
          })}</ul>
          <button type="button" className="quiet pa-receipt-close" aria-label="关闭回执" onClick={() => setReceipt(null)}>
            <X size={14} aria-hidden="true" /></button>
        </div>}
        {retestStale && <p className="pa-hint" role="status">补测来源或委托版本已变化，不能发送。可以复制已写的内容后取消补测，再重新准备。</p>}
        {missingQuote && <div className="pa-hint" role="status">
          引用消息暂不可用。请{data.hasOlder ? "加载更早的消息或" : ""}移除引用后再发送。
          <button type="button" className="pa-link" onClick={() => setQuoteId(null)}>移除引用</button>
        </div>}
        {missingReply && <div className="pa-hint" role="status">
          回复的委托已不可用，请重新选择委托或移除回复后再发送。
          <button type="button" className="pa-link" onClick={() => setReplyId(null)}>移除回复</button>
        </div>}
        {taskStatus && taskStatus.ref === taskRef && <p className="pa-hint" role="status">
          {taskStatus.ref.title} · {taskStatus.items.map(item => statusNames[item.state] ?? item.state).join("、") || "暂无状态"}（仅本机读取）
        </p>}
        <Composer {...{ inputRef, text, setText, taskRef, setTaskRef, tasks, projectNames, busy, pendingReplace }} onPickTask={pickTask}
          reply={replyMandate ? { title: replyMandate.title } : null} onClearReply={() => { setReplyId(null); setFocusId(null); }}
          quote={quote} onClearQuote={() => setQuoteId(null)} retest={retest}
          onCancelRetest={endRetest} sendBlocked={sendBlocked}
          disabled={readOnly || !data.ready} onSend={send} onStatus={referenceStatus} />
      </div>}
    </div>
    {(() => {
      // On narrow screens the rail is a drawer. Portal it so workspace
      // containment cannot become its containing block.
      const rail = <aside className={railOpen ? "pa-rail is-open" : "pa-rail"} aria-label="跟进">
      <button type="button" className="quiet pa-rail-close" onClick={() => setRailOpen(false)} aria-label="关闭跟进栏">
        <X size={16} aria-hidden="true" /></button>
      <Rail {...{ data, focusId, api, projectNames, taskHref, onFollowTask, write, post, workstationUuid, onOrganizeDecided, onOrganizeError }}
        onFocus={focusMandate} onPrepare={prepareRetest} preparing={Boolean(retest)} onStatus={mandateStatus}
        statusFor={id => statusByMandate[id]} disabled={readOnly}
        recoveryDisabled={Boolean(client.workstation.instanceId) || disabled || busy || Boolean(uncertain)} />
    </aside>;
      return narrow ? createPortal(<div className="pa-drawer-host">{rail}
        {railOpen && <div className="pa-scrim" onClick={() => setRailOpen(false)} />}</div>, document.body) : rail;
    })()}
  </section>;
}
