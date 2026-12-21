import React, { useEffect, useRef, useState } from "react";

const path = "/api/remote-pairing";
const failedReadRetryMs = 30_000;
const statusText = {
  starting: "正在准备绑定…",
  "pending-approval": "旧绑定申请待处理",
  authorized: "正在连接工作机…",
  "pending-tunnel": "正在连接工作机…",
  cancelling: "正在确认取消绑定…",
  withdrawn: "绑定已撤销，本机文件待清理。",
  cancelled: "绑定申请已取消",
  expired: "邀请码或申请已失效，请使用新邀请码。",
};

function pollPairingState({ state, reload, resumed, pollInterval, setData, setLoadFailed, setReload }) {
  const controller = new AbortController();
  let timer;
  async function refresh() {
    try {
      const response = await fetch(path, { cache: "no-store", signal: controller.signal });
      if (!response.ok && response.status !== 404) throw new Error("无法读取远端绑定状态");
      const next = response.status === 404 ? { state: "unavailable" } : await response.json();
      if (!controller.signal.aborted) {
        setData(next);
        setLoadFailed(false);
        if (reload) setReload(0);
      }
    } catch {
      if (controller.signal.aborted) return;
      if (!state) setLoadFailed(true);
      // A known state keeps showing; an idle one (no poll) retries while the panel is visible.
      else if (!pollInterval) timer = setTimeout(refresh, failedReadRetryMs);
    } finally {
      if (!controller.signal.aborted && pollInterval) timer = setTimeout(refresh, pollInterval);
    }
  }
  if (!state || reload || resumed.current) void refresh();
  else timer = setTimeout(refresh, pollInterval);
  resumed.current = false;
  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}

async function submitPairing({ setSubmitting, setError, setData, setExpanded, setReload }, body) {
  setSubmitting(true);
  setError("");
  try {
    const response = await fetch(path, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    setData(result);
    setExpanded(false);
  } catch (reason) {
    setError(reason.message || "无法发起绑定");
    setReload(value => value + 1);
  } finally {
    setSubmitting(false);
  }
}

// active is false while the sidebar or its workstation panel is hidden: polling pauses
// and resumes with an immediate read when the panel shows again.
export function RemotePairing({ loadDirectory, active = true }) {
  const [data, setData] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [loadFailed, setLoadFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const lastDirectoryReady = useRef(undefined);
  const resumed = useRef(false);
  const state = data?.state;
  const statusRead = Boolean(data) || loadFailed;
  const directoryReady = data?.directoryReady === true;
  useEffect(() => {
    if (!statusRead || lastDirectoryReady.current === directoryReady) return;
    // A request already in progress may predate the newly available device credentials.
    const refresh = directoryReady || lastDirectoryReady.current !== undefined;
    lastDirectoryReady.current = directoryReady;
    void loadDirectory(refresh);
  }, [directoryReady, loadDirectory, statusRead]);
  const progressing = (["starting", "authorized", "pending-approval", "pending-tunnel"].includes(state) ||
    state === "ready" && ["checking", "syncing"].includes(data.connection) || state === "cancelling" && !data.committed) && !data.canRestart;
  const pollInterval = progressing ? 2500 : (state === "ready" || state === "withdrawn" || data?.committed) ? 30_000 : 0;
  useEffect(() => {
    if (!active) {
      resumed.current = true;
      return;
    }
    // An idle state does not poll, but a panel shown again still reads once.
    if (submitting || (state && !pollInterval && !reload && !resumed.current)) return;
    return pollPairingState({ state, reload, resumed, pollInterval, setData, setLoadFailed, setReload });
  }, [active, state, pollInterval, submitting, reload]);

  function submit(body) {
    return submitPairing({ setSubmitting, setError, setData, setExpanded, setReload }, body);
  }

  function start(event) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void submit({ invite: fields.get("invite"), name: fields.get("name") });
  }

  if (state === "unavailable" || (!state && !loadFailed)) return null;
  if (!state) return <div className="remote-pairing">
    <p role="alert">暂时无法读取远端绑定状态。</p>
    <button type="button" className="quiet" onClick={() => setReload(value => value + 1)}>重试</button>
  </div>;
  const canStart = state === "idle" || state === "cancelled" || state === "expired";
  const currentStatus = state === "ready" ? {
    checking: "已登记，正在核对连接…",
    syncing: "已登记，正在同步工作机目录…",
    online: "工作机已加入",
    unverified: "已登记，连接暂未确认",
  }[data.connection] : data.committed ? "工作机已发布，请由 ECS 管理员撤销。" : statusText[state];
  return <div className="remote-pairing">
    {currentStatus && <p role="status">{data.canRestart ? "ECS 找不到上次绑定申请。" :
      data.portConflict ? "工作机连接端口已占用。可释放端口后等待重试，或放弃申请后重新绑定。" :
        data.retrying ? "等待恢复连接，正在重试…" : currentStatus}</p>}
    {data.canRestart && <button type="button" className="quiet" disabled={submitting}
      onClick={() => void submit({ action: "restart" })}>清理旧申请</button>}
    {data.canAbandon && <button type="button" className="quiet" disabled={submitting}
      onClick={() => void submit({ action: "abandon" })}>放弃申请</button>}
    {data.workstationUrl && <a href={data.workstationUrl} target="_blank" rel="noreferrer">打开远端工作台</a>}
    {canStart && !expanded && <button type="button" className="quiet" onClick={() => setExpanded(true)}>绑定远端</button>}
    {canStart && expanded && <form onSubmit={start}>
      <label htmlFor="pairing-invite">邀请码</label>
      <input id="pairing-invite" name="invite" type="password" required autoComplete="off" maxLength={512} />
      <label htmlFor="pairing-name">工作机名称</label>
      <input id="pairing-name" name="name" defaultValue={data.name ?? ""} maxLength={80} autoComplete="off" />
      <div>
        <button type="submit" className="quiet" disabled={submitting}>加入</button>
        <button type="button" className="quiet" onClick={() => setExpanded(false)} disabled={submitting}>取消</button>
      </div>
    </form>}
    {error && (expanded || data.canRestart || data.canAbandon) && <p role="alert">{error}</p>}
  </div>;
}
