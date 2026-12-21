import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { TextPages } from "./handoff-preview.jsx";
import { useMemoryResource, writeMemory } from "./memory-client.js";
import "./memory.css";

const trustLabels = {
  user_explicit: "用户明确确认",
  local_code: "本地代码",
  tool_output: "工具报告",
  external_web: "外部网页",
};
const filterLabels = {
  lowRelevance: "相关度不足",
  budgetExceeded: "超出预算",
  untrusted: "外部来源",
  ineffective: "尚未生效或已失效",
  excluded: "本次已剔除",
};
const sendLabels = {
  frozen: "已冻结（未发送）",
  attempted: "已尝试发送",
  delivered: "已确认交付",
  unknown: "发送状态未知",
};

export function contextCapsule(manifest, enabled) {
  if (!enabled) return "上下文 · 已关闭";
  if (!manifest) return "上下文";
  const items = manifest.includedCount ?? manifest.included?.length ?? 0;
  const dynamic = manifest.dynamicCount ?? manifest.included?.filter(item => !item.static).length ?? 0;
  if (["resume", "fork", "delta", "recent"].includes(manifest.mode)) return `上下文 · 续聊增量 (${items} 新增)`;
  return `上下文 · 静态 ${manifest.staticTokens ?? 0} + 动态 ${dynamic} 条 (${manifest.memoryTokens} tokens)`;
}

async function findEvidenceWorkstation(access, uuid) {
  try {
    const found = await access.findWorkstation(uuid);
    return found ?? { missing: true };
  } catch (error) {
    return { error: error.message };
  }
}

export function MemoryEvidence({ reference, access }) {
  const [open, setOpen] = useState(false);
  const [mapping, setMapping] = useState(null);
  const uuid = /^wr:\/\/([^/]+)\//.exec(reference)?.[1];
  const local = uuid === "note" || uuid === access?.workstationUuid;
  const reader = local ? access?.api : mapping?.api;
  const result = useMemoryResource(reader, open && reader ? `/api/memory/evidence?${new URLSearchParams({ ref: reference })}` : null);
  async function expand(event) {
    setOpen(event.currentTarget.open);
    if (!event.currentTarget.open || local || mapping?.api || !uuid || !access?.findWorkstation) return;
    setMapping(await findEvidenceWorkstation(access, uuid));
  }
  return <details className="memory-evidence" onToggle={expand}>
    <summary><code>{reference}</code></summary>
    {open && <>
      {result?.data ? <>
        {result.data.taskId && <a href={(mapping?.workstation ?? access?.workstation)?.taskLink(
          result.data.taskId, result.data.assignmentId ? `assignment-${result.data.assignmentId}` : undefined)}>打开来源任务</a>}
        {typeof result.data.text === "string" && <TextPages text={result.data.text} />}
      </> : result?.error || mapping?.error ? <p role="status">{result?.error?.message ?? mapping.error}</p>
        : mapping?.missing ? <p className="muted">当前无法连接证据来源工作机。</p>
        : <p role="status">正在读取来源证据…</p>}
    </>}
  </details>;
}

const canPin = item => item.layer !== "L1" && Boolean(item.etag);
const canSupersede = item => item.layer === "L2" && item.status === "active" &&
  /^projects\/[^/]+\/(?:facts|decisions)\//u.test(item.path ?? "");

function ContextItems({ items, access, action }) {
  return <ul className="memory-items">{items.map(item => <li key={item.id}>
    <div className="memory-row">
      <div><strong>{item.title ?? item.id}</strong>
        <div className="muted">{[item.layer, trustLabels[item.trust] ?? item.trust, item.admittedBy === "auto_review" && "自动入库",
          Number.isFinite(item.tokens) && `${item.tokens} tokens`, item.pinned && "已固定"].filter(Boolean).join(" · ")}</div>
        {item.path && <code>{item.path}</code>}
        {item.reason && <p className="muted">{item.reason}</p>}
      </div>
      {action?.(item)}
    </div>
    {item.evidenceRefs?.map(ref => <MemoryEvidence key={ref} reference={ref} access={access} />)}
  </li>)}</ul>;
}

