import React, { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import ChevronRight from "lucide-react/icons/chevron-right";
import { isValidSourceRange } from "../../src/handoff.ts";
import { MemoryEvidence } from "./context-inspector.jsx";
import { TextPages } from "./handoff-preview.jsx";
import { abandonPendingMemoryWrite, checkMemoryWrite, expectedWorkstationHeader, memoryPendingChanged, pendingMemoryWrites, retryPendingMemoryWrite,
  useMemoryResource, writeMemory } from "./memory-client.js";
import "./memory.css";
import { taskDisplayTitle } from "./workspace-navigation.jsx";

const intentionsPath = "intentions/active.yaml";

function LoadState({ result, onRetry }) {
  if (!result) return <p role="status">正在读取…</p>;
  if (!result.error) return null;
  return <div><p role="alert">{result.error.message}</p>
    {onRetry && <button type="button" className="quiet" onClick={onRetry}>重新读取</button>}</div>;
}

async function writeWithNotice({ access, changed, onFailure, send, inFlight, setNotice }, path, body, success) {
  if (inFlight.current) return null;
  inFlight.current = true;
  setNotice({ pending: true });
  try {
    const result = await send(access, path, body);
    setNotice({ text: typeof success === "function" ? success(result) : success });
    changed();
    return result;
  } catch (error) {
    setNotice({ error: error.message });
    onFailure?.();
    return null;
  } finally {
    inFlight.current = false;
  }
}

function useMemoryWrite(access, changed, { onFailure, send = writeMemory } = {}) {
  const [notice, setNotice] = useState(null);
  const inFlight = useRef(false);
  function write(path, body, success) {
    return writeWithNotice({ access, changed, onFailure, send, inFlight, setNotice }, path, body, success);
  }

  return { write, notice, pending: notice?.pending === true };
}

function requestIndexRecovery(access, path, input) {
  return access.api(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", [expectedWorkstationHeader]: access.workstationUuid },
    body: JSON.stringify(input),
  });
}

async function reconcilePendingMemoryWrite({ access, changed, busy, setNotice }, record, action) {
  if (busy.current) return;
  busy.current = true;
  setNotice({ pending: true });
  try {
    if (action === "retry") {
      const receipt = await retryPendingMemoryWrite(access, record);
      changed();
      setNotice({ text: `已保存摘录。${receipt.evidenceRef ? ` ${receipt.evidenceRef}` : ""}` });
      return;
    }
    const result = await (action === "abandon" ? abandonPendingMemoryWrite(access, record) : checkMemoryWrite(access, record));
    if (result.state === "settled") {
      changed();
      const { error, errorCode, evidenceRef } = result.receipt.body;
      setNotice(error ? (errorCode === "MEMORY_WRITE_ABANDONED" ? { text: error } : { error }) : {
        text: `已找回写入回执。${evidenceRef ? ` ${evidenceRef}` : ""}`,
      });
    } else {
      const messages = {
        unconfirmed: "尚无最终回执。以相同内容重试会保留原请求标识。",
        pending: "原请求已受理，仍在等待写入。",
        applying: "原请求正在写入，请稍后核对。",
        needs_review: "写入效果待人工核对，请打开维护页面。",
      };
      setNotice({ text: messages[result.state] });
    }
  } catch (error) {
    setNotice({ error: error.message });
  } finally {
    busy.current = false;
  }
}

