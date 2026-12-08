import React, { useEffect, useState } from "react";

const path = "/api/remote-pairing";
const statusText = {
  starting: "正在准备绑定…",
  "pending-approval": "等待网页登录确认",
  "pending-tunnel": "正在连接工作机…",
  cancelling: "正在确认取消绑定…",
  withdrawn: "绑定已撤销，本机文件待清理。",
  cancelled: "绑定申请已取消",
  expired: "绑定申请已过期",
};

export function RemotePairing() {
  const [data, setData] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const state = data?.state;
  const progressing = (state === "starting" || state === "pending-approval" || state === "pending-tunnel" || state === "cancelling" && !data.committed) && !data.canRestart;
  const pollInterval = progressing ? 2500 : (state === "ready" || state === "withdrawn" || data?.committed) ? 30_000 : 0;
  useEffect(() => {
    if (submitting || (state && !pollInterval && !reload)) return;
    const controller = new AbortController();
    let timer;
    async function refresh() {
      try {
        const response = await fetch(path, { cache: "no-store", signal: controller.signal });
        if (response.ok) {
          const next = await response.json();
          if (!controller.signal.aborted) setData(next);
        }
      } catch {
        // The next scheduled read or user action refreshes the state.
      } finally {
        if (!controller.signal.aborted && pollInterval) timer = setTimeout(refresh, pollInterval);
      }
    }
    if (!state || reload) void refresh();
    else timer = setTimeout(refresh, pollInterval);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [state, pollInterval, submitting, reload]);

  async function submit(body) {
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

  function start(event) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void submit({ origin: fields.get("origin"), name: fields.get("name") });
  }

  if (!state || state === "unavailable") return null;
  const canStart = state === "idle" || state === "cancelled" || state === "expired";
  const currentStatus = state === "ready" ? {
    checking: "已登记，正在核对连接…",
    online: "工作机已上线",
    unverified: "已登记，连接暂未确认",
  }[data.connection] : data.committed ? "工作机已发布，请由 ECS 管理员撤销。" : statusText[state];
  return <div className="remote-pairing">
    {currentStatus && <p role="status">{data.canRestart ? "ECS 找不到上次绑定申请。" :
      data.retrying ? "等待恢复连接，正在重试…" : currentStatus}</p>}
    {data.canRestart && <button type="button" className="quiet" disabled={submitting}
      onClick={() => void submit({ action: "restart" })}>重新发起绑定</button>}
    {data.canAbandon && <button type="button" className="quiet" disabled={submitting}
      onClick={() => void submit({ action: "abandon" })}>放弃申请</button>}
    {data.confirmationUrl && <p>确认码 <strong>{data.code}</strong>{" "}
      <a href={data.confirmationUrl} target="_blank" rel="noreferrer">打开绑定确认页</a>
    </p>}
    {data.workstationUrl && <a href={data.workstationUrl} target="_blank" rel="noreferrer">打开远端工作台</a>}
    {canStart && !expanded && <button type="button" className="quiet" onClick={() => setExpanded(true)}>绑定远端</button>}
    {canStart && expanded && <form onSubmit={start}>
      <label htmlFor="pairing-origin">ECS 入口</label>
      <input id="pairing-origin" name="origin" defaultValue={data.origin ?? ""} required autoComplete="off" maxLength={512} />
      <label htmlFor="pairing-name">工作机名称</label>
      <input id="pairing-name" name="name" required maxLength={80} autoComplete="off" />
      <div>
        <button type="submit" className="quiet" disabled={submitting}>发起绑定</button>
        <button type="button" className="quiet" onClick={() => setExpanded(false)} disabled={submitting}>取消</button>
      </div>
    </form>}
    {error && (expanded || data.canRestart || data.canAbandon) && <p role="alert">{error}</p>}
  </div>;
}