export function ContextInspector({ options, request, result, memoryAccess, onClose, onRefresh, onOptions, onConfirm }) {
  const dialog = useRef(null);
  const titleId = useId();
  const [write, setWrite] = useState(null);
  const data = result?.data;
  const manifest = data?.manifest;
  const pinIds = options.pinIds ?? [];
  const excludeIds = options.excludeIds ?? [];
  const enabled = options.enabled !== false;

  useLayoutEffect(() => {
    const current = dialog.current;
    current.showModal();
    return () => { if (current.open) current.close(); };
  }, []);

  function pin(id) {
    onOptions({ enabled: true, pinIds: [...new Set([...pinIds, id])], excludeIds: excludeIds.filter(value => value !== id) });
  }

  function exclude(id) {
    onOptions({ enabled, pinIds: pinIds.filter(value => value !== id), excludeIds: [...new Set([...excludeIds, id])] });
  }

  async function supersede(item) {
    if (!window.confirm(`将「${item.title ?? item.id}」标为过时？`)) return;
    const path = `/api/memory/items/${encodeURIComponent(item.id)}/supersede`;
    const input = { expectedEtag: item.etag, path: item.path, scope: item.scope };
    setWrite({ pending: true });
    try {
      await writeMemory(memoryAccess, path, input);
      setWrite(null);
      onOptions({ enabled, excludeIds, pinIds: pinIds.filter(id => id !== item.id) });
      onRefresh();
    } catch (error) {
      setWrite({ error: error.message });
    }
  }

  return <dialog ref={dialog} className="handoff-preview context-inspector" aria-labelledby={titleId} onClose={onClose}>
    <header>
      <h2 id={titleId}>上下文透视</h2>
      <button type="button" className="quiet" onClick={() => dialog.current.close()}>关闭透视</button>
    </header>
    <div className="handoff-preview-body">
      <label className="check"><input type="checkbox" checked={enabled} onChange={event => onOptions({
        enabled: event.currentTarget.checked, pinIds: [], excludeIds: [],
      })} /> 本次装配记忆</label>
      {!request ? <p className="muted">填写指令并选定派发目标后查看预览。</p>
        : result?.error ? <div>
          <p role="alert">{result.error}</p>
          {pinIds.length > 0 && <button type="button" className="quiet" onClick={() => onOptions({ enabled, pinIds: [], excludeIds })}>清除本次固定</button>}
          <button type="button" className="quiet" onClick={onRefresh}>重新预览</button>
        </div> : !manifest ? <p role="status">正在编译上下文…</p> : <>
          <p className="muted">记忆预算 {manifest.memoryTokens} / {manifest.memoryTokenBudget} tokens · 受保护正文 {manifest.protectedBytes} B</p>
          <progress aria-label="自动记忆 Token 预算" max={manifest.memoryTokenBudget || 1} value={manifest.memoryTokens ?? 0} />
          {manifest.warnings?.map(warning => <p key={warning} className="notice" role="status">{warning}</p>)}
          {write?.error && <p role="alert">{write.error}</p>}
          {manifest.included?.length > 0 && <section><h3>已挂载记忆</h3>
            <ContextItems items={manifest.included} access={memoryAccess} action={item => <div className="actions">
              {canPin(item) && !item.pinned && <button type="button" className="quiet" onClick={() => pin(item.id)}>固定</button>}
              <button type="button" className="quiet" onClick={() => exclude(item.id)}>本次剔除</button>
              {memoryAccess?.writable && item.etag && canSupersede(item) &&
                <button type="button" className="quiet" disabled={write?.pending} onClick={() => void supersede(item)}>标为过时</button>}
            </div>} />
          </section>}
          {Object.entries(filterLabels).map(([reason, label]) => {
            const items = manifest.filtered?.[reason];
            return items?.length > 0 && <section key={reason}><h3>{label}</h3>
              <ContextItems items={items} access={memoryAccess} action={item => {
                if (reason === "ineffective") return null;
                if (reason === "excluded") return excludeIds.includes(item.id) &&
                  <button type="button" className="quiet" onClick={() => onOptions({
                    enabled, pinIds, excludeIds: excludeIds.filter(id => id !== item.id),
                  })}>撤销剔除</button>;
                if (pinIds.includes(item.id)) return <button type="button" className="quiet" onClick={() => onOptions({
                  enabled, excludeIds, pinIds: pinIds.filter(id => id !== item.id),
                })}>取消固定</button>;
                return canPin(item) && <button type="button" className="quiet" onClick={() => pin(item.id)}>固定</button>;
              }} />
            </section>;
          })}
          {data.fileReferences?.length > 0 && <section><h3>项目文件引用</h3>
            <ul>{data.fileReferences.map(path => <li key={path}><code>{path}</code></li>)}</ul>
          </section>}
          <section><h3>最终编译原文</h3><TextPages key={data.previewDigest} text={data.compiledPrompt} /></section>
          <div className="actions">
            <button type="button" onClick={() => onConfirm(data)}>确认本次上下文</button>
            <button type="button" className="quiet" onClick={onRefresh}>重新预览</button>
          </div>
        </>}
    </div>
  </dialog>;
}

export function ContextHistory({ api, taskId, assignmentId, state, access }) {
  const [open, setOpen] = useState(false);
  const [retry, setRetry] = useState(0);
  const path = `/api/tasks/${encodeURIComponent(taskId)}/assignments/${encodeURIComponent(assignmentId)}/context`;
  const result = useMemoryResource(api, open ? path : null, `${state}:${retry}`, { quiet: true, keepPrevious: true });
  useEffect(() => {
    if (!open || !["queued", "starting", "running"].includes(state)) return;
    const timer = setInterval(() => {
      if (!document.hidden) setRetry(value => value + 1);
    }, 3500);
    return () => clearInterval(timer);
  }, [open, state]);
  const data = result?.data;
  return <details className="memory-history" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>查看冻结正文{data && ` · ${sendLabels[data.sendStatus] ?? sendLabels.unknown}`}</summary>
    {open && (!result ? <p role="status">正在读取冻结正文…</p>
      : result.error ? <div><p role="alert">{result.error.message}</p>
        <button type="button" className="quiet" onClick={() => setRetry(value => value + 1)}>重新读取</button></div>
        : !data ? <p className="muted">本轮无冻结上下文。</p> : <>
          <dl>
            {data.promptAttemptedAt && <><dt>尝试发送</dt><dd><time dateTime={data.promptAttemptedAt}>{new Date(data.promptAttemptedAt).toLocaleString()}</time></dd></>}
            {data.deliveredAt && <><dt>确认交付</dt><dd><time dateTime={data.deliveredAt}>{new Date(data.deliveredAt).toLocaleString()}</time></dd></>}
          </dl>
          {!!data.manifest?.included?.length && <ContextItems items={data.manifest.included} access={access} />}
          <TextPages key={data.previewDigest} text={data.compiledPrompt} />
        </>)}
  </details>;
}
