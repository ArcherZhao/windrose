import React, { useEffect, useRef, useState } from "react";

async function readerRequest(api, path, body, signal) {
  return api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
}

export function closeSessionReader(api, readerId) {
  if (readerId) void readerRequest(api, "/api/sessions/read/close", { readerId }).catch(() => {});
}

export async function readForkPoints(api, source, signal) {
  const response = await readerRequest(api, "/api/sessions/read", source, signal);
  closeSessionReader(api, response.readerId);
  return response.forkPoints ?? [];
}

export function mergeReadEvents(events, data) {
  const next = new Map(data.mode === "replace" ? [] : events.map(event => [event.id, event]));
  for (const event of data.events ?? []) next.set(event.id, event);
  return [...next.values()];
}

export function SessionReader({ api, source, onClose }) {
  const dialog = useRef(null);
  const tail = useRef(null);
  const [events, setEvents] = useState([]);
  const [paused, setPaused] = useState(false);
  const [status, setStatus] = useState("正在读取会话…");
  const [truncated, setTruncated] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => { if (node.open) node.close(); };
  }, []);
  useEffect(() => {
    if (paused) return;
    const abort = new AbortController();
    let timer, readerId, revision, pending = false, idle = false, terminal = false;
    function schedule(delay) {
      clearTimeout(timer);
      if (!terminal && !abort.signal.aborted && !document.hidden && navigator.onLine !== false) timer = setTimeout(read, delay);
    }
    async function read() {
      if (pending || abort.signal.aborted || document.hidden || navigator.onLine === false) return;
      pending = true;
      const { projectId, toolId, sessionId } = source;
      await readerRequest(api, "/api/sessions/read", readerId ? { readerId, revision } : { projectId, toolId, sessionId }, abort.signal).then(data => {
        if (abort.signal.aborted) { closeSessionReader(api, data.readerId); return; }
        readerId = data.readerId;
        revision = data.revision;
        setEvents(previous => mergeReadEvents(previous, data));
        setTruncated(Boolean(data.truncated));
        setStatus(data.syncedAt ? `同步于 ${new Date(data.syncedAt).toLocaleTimeString()}` : "同步完成");
        idle = !data.hasCursor || !data.events?.length;
      }, error => {
        if (abort.signal.aborted) return;
        if ([403, 401, 422].includes(error.status)) {
          terminal = true;
          closeSessionReader(api, readerId);
          readerId = undefined;
          if (error.status === 403 || error.status === 401) setEvents([]);
        } else if ([404, 410].includes(error.status)) {
          closeSessionReader(api, readerId);
          readerId = undefined;
          revision = undefined;
        }
        setStatus(error.message || "同步中断");
        idle = true;
      }).finally(() => {
        pending = false;
        schedule(idle ? 10000 : 3000);
      });
    }
    const wake = () => { if (!document.hidden && navigator.onLine !== false) schedule(0); else clearTimeout(timer); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    window.addEventListener("offline", wake);
    void read();
    return () => {
      abort.abort();
      clearTimeout(timer);
      closeSessionReader(api, readerId);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
      window.removeEventListener("offline", wake);
    };
  }, [api, source, paused, refresh]);
  return <dialog ref={dialog} className="handoff-preview" aria-label="只读跟看" onClose={onClose}>
    <header><h2>只读跟看 · {source.title ?? source.sessionId}</h2><button type="button" className="quiet" onClick={onClose}>关闭</button></header>
    <div className="actions">
      <button type="button" className="quiet" onClick={() => setPaused(value => !value)}>{paused ? "恢复同步" : "暂停"}</button>
      <button type="button" className="quiet" onClick={() => { setPaused(false); setRefresh(value => value + 1); }}>刷新</button>
      <button type="button" className="quiet" onClick={() => tail.current?.scrollIntoView()}>回到最新</button>
    </div>
    <p className="muted">{[source.machineLabel, source.projectLabel, source.toolLabel].filter(Boolean).join(" · ")}</p>
    <p className="muted" role="status">{paused ? "同步已暂停" : status}{truncated && " · 部分历史已省略"}</p>
    <div className="handoff-preview-body">
      {events.map(event => <section key={event.id}><strong>{event.role === "user" ? "用户" : event.role === "assistant" ? "Agent" : "工具"}</strong><pre className="handoff-text">{event.text}</pre></section>)}
      {!events.length && <p className="muted">暂无新记录</p>}
      <div ref={tail} />
    </div>
  </dialog>;
}