function PendingMemoryWrites({ access, changed, canRetry }) {
  const [pending, setPending] = useState(() => pendingMemoryWrites(access));
  const [notice, setNotice] = useState(null);
  const busy = useRef(false);
  useEffect(() => {
    const refresh = () => setPending(pendingMemoryWrites(access));
    refresh();
    window.addEventListener(memoryPendingChanged, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(memoryPendingChanged, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, [access.workstation, access.workstationUuid]);

  function reconcile(record, action) {
    return reconcilePendingMemoryWrite({ access, changed, busy, setNotice }, record, action);
  }

  if (!pending.length && !notice) return null;
  return <section aria-label="待核对记忆写入">
    {pending.length > 0 && <><h3>待核对记忆写入</h3>
      <ul className="memory-items">{pending.map(record => <li className="memory-row" key={record.key}>
        <code>{record.path}</code>
        <button type="button" className="quiet" disabled={notice?.pending} onClick={() => void reconcile(record, "check")}>查询原回执</button>
        {record.retry && canRetry ? <button type="button" className="quiet" disabled={notice?.pending}
          onClick={() => void reconcile(record, "retry")}>用原引用重试摘录</button> :
          <button type="button" className="quiet" disabled={notice?.pending} onClick={() => {
            if (window.confirm("结束核对？已受理的操作会保留，未受理的原请求将结束。")) void reconcile(record, "abandon");
          }}>结束核对</button>}
      </li>)}</ul></>}
    <WriteNotice notice={notice} />
  </section>;
}

function WriteNotice({ notice }) {
  if (notice?.error) return <p role="alert" className="notice">{notice.error}</p>;
  if (notice?.pending) return <p role="status">正在等待工作机确认…</p>;
  return notice?.text ? <p role="status">{notice.text}</p> : null;
}

function MemoryFiles({ access, writable, projects, revision, changed, fileRequest, onFileRequest }) {
  const [projectId, setProjectId] = useState("");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [edit, setEdit] = useState(null);
  const [selectedFile, setSelectedFile] = useState(null);
  const { write, pending, notice } = useMemoryWrite(access, changed);
  const fullFile = useMemoryResource(access.api, selectedFile
    ? `/api/memory/file?${new URLSearchParams({ path: selectedFile.path,
      ...(selectedFile.projectId ? { projectId: selectedFile.projectId } : {}),
      ...(selectedFile.intentionId ? { intentionId: selectedFile.intentionId } : {}) })}` : null, selectedFile?.requestId);

  useEffect(() => {
    if (!selectedFile || !fullFile?.data) return;
    const { path, content, etag } = fullFile.data;
    setEdit({ ...selectedFile, path, content, original: content, etag });
    setSelectedFile(null);
  }, [fullFile, selectedFile]);

  function canLeave() {
    return !pending && (!edit || edit.content === edit.original || window.confirm("切换将关闭当前文件草稿，继续？"));
  }

  function openFile(file) {
    if (pending) return false;
    if (edit && edit.path === file.path && edit.intentionId === file.intentionId) return true;
    if (!canLeave()) return false;
    setEdit(null);
    setSelectedFile({ ...file, requestId: crypto.randomUUID() });
    return true;
  }

  const openRequestedFile = useEffectEvent(file => onFileRequest(openFile(file)));
  useEffect(() => { if (fileRequest) openRequestedFile(fileRequest); }, [fileRequest]);

  async function saveFile(endorseAutoAdmission = false) {
    if (!edit) return;
    const body = { path: edit.path.trim(), content: edit.content, expectedEtag: edit.etag };
    if (edit.intentionId) Object.assign(body, { intentionId: edit.intentionId, scope: edit.scope });
    if (edit.projectKey && body.path !== intentionsPath) body.projectKey = edit.projectKey;
    if (endorseAutoAdmission) body.endorseAutoAdmission = true;
    const saved = await write("/api/memory/items", body, endorseAutoAdmission ? "已确认人工背书。" : "已保存记忆文件。");
    if (saved) setEdit(null);
  }

  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 200);
    return () => clearTimeout(timer);
  }, [query]);
  const params = new URLSearchParams();
  if (projectId) params.set("projectId", projectId);
  if (search) params.set("q", search);
  const queryString = params.toString();
  const endpoint = "/api/memory/items" + (queryString ? `?${queryString}` : "");
  const result = useMemoryResource(access.api, endpoint, revision);
  const data = result?.data;
  const groups = new Map();
  const paths = new Set();
  for (const item of data?.items ?? []) {
    if (!item.path || (projectId && item.scope === "global") || paths.has(item.path)) continue;
    paths.add(item.path);
    const directory = item.path.slice(0, item.path.lastIndexOf("/"));
    if (!groups.has(directory)) groups.set(directory, []);
    groups.get(directory).push(item);
  }
  const pathId = useId();
  const contentId = useId();
  const intentions = data?.items?.filter(item => item.path === intentionsPath && (!projectId || item.scope !== "global")) ?? [];

  function openIntention(item) {
    openFile({ path: item.path, evidenceRefs: item.evidenceRefs,
      ...(item.scope === "global" ? {} : { projectId }), intentionId: item.id, scope: item.scope,
      status: item.status, validFrom: item.validFrom });
  }

  return <section aria-label="白盒记忆文件">
    <div className="memory-row memory-toolbar">
      <label>记忆范围 <select value={projectId} disabled={pending} onChange={event => {
        if (!canLeave()) return;
        setProjectId(event.currentTarget.value);
        setEdit(null);
        setSelectedFile(null);
      }}>
        <option value="">全局</option>
        {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label>
      <label>查找文件 <input value={query} onChange={event => setQuery(event.currentTarget.value)} type="search" maxLength={256} /></label>
      {writable && data && (!projectId || data.projectKey) && <button type="button" className="quiet" disabled={pending} onClick={() => {
        if (!canLeave()) return;
        setSelectedFile(null);
        setEdit({ path: projectId ? `projects/${data.projectKey}/facts/` : "system/",
          content: "", original: "", etag: null, projectKey: data.projectKey });
      }}>新建文件</button>}
    </div>
    <LoadState result={result} onRetry={changed} />
    {data?.warnings?.map(warning => <p key={warning} role="status" className="notice">{warning}</p>)}
    {data && groups.size === 0 && <p className="muted">此范围暂无匹配记忆文件。</p>}
    {[...groups].map(([directory, entries]) => <details className="memory-group" key={directory} open>
      <summary>{directory || "记忆根"}</summary>
      <ul className="memory-items">{entries.map(item => <li key={item.path}>
        <button type="button" className="quiet" disabled={pending} aria-pressed={edit?.path === item.path}
          onClick={() => {
            const scoped = item.path !== intentionsPath && item.scope?.startsWith("project:");
            openFile({ path: item.path, evidenceRefs: item.evidenceRefs, admittedBy: item.admittedBy,
              ...(scoped ? { projectId, projectKey: data.projectKey } : {}) });
          }}>
          {item.path.slice(directory.length + (directory ? 1 : 0))}
        </button>
        {item.path === intentionsPath && <ul className="memory-items">{intentions.map(entry =>
          <li key={`${entry.scope}:${entry.id}`}><button type="button" className="quiet" disabled={pending}
            onClick={() => openIntention(entry)}>查看意图：{entry.title}</button></li>)}</ul>}
      </li>)}</ul>
    </details>)}
    {selectedFile && <LoadState result={fullFile} onRetry={() => setSelectedFile({ ...selectedFile, requestId: crypto.randomUUID() })} />}
    {edit && <form className="memory-editor" onSubmit={event => {
      event.preventDefault();
      if (writable) void saveFile();
    }}>
      <label htmlFor={pathId}>文件路径
        <input id={pathId} value={edit.path} required readOnly={edit.etag !== null || !writable} disabled={pending}
          onChange={event => setEdit({ ...edit, path: event.currentTarget.value })} />
      </label>
      <label htmlFor={contentId}>{edit.intentionId ? "意图正文" : "文件正文"}
        <textarea id={contentId} rows={14} value={edit.content} readOnly={!writable} disabled={pending}
          onChange={event => setEdit({ ...edit, content: event.currentTarget.value })} />
      </label>
      {edit.evidenceRefs?.map(ref => <MemoryEvidence key={ref} reference={ref} access={access} />)}
      <div className="actions">
        {writable && <button disabled={pending || (edit.etag !== null && edit.original === edit.content)}>保存记忆文件</button>}
        {writable && edit.admittedBy === "auto_review" &&
          <button type="button" className="quiet" disabled={pending || edit.original !== edit.content} onClick={() => {
            if (window.confirm("已核实这条记忆的全部内容，确认为人工背书？")) void saveFile(true);
          }}>确认为人工背书</button>}
        {writable && edit.intentionId && edit.status === "active" && (!edit.validFrom || edit.validFrom <= new Date().toISOString()) &&
          <button type="button" className="quiet" disabled={pending || edit.original !== edit.content} onClick={async () => {
            if (!window.confirm("将此意图标为过时？")) return;
            const path = `/api/memory/items/${encodeURIComponent(edit.intentionId)}/supersede`;
            const result = await write(path, { path: edit.path, scope: edit.scope, expectedEtag: edit.etag }, "已将意图标为过时。");
            if (result) setEdit(null);
          }}>标为过时</button>}
        <button type="button" className="quiet" disabled={pending} onClick={() => { if (canLeave()) setEdit(null); }}>关闭文件</button>
      </div>
    </form>}
    <WriteNotice notice={notice} />
  </section>;
}

const reviewLabels = {
  approve: "建议批准",
  revise: "建议修订",
  defer: "建议暂缓",
};

const reviewStatusLabels = {
  pending: "待生成审核建议",
  unavailable: "审核建议暂不可用",
  ready: "审核建议已生成",
};

const reviewCriteria = [
  ["批准", "原始证据支持标题和正文，适用范围明确，值得长期复用，且与现有记忆不重复、不冲突。"],
  ["修订后批准", "有可保留的结论，但表述、因果或适用范围需要修正。核对修订稿后再写入。"],
  ["暂缓", "证据不足、冲突待核实，或还没有审核建议。保留提案，补齐材料后再审。"],
  ["驳回", "已确认提案错误、过时或完全重复，且没有值得保留的新信息。"],
];

const proposalKindLabels = { decision: "决策提案", fact: "事实提案", pitfall: "避坑提案", preference: "偏好提案" };
const proposalDecisionLabels = { approve: "已批准", reject: "已驳回", abandoned: "已结清" };

function proposalTitle(item) {
  const fileSlug = item.path.split("/").at(-1)?.slice(0, -3);
  if (item.title && item.title !== fileSlug) return item.title;
  const body = (item.content ?? "").replace(/^\uFEFF?---[ \t]*\r?\n(?:[^\n]*\n)*?---[ \t]*(?:\r?\n|$)/u, "").trim();
  const line = /^#\s+(.+?)\s*$/mu.exec(body)?.[1] ?? body.split(/\r?\n/u, 1)[0];
  if (!line) return proposalKindLabels[item.kind] ?? "记忆提案";
  return line.length <= 120 ? line : `${line.slice(0, 120).toWellFormed()}…`;
}

function InboxProposalReview({ review, label, access, suggestedDraft, adopt, hasEdits, pending }) {
  const ready = review?.status === "ready";
  const reason = review?.reason ?? (review?.status === "pending"
    ? "待生成审核建议。" : "当前没有审核建议，请先核对原始证据。");
  const comparisons = ready ? review.compared ?? review.related : [];
  return <section aria-label="审核建议">
    <h3>{label}</h3>
    <p role="status">{reason}</p>
    {ready && <p className="muted"><time dateTime={review.createdAt}>{new Date(review.createdAt).toLocaleString()}</time></p>}
    {ready && review.citations?.length > 0 && <ul className="memory-items">{review.citations.map(({ claim, ref }) =>
      <li key={JSON.stringify([claim, ref])}>
        <p>{claim}</p>
        <MemoryEvidence reference={ref} access={access} />
      </li>)}</ul>}
    {comparisons?.length > 0 && <>
      <h4>对照条目</h4>
      <ul className="memory-items">{comparisons.map(({ id, title, path }) => <li key={`${path}:${id}`}>
        <strong>{title}</strong><br />
        <code>{path}</code>
        {review.compared && review.related?.some(item => item.id === id && item.path === path) &&
          <p className="muted">模型指出相关</p>}
      </li>)}</ul>
    </>}
    {ready && review.compared?.length === 0 && <p className="muted">本轮无对照条目</p>}
    {suggestedDraft && <div className="memory-review-draft">
      <details>
        <summary>查看建议稿</summary>
        <TextPages text={suggestedDraft} />
        {adopt && hasEdits && <button type="button" className="quiet" disabled={pending}
          onClick={adopt}>用建议稿替换当前草稿</button>}
      </details>
      {adopt && !hasEdits && <button type="button" className="quiet" data-recommended disabled={pending}
        onClick={adopt}>采用建议稿</button>}
    </div>}
  </section>;
}

function InboxProposal({ item, access, writable, revision, changed, selected }) {
  const isSource = item.sourceWorkstationUuid === access.workstationUuid;
  const [edited, setEdited] = useState(null);
  const [previousDraft, setPreviousDraft] = useState(null);
  const [source, setSource] = useState(null);
  const editor = useRef(null);
  const { write, notice, pending } = useMemoryWrite(access, changed);
  const open = selected === item.proposalId;
  const canEdit = isSource && writable && !item.decision;
  const content = edited ?? item.content;
  const hasEdits = content !== item.content;
  const showReview = isSource && !item.decision;
  const review = showReview ? item.review : null;
  const recommendation = review?.status === "ready" && Object.hasOwn(reviewLabels, review.recommendation)
    ? review.recommendation : "defer";
  const reviewStatus = showReview ? reviewStatusLabels[review?.status] ?? "暂无审核建议" : null;
  const reviewLabel = showReview ? reviewLabels[recommendation] : !item.decision ? "到来源工作机审核" : null;
  const suggestedDraft = recommendation === "revise" && review.suggestedContent !== item.content ? review.suggestedContent : undefined;
  const reviewRefs = new Set(review?.status === "ready" ? review.citations?.map(citation => citation.ref) : []);
  const [projectKind, projectLabel] = (item.projectKey ?? item.path.split("/")[1] ?? "").split("~");
  const projectName = item.projectName ?? (projectKind === "local" ? "本地项目" : projectLabel) ?? "未识别项目";
  const status = item.decision ? proposalDecisionLabels[item.decision] ?? "已处理" : "待审";
  async function locateSource() {
    setSource({ pending: true });
    try {
      const entry = await access.findWorkstation(item.sourceWorkstationUuid);
      if (entry) setSource({ entry });
      else setSource({ missing: true });
    } catch (error) {
      setSource({ error: error.message });
    }
  }

  function focusEditor() {
    editor.current?.focus();
  }

  function adoptSuggestedDraft() {
    if (hasEdits) setPreviousDraft(content);
    setEdited(suggestedDraft);
    focusEditor();
  }

  function restoreDraft() {
    setEdited(previousDraft);
    setPreviousDraft(content);
    focusEditor();
  }

  function decide(decision) {
    if (!window.confirm(decision === "approve" ? "批准提案并写入目标记忆文件？" : "驳回并移除此待审提案？")) return;
    const input = { decision, expectedProposalEtag: item.etag, expectedTargetEtag: item.expectedTargetEtag ?? null };
    if (decision === "approve" && hasEdits) input.content = content;
    void write(`/api/memory/inbox/${encodeURIComponent(item.proposalId)}/decide`, input,
      decision === "approve" ? "提案已批准。" : "提案已驳回。");
  }

  return <details className="memory-proposal" open={open || undefined}>
    <summary>
      <ChevronRight className="memory-proposal-chevron" size={16} aria-hidden="true" />
      <span className="memory-proposal-summary">
        <strong>{proposalTitle(item)}</strong>
        <span className="memory-proposal-meta">
          <span>{projectName}</span>
          {item.createdAt && <time dateTime={item.createdAt}>
            {new Date(item.createdAt).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" })}
          </time>}
          <span className="memory-proposal-status">{status}</span>
          {reviewStatus && <span>{reviewStatus}</span>}
          {reviewLabel && <span className="memory-review-label">{reviewLabel}</span>}
        </span>
      </span>
    </summary>
    <div className="memory-editor">
      <p className="muted">目标文件 <code>{item.path}</code><br />
        来源工作机 <code>{item.sourceWorkstationUuid}</code></p>
      {showReview && <InboxProposalReview review={review} label={reviewLabel} access={access} suggestedDraft={suggestedDraft}
        adopt={canEdit && suggestedDraft && content !== suggestedDraft ? adoptSuggestedDraft : null}
        hasEdits={hasEdits} pending={pending} />}
      {canEdit
        ? <label>提案正文<textarea ref={editor} rows={12} value={content} disabled={pending}
          onChange={event => setEdited(event.currentTarget.value)} /></label>
        : <TextPages key={`${item.etag}:${revision}`} text={item.content ?? ""} />}
      {canEdit && hasEdits && <details>
        <summary>查看原提案</summary>
        <TextPages text={item.content ?? ""} />
      </details>}
      {item.evidenceRefs?.filter(ref => !reviewRefs.has(ref)).map(ref => <MemoryEvidence key={ref} reference={ref} access={access} />)}
      {canEdit && hasEdits && review?.status === "ready" && <p className="muted">审核建议针对原提案，批准前请核对当前草稿。</p>}
      {canEdit && <div className="actions">
        {recommendation === "revise" && !suggestedDraft && !hasEdits &&
          <button type="button" className="quiet" data-recommended disabled={pending}
            onClick={focusEditor}>修改正文</button>}
        {previousDraft !== null && content !== previousDraft &&
          <button type="button" className="quiet" disabled={pending} onClick={restoreDraft}>恢复上一稿</button>}
        <button type="button" className="quiet" data-recommended={recommendation === "approve" && !hasEdits ? true : undefined}
          disabled={pending} onClick={() => decide("approve")}>{hasEdits ? "编辑后批准" : "批准提案"}</button>
        <button type="button" className="quiet" data-recommended={recommendation === "defer" ? true : undefined}
          disabled={pending} onClick={event => {
            const proposal = event.currentTarget.closest("details");
            proposal.open = false;
            proposal.querySelector("summary").focus();
          }}>暂缓处理</button>
        <button type="button" className="quiet" disabled={pending} onClick={() => decide("reject")}>驳回提案</button>
      </div>}
      {!isSource && !item.decision && (source?.entry ?
        <a href={`${source.entry.workstation.memoryLink}&proposal=${encodeURIComponent(item.proposalId)}`}>在来源工作机审批</a> : <>
          <button type="button" className="quiet" disabled={source?.pending} onClick={() => void locateSource()}>查找来源工作机</button>
          {(source?.missing || source?.error) && <p role="status">{source.error ?? "来源工作机暂不可达，提案仍待审。"}</p>}
        </>)}
      <WriteNotice notice={notice} />
    </div>
  </details>;
}

const recordKindLabels = { fact: "事实", pitfall: "避坑", decision: "决策", preference: "偏好" };

function RecentAutoAdmissions({ items, access, writable, changed, openFile }) {
  const { write, pending, notice } = useMemoryWrite(access, changed);
  if (!items.length && !notice) return null;
  return <section className="memory-recent-admissions" aria-label="近期自动入库">
    <h3>近期自动入库</h3>
    <ul className="memory-items">{items.map(item => <li key={`${item.scope}:${item.id}`}>
      <div className="memory-row">
        <div>
          <strong>{item.title}</strong>
          <p className="muted">{[recordKindLabels[item.kind] ?? item.kind, item.projectName ?? item.scope?.slice("project:".length),
            item.admittedModel, item.decidedAt && new Date(item.decidedAt).toLocaleString()].filter(Boolean).join(" · ")}</p>
          {item.reviewReason && <p>{item.reviewReason}</p>}
        </div>
        {writable && <div className="actions">
          <button type="button" className="quiet" disabled={pending} onClick={() => openFile({ path: item.path,
            evidenceRefs: item.evidenceRefs, admittedBy: item.admittedBy })}>打开编辑</button>
          <button type="button" className="quiet" disabled={pending} onClick={() => {
            if (!window.confirm(`将「${item.title}」标为过时？`)) return;
            void write(`/api/memory/items/${encodeURIComponent(item.id)}/supersede`,
              { path: item.path, scope: item.scope, expectedEtag: item.etag }, "已将记忆标为过时。");
          }}>标为过时</button>
        </div>}
      </div>
      {item.evidenceRefs?.map(ref => <MemoryEvidence key={ref} reference={ref} access={access} />)}
    </li>)}</ul>
    <WriteNotice notice={notice} />
  </section>;
}

function MemoryInbox({ access, writable, revision, inboxCount, inboxDecisionRevision, changed, selectedProposal, openFile }) {
  const inbox = useMemoryResource(access.api, "/api/memory/inbox", `${revision}:${inboxCount}:${inboxDecisionRevision}`, { keepPrevious: true });
  const items = inbox?.data?.proposals ?? inbox?.data?.items ?? [];
  const automaticDuplicates = inbox?.data?.autoDismissedDuplicates;
  const missingSelected = Boolean(selectedProposal && inbox?.data && !items.some(item => item.proposalId === selectedProposal));
  const decided = useMemoryResource(access.api, missingSelected
    ? `/api/memory/inbox?${new URLSearchParams({ proposalId: selectedProposal })}` : null, revision);
  const selected = (decided?.data?.proposals ?? decided?.data?.items)?.find(item => item.proposalId === selectedProposal);
  const decision = decided?.data?.decision ?? selected?.decision;
  const ordered = (selected && !decision ? [...items, selected] : [...items]).sort((a, b) =>
    Number(Boolean(a.decision)) - Number(Boolean(b.decision)) || (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
  return <><section aria-label="待审收件箱">
    <details className="memory-review-guide">
      <summary>审核标准</summary>
      <dl>{reviewCriteria.map(([action, criterion]) => <React.Fragment key={action}>
        <dt>{action}</dt><dd>{criterion}</dd>
      </React.Fragment>)}</dl>
      <p className="muted">涉及决策或偏好时，查原始决策记录或本人确认。</p>
    </details>
    <button type="button" className="quiet" onClick={changed}>刷新收件箱</button>
    <LoadState result={inbox} onRetry={changed} />
    {inbox?.data && !items.length && !selectedProposal && <p className="muted">暂无待审提案。</p>}
    {missingSelected && (decided?.error ? <LoadState result={decided} onRetry={changed} />
      : decision ? <p role="status">该提案已处理。</p>
        : !decided?.data ? <p role="status">正在核对提案状态…</p>
          : !selected ? <p role="status">当前工作机无此待审提案。</p> : null)}
    {ordered.length > 0 && <ul className="memory-inbox-list">{ordered.map(item => <li key={`${item.proposalId}:${item.etag}`}>
      <InboxProposal item={item} access={access} writable={writable} revision={revision} changed={changed} selected={selectedProposal} />
    </li>)}</ul>}
    {typeof automaticDuplicates === "number" && <details>
      <summary>已自动清理重复提案 {automaticDuplicates} 条</summary>
      <p className="muted">仅清理了与同项目已有有效记忆完全重复的提案。</p>
    </details>}
  </section>
    <RecentAutoAdmissions items={inbox?.data?.recentAutoAdmissions ?? []} access={access} writable={writable}
      changed={changed} openFile={openFile} />
  </>;
}

const workingSections = [
  ["reportedDelivery", "工具报告的近期变更与测试（可能截断）"],
  ["failedAttempts", "已确认失败"],
  ["interruptedAttempts", "执行中断"],
  ["pendingVerification", "状态待核对，可能仍在运行"],
];

function MemoryWorkingState({ access, tasks, revision, changed }) {
  const [taskId, setTaskId] = useState("");
  const result = useMemoryResource(access.api, taskId ? `/api/memory/tasks/${encodeURIComponent(taskId)}/state` : null, revision);
  const data = result?.data?.state ?? result?.data;
  return <section aria-label="任务工作记忆">
    <label>任务 <select value={taskId} onChange={event => setTaskId(event.currentTarget.value)}>
      <option value="">请选择任务</option>
      {tasks.map(task => <option key={task.taskId} value={task.taskId}>{taskDisplayTitle(task)}</option>)}
    </select></label>
    {taskId && <LoadState result={result} onRetry={changed} />}
    {data && <>
      <p><a href={access.workstation.taskLink(taskId)}>{taskDisplayTitle(data) ?? "打开任务"}</a></p>
      {workingSections.map(([key, label]) => <details key={key} open>
        <summary>{label} · {data[key]?.length ?? 0}</summary>
        <ul className="memory-items">{data[key]?.map(item => <li key={item.assignmentId}>
          <strong>{item.toolId}</strong>
          {[item.failureStage, item.summary, item.error, item.resolution].filter(Boolean).map((note, index) => <p key={index}>{note}</p>)}
          {item.truncated && <p className="muted">报告已截断。</p>}
          {item.files?.length > 0 && <ul>{item.files.map(file => <li key={file}><code>{file}</code></li>)}</ul>}
          {item.tests?.length > 0 && <ul>{item.tests.map((test, index) => <li key={index}>
            {test.label} · {test.status === "failed" ? "报告失败" : "报告完成"}{test.exitCode !== undefined && ` · 退出码 ${test.exitCode}`}
          </li>)}</ul>}
          {item.evidenceRef && <MemoryEvidence reference={item.evidenceRef} access={access} />}
        </li>)}</ul>
      </details>)}
    </>}
  </section>;
}

function originalOffset(text, displayOffset) {
  // Textareas collapse CRLF to LF, while result evidence uses the original string offsets.
  let offset = displayOffset;
  for (const match of text.matchAll(/\r\n/gu)) {
    if (match.index >= offset) break;
    offset++;
  }
  return offset;
}

function MemoryClip({ access, tasks, changed }) {
  const [kind, setKind] = useState("result");
  const [taskId, setTaskId] = useState("");
  const [resultId, setResultId] = useState("");
  const [candidateId, setCandidateId] = useState("");
  const [range, setRange] = useState(null);
  const [text, setText] = useState("");
  const { write, pending, notice } = useMemoryWrite(access, changed);
  const taskPath = taskId ? `/api/tasks/${encodeURIComponent(taskId)}` : null;
  const task = useMemoryResource(access.api, kind !== "manual" && taskPath ? `${taskPath}?view=compact&bodies=none` : null);
  const assignments = task?.data?.assignments?.filter(item => item.result?.resultId) ?? [];
  const assignment = assignments.find(item => item.result.resultId === resultId);
  const resultBodyPath = kind === "result" && assignment && typeof assignment.result.text !== "string"
    ? `${taskPath}?${new URLSearchParams({ view: "bodies", ids: assignment.assignmentId })}` : null;
  const resultBody = useMemoryResource(access.api, resultBodyPath);
  const selectedBody = resultBody?.data?.bodies?.find(item => item.assignmentId === assignment?.assignmentId)?.result;
  const result = resultBodyPath ? selectedBody?.resultId === resultId ? selectedBody : null : assignment?.result;
  const candidates = useMemoryResource(access.api, kind === "candidate" && taskPath && resultId
    ? `${taskPath}/results/${encodeURIComponent(resultId)}/material-candidates` : null);
  const candidate = candidates?.data?.candidates?.find(item => item.id === candidateId);
  const clipInput = kind === "manual" ? text.trim() && { content: text } : kind === "candidate"
    ? taskId && resultId && candidate && { taskId, resultId, candidateId }
    : taskId && result && range && { taskId, resultId, ...range };
  return <section aria-label="显式摘录">
    <form className="memory-editor" onSubmit={async event => {
      event.preventDefault();
      if (!clipInput || !window.confirm("将所选内容保存到可同步的记忆摘录？")) return;
      const saved = await write("/api/memory/evidence/clip", clipInput, value => `已保存摘录。${value.evidenceRef ? ` ${value.evidenceRef}` : ""}`);
      if (saved) {
        setText("");
        setRange(null);
        setCandidateId("");
      }
    }}>
      <label>摘录来源 <select value={kind} disabled={pending} onChange={event => {
        setKind(event.currentTarget.value);
        setRange(null);
        setCandidateId("");
      }}>
        <option value="result">结果选段</option>
        <option value="candidate">短期差异候选</option>
        <option value="manual">手工摘录</option>
      </select></label>
      {kind === "manual" ? <label>摘录正文<textarea value={text} onChange={event => setText(event.currentTarget.value)} disabled={pending} /></label> : <>
        <label>任务 <select value={taskId} disabled={pending} onChange={event => {
          setTaskId(event.currentTarget.value);
          setResultId("");
          setCandidateId("");
          setRange(null);
        }}>
          <option value="">请选择任务</option>
          {tasks.map(item => <option key={item.taskId} value={item.taskId}>{taskDisplayTitle(item)}</option>)}
        </select></label>
        {taskId && <LoadState result={task} />}
        {task?.data && <label>结果 <select value={resultId} disabled={pending} onChange={event => {
          setResultId(event.currentTarget.value);
          setCandidateId("");
          setRange(null);
        }}>
          <option value="">请选择结果</option>
          {assignments.map(item => <option value={item.result.resultId} key={item.result.resultId}>
            {item.toolId} · {item.result.resultId.slice(0, 8)}</option>)}
        </select></label>}
        {resultBodyPath && <LoadState result={resultBody} />}
        {kind === "result" && result && <label>选中要摘录的正文
          <textarea aria-label="选中要摘录的正文" value={result.text ?? ""} readOnly onSelect={event => {
            const source = result.text ?? "";
            const selected = {
              start: originalOffset(source, event.currentTarget.selectionStart),
              end: originalOffset(source, event.currentTarget.selectionEnd),
            };
            setRange(isValidSourceRange(source, selected) ? selected : null);
          }} />
          {range && <small className="muted">已选 {range.end - range.start} 个 UTF-16 代码单元</small>}
        </label>}
        {kind === "candidate" && resultId && <LoadState result={candidates} />}
        {kind === "candidate" && candidates?.data && <label>差异候选 <select value={candidateId}
          disabled={pending} onChange={event => setCandidateId(event.currentTarget.value)}>
          <option value="">请选择差异</option>
          {(candidates.data.candidates ?? []).map(item => <option value={item.id} key={item.id}>{item.path} · {item.id}</option>)}
        </select></label>}
        {candidate && <TextPages key={candidate.id} text={candidate.text} />}
      </>}
      <button disabled={pending || !clipInput}>保存摘录</button>
    </form>
    <WriteNotice notice={notice} />
  </section>;
}

function MemoryMaintenance({ result, access, writable, changed }) {
  const { write, pending, notice } = useMemoryWrite(access, changed);
  const data = result?.data;
  const git = data?.git;
  const states = { pending: "待应用", applying: "正在写入", needs_review: "需人工核对" };
  return <section aria-label="索引与维护">
    <LoadState result={result} onRetry={changed} />
    {data && <>
      <p className="muted">工作机 <code>{access.workstationUuid}</code> · {writable ? "可读写" : "只读"}</p>
      {data.ownerDbUuid && <p className="muted">记忆根所属主库 <code>{data.ownerDbUuid}</code></p>}
      {git && <div>
        <h3>Git 同步状态</h3>
        {git.warnings?.map(warning => <p key={warning} role="status" className="notice">{warning}</p>)}
        {git.available ? Object.entries({ status: "状态", diff: "差异", log: "日志" }).map(([key, label]) =>
          <details key={key}><summary>{label}</summary><TextPages text={git[key] ||
            (key === "diff" && git.warnings?.length ? "没有可显示的差异。" : "无输出")} /></details>)
          : <p className="muted">当前记忆根没有可读取的 Git 状态。</p>}
      </div>}
      <div className="actions">
        {(data.canReindex ?? writable) && <button type="button" className="quiet" disabled={pending}
          onClick={() => void write("/api/memory/reindex", {}, "派生索引已重建。")}>重建索引</button>}
        {writable && data.dreaming?.enabled && <button type="button" className="quiet" disabled={pending || data.dreaming.running || Boolean(data.dreaming.pausedReason)}
          onClick={() => void write("/api/memory/dream", {}, "已提交复盘请求。")}>手动触发 Dreaming</button>}
        <button type="button" className="quiet" disabled={pending} onClick={changed}>刷新维护状态</button>
      </div>
      {data.dreaming?.lastRunAt && <p className="muted">上次复盘 {new Date(data.dreaming.lastRunAt).toLocaleString()}</p>}
      {data.dreaming?.pausedReason && <p role="status" className="notice">{data.dreaming.pausedReason}</p>}
      {data.dreaming?.deliveryPaused && !data.dreaming.pausedReason &&
        <p role="status" className="notice">模型多次拒绝本批交付结果，已暂停交付复盘。可手动触发重试，提案审核和轨迹提取仍可运行。</p>}
      {data.dreaming?.running && <p role="status">Dreaming 正在运行。</p>}
      {data.writeIntents?.length > 0 && <div>
        <h3>待结清写意图</h3>
        <ul className="memory-items">{data.writeIntents.map(item => <li key={`${item.actor ?? "owner"}:${item.requestId}`}>
          <strong>{states[item.state] ?? item.state} · {item.actor === "dream-auto" ? "后台自动准入" : item.operation}</strong>
          <p><code>{item.requestId}</code></p>
          {item.resources?.map(resource => <p key={resource} className="muted">{resource}</p>)}
          {item.backupAvailable && <p className="muted">有写前备份。</p>}
          {writable && item.state === "needs_review" && <div className="actions">
            {[
              ["applied", "确认全部效果已落盘", "已人工核对文件及备份，确认本次写入全部落盘？"],
              ["keep_current", "保留现状并结清", "确认保留当前文件并结束该写请求？"],
            ].map(([resolution, label, confirm]) => <button type="button" className="quiet" key={resolution} disabled={pending}
              onClick={() => {
                if (window.confirm(confirm)) void write(`/api/memory/write-intents/${encodeURIComponent(item.requestId)}/resolve`,
                  { resolution, ...(item.actor === "dream-auto" ? { originalActor: item.actor } : {}) }, "已结清写意图。");
              }}>{label}</button>)}
          </div>}
        </li>)}</ul>
      </div>}
    </>}
    <WriteNotice notice={notice} />
  </section>;
}

const sections = {
  files: "白盒文件",
  inbox: "待审收件箱",
  task: "任务工作记忆",
  clip: "显式摘录",
  maintenance: "索引与维护",
};

export function MemoryCenter({ memoryAccess, projects, tasks, inboxCount, inboxDecisionRevision, onMemoryChange, selectedProposal }) {
  const [view, setView] = useState(() => {
    const tab = selectedProposal ? "inbox" : "files";
    return { tab, visited: new Set([tab]) };
  });
  const { tab, visited } = view;
  const [revision, setRevision] = useState(0);
  const [fileRequest, setFileRequest] = useState(null);
  const startupProblem = memoryAccess.indexProblem;
  const overviewRevision = JSON.stringify([revision, startupProblem?.recoveryId, startupProblem?.canRecover, startupProblem?.action]);
  const overview = useMemoryResource(memoryAccess.api, "/api/memory/overview", overviewRevision);
  const indexProblem = overview?.data ? overview.data.indexProblem : startupProblem;
  const writable = overview?.data?.writable ?? memoryAccess.writable;
  function changed() {
    setRevision(value => value + 1);
    onMemoryChange();
  }
  function showTab(tab) {
    setView(previous => ({ tab, visited: new Set([...previous.visited, tab]) }));
  }
  const recovery = useMemoryWrite(memoryAccess, changed, { onFailure: changed, send: requestIndexRecovery });
  const [recoveryAttempt, setRecoveryAttempt] = useState(null);
  return <div className="memory-center">
    <PendingMemoryWrites access={memoryAccess} changed={changed} canRetry={!indexProblem} />
    {indexProblem ? <section aria-labelledby="memory-index-recovery">
      <h3 id="memory-index-recovery">记忆索引暂不可用</h3>
      <p role="alert">{indexProblem.message}</p>
      {overview?.data?.canReindex === true && indexProblem.recoveryId && <>
        {indexProblem.action === "rebuild" && <p>重建会先保留旧索引和日志，再从任务记录和记忆文件生成新索引。</p>}
        <button type="button" className="quiet" disabled={recovery.pending}
          onClick={() => {
            setRecoveryAttempt(indexProblem.recoveryId);
            void recovery.write("/api/memory/index-recovery", { recoveryId: indexProblem.recoveryId },
              indexProblem.action === "rebuild" ? "索引已重建，记忆搜索已恢复。" : "记忆索引已恢复。");
          }}>{indexProblem.action === "rebuild" ? "备份并重建索引" : "重试打开索引"}</button>
      </>}
      <LoadState result={overview} onRetry={changed} />
      {recoveryAttempt === indexProblem.recoveryId && <WriteNotice notice={recovery.notice} />}
    </section> : <>
      {recovery.notice?.text && <WriteNotice notice={recovery.notice} />}
      <nav aria-label="记忆中心栏目" className="memory-tabs">
        {Object.entries(sections).filter(([key]) => key !== "clip" || writable).map(([key, label]) =>
          <button type="button" className="quiet" aria-pressed={tab === key}
            key={key} onClick={() => showTab(key)}>{label}</button>)}
      </nav>
      {visited.has("files") && <div hidden={tab !== "files"}><MemoryFiles access={memoryAccess} writable={writable}
        projects={projects} revision={revision} changed={changed} fileRequest={fileRequest} onFileRequest={opened => {
          setFileRequest(null);
          if (opened) showTab("files");
        }} /></div>}
      {visited.has("inbox") && <div hidden={tab !== "inbox"}><MemoryInbox access={memoryAccess} writable={writable}
        revision={revision} inboxCount={inboxCount} inboxDecisionRevision={inboxDecisionRevision} changed={changed} selectedProposal={selectedProposal} openFile={file => {
          setFileRequest(file);
          setView(previous => previous.visited.has("files") ? previous : { ...previous, visited: new Set([...previous.visited, "files"]) });
        }} /></div>}
      {visited.has("task") && <div hidden={tab !== "task"}><MemoryWorkingState access={memoryAccess} tasks={tasks}
        revision={revision} changed={changed} /></div>}
      {visited.has("clip") && writable && <div hidden={tab !== "clip"}><MemoryClip access={memoryAccess} tasks={tasks} changed={changed} /></div>}
      {visited.has("maintenance") && <div hidden={tab !== "maintenance"}><MemoryMaintenance result={overview} access={memoryAccess}
        writable={writable} changed={changed} /></div>}
    </>}
  </div>;
}
