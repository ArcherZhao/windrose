import React, { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import ChevronRight from "lucide-react/icons/chevron-right";
import { diffWords } from "diff";
import { isValidSourceRange } from "../../src/handoff.ts";
import { MemoryEvidence } from "./context-inspector.jsx";
import { TextPages } from "./handoff-preview.jsx";
import { abandonPendingMemoryWrite, checkMemoryWrite, expectedWorkstationHeader, memoryPendingChanged, pendingMemoryWrites, retryPendingMemoryWrite,
  useMemoryResource, writeMemory } from "./memory-client.js";
import "./memory.css";
import { taskDisplayTitle } from "./workspace-navigation.jsx";
import { sameTargetKind } from "./dispatch-targets.js";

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
  const [{ projectId, kind }, setScope] = useState({ projectId: "" });
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [edit, setEdit] = useState(null);
  const [selectedFile, setSelectedFile] = useState(null);
  const { write, pending, notice } = useMemoryWrite(access, changed);
  const project = projects.find(item => item.id === projectId && sameTargetKind(item, kind));
  const scopeUnavailable = Boolean(projectId && !project);
  const unavailable = file => Boolean(file?.projectId &&
    !projects.some(item => item.id === file.projectId && sameTargetKind(item, file.kind)));
  const editUnavailable = unavailable(edit);
  const fileUnavailable = unavailable(selectedFile);
  const fullFile = useMemoryResource(access.api, selectedFile && !fileUnavailable
    ? `/api/memory/file?${new URLSearchParams({ path: selectedFile.path,
      ...(selectedFile.projectId ? { projectId: selectedFile.projectId } : {}),
      ...(selectedFile.kind === "assistant" ? { kind: "assistant" } : {}),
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
    if (!edit || editUnavailable) return;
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
  if (kind === "assistant") params.set("kind", "assistant");
  if (search) params.set("q", search);
  const queryString = params.toString();
  const endpoint = "/api/memory/items" + (queryString ? `?${queryString}` : "");
  const result = useMemoryResource(access.api, scopeUnavailable ? null : endpoint, revision);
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
      ...(item.scope === "global" ? {} : { projectId, kind }), intentionId: item.id, scope: item.scope,
      status: item.status, validFrom: item.validFrom });
  }

  return <section aria-label="白盒记忆文件">
    <div className="memory-row memory-toolbar">
      <label>记忆范围 <select value={scopeUnavailable ? "*" : projectId} disabled={pending} onChange={event => {
        if (!canLeave()) return;
        const nextId = event.currentTarget.value;
        setScope({ projectId: nextId, kind: projects.find(item => item.id === nextId)?.kind });
        setEdit(null);
        setSelectedFile(null);
      }}>
        <option value="">全局</option>
        {scopeUnavailable && <option value="*" disabled>原项目不可用</option>}
        {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label>
      <label>查找文件 <input value={query} onChange={event => setQuery(event.currentTarget.value)} type="search" maxLength={256} /></label>
      {writable && data && (!projectId || data.projectKey) && <button type="button" className="quiet" disabled={pending} onClick={() => {
        if (!canLeave()) return;
        setSelectedFile(null);
        setEdit({ path: projectId ? `projects/${data.projectKey}/facts/` : "system/",
          content: "", original: "", etag: null, projectKey: data.projectKey, projectId, kind });
      }}>新建文件</button>}
    </div>
    {scopeUnavailable ? <p role="alert">原记忆范围不可用，请重新选择。</p> : <LoadState result={result} onRetry={changed} />}
    {data?.warnings?.map(warning => <p key={warning} role="status" className="notice">{warning}</p>)}
    {data && groups.size === 0 && <p className="muted">此范围暂无匹配记忆文件。</p>}
    {[...groups].map(([directory, entries]) => <details className="memory-group" key={directory} open>
      <summary>{directory || "记忆根"}</summary>
      <ul className="memory-items">{entries.map(item => <li key={item.path}>
        <button type="button" className="quiet" disabled={pending} aria-pressed={edit?.path === item.path}
          onClick={() => {
            const scoped = item.path !== intentionsPath && item.scope?.startsWith("project:");
            openFile({ path: item.path, evidenceRefs: item.evidenceRefs, admittedBy: item.admittedBy,
              ...(scoped ? { projectId, kind, projectKey: data.projectKey } : {}) });
          }}>
          {item.path.slice(directory.length + (directory ? 1 : 0))}
        </button>
        {item.path === intentionsPath && <ul className="memory-items">{intentions.map(entry =>
          <li key={`${entry.scope}:${entry.id}`}><button type="button" className="quiet" disabled={pending}
            onClick={() => openIntention(entry)}>查看意图：{entry.title}</button></li>)}</ul>}
      </li>)}</ul>
    </details>)}
    {selectedFile && (fileUnavailable ? <p role="alert">原记忆范围不可用，请重新选择。</p> :
      <LoadState result={fullFile} onRetry={() => setSelectedFile({ ...selectedFile, requestId: crypto.randomUUID() })} />)}
    {edit && <form className="memory-editor" onSubmit={event => {
      event.preventDefault();
      if (writable && !editUnavailable) void saveFile();
    }}>
      {editUnavailable && <p role="alert">原记忆范围不可用，草稿已保留。</p>}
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
        {writable && <button disabled={pending || editUnavailable || (edit.etag !== null && edit.original === edit.content)}>保存记忆文件</button>}
        {writable && edit.admittedBy === "auto_review" &&
          <button type="button" className="quiet" disabled={pending || editUnavailable || edit.original !== edit.content} onClick={() => {
            if (window.confirm("已核实这条记忆的全部内容，确认为人工背书？")) void saveFile(true);
          }}>确认为人工背书</button>}
        {writable && edit.intentionId && edit.status === "active" && (!edit.validFrom || edit.validFrom <= new Date().toISOString()) &&
          <button type="button" className="quiet" disabled={pending || editUnavailable || edit.original !== edit.content} onClick={async () => {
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

// Review recommendations that come with a next step; "check" and missing reviews leave the reviewer to judge.
const suggestedActions = { confirm: "需要你确认", revise: "采用修订稿", approve: "可直接批准", reject: "建议驳回" };
const reviewActions = { ...suggestedActions, undecided: "需要你判断", remote: "到来源工作机审核", decided: "已处理" };
const reviewGroupOrder = Object.keys(reviewActions);

const reviewGuide = [
  ["需要你确认", "决策、偏好和纠偏类提案只有你能判断。内容符合你的意思就批准，不符合就驳回。"],
  ["采用修订稿", "原稿有可保留的结论，但范围、因果或时点表述需要修正。看过差异后采用修订稿并批准，也可以在修订稿上再改。"],
  ["可直接批准", "证据支持正文，范围清楚，与已有记忆不重复。读一遍正文后批准。"],
  ["建议驳回", "证据不足、只是某一时刻的状态，或与已有记忆重复。确认后驳回。"],
  ["需要你判断", "审核建议还没生成、生成失败，或自动审核无法核验证据和项目归属，所以不突出任何按钮。展开证据自己判断；证据读不到或来自其他项目时应驳回。"],
];

const proposalKindLabels = { decision: "决策", fact: "事实", pitfall: "避坑", preference: "偏好" };
const proposalDecisionLabels = { approve: "已批准", reject: "已驳回", abandoned: "已结清" };
const proposalFrontmatter = /^﻿?---[ \t]*\r?\n(?:[^\n]*\n)*?---[ \t]*(?:\r?\n|$)/u;
const wordSegmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("zh", { granularity: "word" }) : undefined;

function splitProposal(content = "") {
  const header = proposalFrontmatter.exec(content)?.[0] ?? "";
  return [header, content.slice(header.length)];
}

function displayBody(content) {
  return splitProposal(content)[1].replace(/^\s*\n/u, "");
}

function proposalTitle(item) {
  const fileSlug = item.path.split("/").at(-1)?.slice(0, -3);
  if (item.title && item.title !== fileSlug) return item.title;
  const body = displayBody(item.content).trim();
  const line = /^#\s+(.+?)\s*$/mu.exec(body)?.[1] ?? body.split(/\r?\n/u, 1)[0];
  if (!line) return `${proposalKindLabels[item.kind] ?? "记忆"}提案`;
  return line.length <= 120 ? line : `${line.slice(0, 120).toWellFormed()}…`;
}

function proposalReview(item, isSource) {
  if (item.decision) return { action: "decided", label: proposalDecisionLabels[item.decision] ?? "已处理" };
  if (!isSource) return { action: "remote", reason: "这条提案由另一台工作机生成，需要在那台工作机上审批。" };
  const review = item.review;
  if (review?.status === "ready" && Object.hasOwn(suggestedActions, review.recommendation)) {
    return { action: review.recommendation, reason: review.reason, review };
  }
  const reason = review?.status === "pending" ? "审核建议还在生成，可以稍后刷新，也可以现在展开证据自己判断。"
    : review?.status === "unavailable" ? `审核建议暂不可用${review.reason ? `：${review.reason}` : "。"}请展开证据自己判断。`
      : review?.status === "ready" ? review.reason : "这条提案没有审核建议，请展开证据自己判断。";
  return { action: "undecided", reason, review: review?.status === "ready" ? review : undefined };
}

function ProposalDiff({ before, after }) {
  const parts = diffWords(before, after, wordSegmenter ? { intlSegmenter: wordSegmenter } : undefined);
  const kept = parts.reduce((total, part) => total + (part.added || part.removed ? 0 : part.value.length), 0);
  // A rewrite that keeps little of the original reads better as two versions than as interleaved edits.
  if (kept < Math.max(before.length, after.length) * 0.4) {
    return <div className="memory-proposal-versions">
      <section aria-label="原稿"><h4>原稿</h4><p className="memory-proposal-body">{before}</p></section>
      <section aria-label="修订稿"><h4>修订稿</h4><p className="memory-proposal-body">{after}</p></section>
    </div>;
  }
  return <section aria-label="修订差异">
    <h4>修订差异 <span className="muted">删除线为原稿内容，下划线为修订稿新增</span></h4>
    <p className="memory-proposal-body memory-diff">{parts.map((part, index) => part.added ? <ins key={index}>{part.value}</ins>
      : part.removed ? <del key={index}>{part.value}</del> : <span key={index}>{part.value}</span>)}</p>
  </section>;
}

function ProposalDetails({ item, review, access, revision }) {
  const cited = new Set(review?.citations?.map(citation => citation.ref) ?? []);
  const comparisons = review?.compared ?? review?.related ?? [];
  return <details className="memory-proposal-details">
    <summary>依据与详情</summary>
    {review?.citations?.length > 0 && <>
      <h4>审核核对过的断言</h4>
      <ul className="memory-items">{review.citations.map(({ claim, ref }) => <li key={JSON.stringify([claim, ref])}>
        <p>{claim}</p>
        <MemoryEvidence reference={ref} access={access} />
      </li>)}</ul>
    </>}
    {item.evidenceRefs?.some(ref => !cited.has(ref)) && <>
      <h4>{cited.size ? "其他证据" : "证据"}</h4>
      {item.evidenceRefs.filter(ref => !cited.has(ref)).map(ref => <MemoryEvidence key={ref} reference={ref} access={access} />)}
    </>}
    {comparisons.length > 0 && <>
      <h4>本轮对照的已有记忆</h4>
      <ul className="memory-items">{comparisons.map(({ id, title, path }) => <li key={`${path}:${id}`}>
        <strong>{title}</strong><br />
        <code>{path}</code>
        {review.compared && review.related?.some(entry => entry.id === id && entry.path === path) &&
          <p className="muted">审核认为与提案相关</p>}
      </li>)}</ul>
    </>}
    <h4>提案文件</h4>
    <p className="muted">目标文件 <code>{item.path}</code><br />
      来源工作机 <code>{item.sourceWorkstationUuid}</code>
      {review?.createdAt && <><br />审核时间 <time dateTime={review.createdAt}>{new Date(review.createdAt).toLocaleString()}</time></>}</p>
    <TextPages key={`${item.etag}:${revision}`} text={item.content ?? ""} />
  </details>;
}

function InboxProposal({ item, access, writable, revision, changed, selected }) {
  const isSource = item.sourceWorkstationUuid === access.workstationUuid;
  const [draft, setDraft] = useState(null);
  const [source, setSource] = useState(null);
  const { write, notice, pending } = useMemoryWrite(access, changed);
  const open = selected === item.proposalId;
  const canEdit = isSource && writable && !item.decision;
  const { action, label: decisionLabel, reason, review } = proposalReview(item, isSource);
  const label = decisionLabel ?? reviewActions[action];
  const body = displayBody(item.content);
  const suggested = action === "revise" && review.suggestedContent && review.suggestedContent !== item.content
    ? review.suggestedContent : undefined;
  // The header is fixed when editing starts, so typing never moves text between header and body.
  const editing = draft !== null;
  const draftContent = editing ? draft.header + draft.body : null;
  const hasEdits = editing && draftContent !== item.content;
  // Duplicates and unresolved conflicts both need the existing entry in view to act on.
  const related = action === "reject" || action === "undecided" ? review?.related ?? [] : [];
  const [projectKind, projectLabel] = (item.projectKey ?? item.path.split("/")[1] ?? "").split("~");
  const projectName = item.projectName ?? (projectKind === "local" ? "本地项目" : projectLabel) ?? "未识别项目";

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

  function edit(content) {
    if (hasEdits && content !== draftContent && !window.confirm("替换当前修改？")) return;
    // Blank lines after the header belong to the separator, so the editor starts at the first line of text.
    const [header, rest] = splitProposal(content);
    const separator = /^\s*\n/u.exec(rest)?.[0] ?? "";
    setDraft({ header: header + separator, body: rest.slice(separator.length) });
  }

  async function decide(decision, content) {
    const changedContent = decision === "approve" && content !== undefined && content !== item.content;
    const message = decision === "reject" ? "驳回并移除这条提案？"
      : changedContent ? "按修改后的内容批准并写入记忆？" : "批准并写入记忆？";
    if (!window.confirm(message)) return;
    const input = { decision, expectedProposalEtag: item.etag, expectedTargetEtag: item.expectedTargetEtag ?? null };
    if (changedContent) input.content = content;
    const result = await write(`/api/memory/inbox/${encodeURIComponent(item.proposalId)}/decide`, input,
      decision === "approve" ? "提案已批准。" : "提案已驳回。");
    if (result) setDraft(null);
  }

  const approve = () => void decide("approve");
  const reject = () => void decide("reject");
  const editOriginal = () => edit(item.content);
  const actionsByReview = {
    revise: suggested ? [
      ["采用修订稿并批准", () => void decide("approve", suggested), true],
      ["在修订稿上修改", () => edit(suggested)],
      ["按原稿批准", approve],
      ["驳回", reject],
    ] : [
      ["修改正文", editOriginal, true],
      ["按原稿批准", approve],
      ["驳回", reject],
    ],
    approve: [["批准", approve, true], ["修改后批准", editOriginal], ["驳回", reject]],
    confirm: [["是，批准入库", approve, true], ["不是，驳回", reject], ["修改后批准", editOriginal]],
    reject: [["驳回", reject, true], ["仍然批准", approve], ["修改后批准", editOriginal]],
  };
  const actions = editing ? [
    [hasEdits ? "按修改后的内容批准" : "批准", () => void decide("approve", draftContent), true],
    suggested && draftContent !== suggested && ["改用修订稿", () => edit(suggested)],
    ["放弃修改", () => { if (!hasEdits || window.confirm("放弃当前修改？")) setDraft(null); }],
    ["驳回", reject],
  ].filter(Boolean) : actionsByReview[action] ?? [["批准", approve], ["修改后批准", editOriginal], ["驳回", reject]];

  return <details className="memory-proposal" open={open || undefined}>
    <summary>
      <ChevronRight className="memory-proposal-chevron" size={16} aria-hidden="true" />
      <span className="memory-proposal-summary">
        <span className="memory-proposal-heading">
          <strong>{proposalTitle(item)}</strong>
          <span className="memory-review-label" data-action={action}>{label}</span>
        </span>
        <span className="memory-proposal-meta">
          <span>{projectName}</span>
          {proposalKindLabels[item.kind] && <span>{proposalKindLabels[item.kind]}</span>}
          {item.createdAt && <time dateTime={item.createdAt}>
            {new Date(item.createdAt).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" })}
          </time>}
        </span>
        {reason && <span className="memory-proposal-reason">{reason}</span>}
      </span>
    </summary>
    <div className="memory-editor">
      {reason && <section aria-label="审核建议" className="memory-review-advice" data-action={action}>
        <p><strong>{label}</strong> {reason}</p>
        {related.length > 0 && <ul>{related.map(entry => <li key={`${entry.path}:${entry.id}`}>
          {action === "reject" ? "已有记忆" : "需对照的已有记忆"}：<strong>{entry.title}</strong> <code>{entry.path}</code></li>)}</ul>}
      </section>}
      {editing
        ? <label>提案正文<textarea autoFocus rows={10} value={draft.body} disabled={pending}
          onChange={event => setDraft({ ...draft, body: event.currentTarget.value })} /></label>
        : suggested ? <ProposalDiff before={body} after={displayBody(suggested)} />
          : <section aria-label="提案正文"><p className="memory-proposal-body">{body}</p></section>}
      {canEdit && <div className="actions">{actions.map(([text, onClick, recommended]) =>
        <button key={text} type="button" className="quiet" data-recommended={recommended || undefined} disabled={pending}
          onClick={onClick}>{text}</button>)}</div>}
      {action === "remote" && (source?.entry ?
        <a href={`${source.entry.workstation.memoryLink}&proposal=${encodeURIComponent(item.proposalId)}`}>在来源工作机审批</a> : <>
          <button type="button" className="quiet" disabled={source?.pending} onClick={() => void locateSource()}>查找来源工作机</button>
          {(source?.missing || source?.error) && <p role="status">{source.error ?? "来源工作机暂不可达，提案仍待审。"}</p>}
        </>)}
      <WriteNotice notice={notice} />
      <ProposalDetails item={item} review={review} access={access} revision={revision} />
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
  const listed = selected && !decision ? [...items, selected] : [...items];
  const groups = new Map();
  for (const item of listed.sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0))) {
    const action = proposalReview(item, item.sourceWorkstationUuid === access.workstationUuid).action;
    groups.set(action, [...groups.get(action) ?? [], item]);
  }
  const ordered = reviewGroupOrder.filter(action => groups.has(action));
  return <><section aria-label="待审收件箱">
    <div className="memory-inbox-toolbar">
      {ordered.length > 0 && <p className="memory-inbox-counts">{ordered.map(action =>
        <span key={action} data-action={action}>{reviewActions[action]} {groups.get(action).length}</span>)}</p>}
      <button type="button" className="quiet" onClick={changed}>刷新收件箱</button>
    </div>
    <details className="memory-review-guide">
      <summary>各类建议怎么处理</summary>
      <dl>{reviewGuide.map(([action, guide]) => <React.Fragment key={action}>
        <dt>{action}</dt><dd>{guide}</dd>
      </React.Fragment>)}</dl>
      <p className="muted">不想现在处理的提案收起即可，它会留在收件箱里。</p>
    </details>
    <LoadState result={inbox} onRetry={changed} />
    {inbox?.data && !items.length && !selectedProposal && <p className="muted">暂无待审提案。</p>}
    {missingSelected && (decided?.error ? <LoadState result={decided} onRetry={changed} />
      : decision ? <p role="status">该提案已处理。</p>
        : !decided?.data ? <p role="status">正在核对提案状态…</p>
          : !selected ? <p role="status">当前工作机无此待审提案。</p> : null)}
    {/* One keyed list keeps a proposal mounted, with its draft and expanded state, when a new review moves it to
        another group. */}
    {ordered.length > 0 && <ul className="memory-inbox-list">{ordered.flatMap(action => [
      <li key={`group:${action}`} role="presentation" className="memory-inbox-heading">
        <h3>{reviewActions[action]} <span className="muted">{groups.get(action).length}</span></h3>
      </li>,
      ...groups.get(action).map(item => <li key={`${item.proposalId}:${item.etag}`}>
        <InboxProposal item={item} access={access} writable={writable} revision={revision} changed={changed} selected={selectedProposal} />
      </li>),
    ])}</ul>}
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
