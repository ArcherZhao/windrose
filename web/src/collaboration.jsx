import React, { memo, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import ChevronRight from "lucide-react/icons/chevron-right";
import { ToolIcon } from "./tool-icon.jsx";
import ArrowUpLeft from "lucide-react/icons/arrow-up-left";
import X from "lucide-react/icons/x";
import { branchSummary, anyOverlap, revisionStatus, sourceExcerpt, stateText, collaborationFeedback, collaborationActionLabel } from "./collaboration.js";
import { TextPages } from "./handoff-preview.jsx";
import "./collaboration.css";

const kindLabels = { handoff: "结果交接", review: "独立审稿", fork: "历史分叉", revision: "审稿修订" };
const verdictLabels = { PASS: "通过", CONCERNS: "有待核对的问题", BLOCK: "发现阻塞问题" };
const childStates = { running: "执行中", requires_action: "等待操作", idle: "已停止执行", unknown: "待确认", disconnected: "待确认" };
const shortText = text => typeof text === "string" ? text.slice(0, 160).replace(/\s+/g, " ").trim() : "";
const idOf = entry => entry.item.assignmentId;
function AgentIcon({ entry }) {
  return <span className="collaboration-icon" aria-hidden="true">
    <ToolIcon tool={{ id: entry.item.toolId, name: entry.toolName }}/>
  </span>;
}
function statusTone(item) {
  return item.cancelledAt || ["failed", "interrupted"].includes(item.state) ? "error" :
    item.state === "needs_check" || item.state === "queued" ? "pending" : item.state === "succeeded" ? "done" : "active";
}
function describe(projection, entry) {
  const scope = projection.scopeFor(idOf(entry));
  const session = scope?.session;
  return session ? `${session.name} · ${entry.toolName} · 第 ${projection.turns.get(idOf(entry))} 轮` :
    `${entry.toolName} · 第 ${entry.turn ?? "?"} 次派发`;
}
function InstructionSummary({ projection, entry, fallback = "" }) {
  const id = idOf(entry);
  const reader = projection.reader;
  const subscribe = useCallback(listener => reader && entry.item.bodiesLoaded === false ?
    reader.subscribe(id, listener) : () => {}, [reader, entry, id]);
  return useSyncExternalStore(subscribe, () =>
    shortText(projection.bodyFor(id)?.instruction ?? entry.item.instruction) || fallback);
}
function useCollaborationFeedback(projection, store, taskId) {
  const source = collaborationFeedback(projection, store, taskId);
  return useSyncExternalStore(source.subscribe, source.getSnapshot);
}
export function useCollaborationVisible(projection, store, taskId) {
  const source = collaborationFeedback(projection, store, taskId);
  return useSyncExternalStore(source.subscribe, () => {
    if (projection.visible) return true;
    const feedback = source.getSnapshot();
    return feedback.countsById.size > 0 || feedback.childrenById.size > 0;
  });
}
function goto(onNavigate, entry, originId, extra = {}) {
  onNavigate?.(idOf(entry), { originId, ...extra });
}
function SourceLink({ entry, projection, onNavigate, id, resultId, children }) {
  return <button type="button" className="collaboration-link" id={id} onClick={() =>
    goto(onNavigate, entry, id, resultId ? {resultId} : {})}>{children ?? describe(projection, entry)}</button>;
}

function RevisionDetails({ projection, edge }) {
  const entry = edge?.target;
  if (!entry) return null;
  const review = edge.source;
  const original = projection.byId.get(review.item.review?.sourceAssignmentId);
  return <small>{revisionStatus(entry.item, review, original).label}
    {" · "}{entry.item.revisionQuoteKind === "full" ? "引用审稿原文" : "从该审稿发起"}</small>;
}
function DraftState({ draft, pending }) {
  if (!pending && !draft) return null;
  return <span className="collaboration-draft"><span>{pending ? "修订提交待核对" : "意见留在草稿中 · 未发送"}</span>
    <small>暂无目标派发记录</small></span>;
}
function RelationCaption({ projection, edge }) {
  if (!edge) return null;
  if (edge.kind === "revision") {
    return <span>{revisionStatus(edge.target.item, edge.source,
      projection.byId.get(edge.source.item.review?.sourceAssignmentId)).label}</span>;
  }
  return <span>{kindLabels[edge.kind]}{edge.kind === "fork" && edge.target.item.forkCursorId ? " · 已记录分叉点" : ""} · 来自 {describe(projection, edge.source)}</span>;
}

function ChildNodes({ entry, children = [], onNavigate }) {
  const parentKeys = new Set(children.map(child => child.childKey));
  const byParent = new Map();
  for (const child of children) {
    const parent = parentKeys.has(child.parentKey) && child.parentKey !== child.childKey ? child.parentKey : null;
    if (!byParent.has(parent)) byParent.set(parent, []);
    byParent.get(parent).push(child);
  }
  const visited = new Set();
  const rows = [];
  function add(child, depth) {
    if (visited.has(child.childKey)) return;
    visited.add(child.childKey);
    const id = `collaboration-child-${idOf(entry)}-${child.childKey}`;
    rows.push(<button className="collaboration-node collaboration-child" type="button" key={child.childKey} id={id}
      style={{"--child-depth":Math.min(2, depth)}} onClick={() => goto(onNavigate, entry, id, {childKey:child.childKey})}>
      <b>{child.title || child.description || "子 Agent"}</b>
      <small>子 Agent · {childStates[child.state] ?? "待确认"}</small>
    </button>);
    for (const item of byParent.get(child.childKey) ?? []) add(item, depth + 1);
  }
  for (const child of byParent.get(null) ?? []) add(child, 0);
  for (const child of children) add(child, 0);
  return rows.length ? <div className="collaboration-children" aria-label="子 Agent">{rows}</div> : null;
}

// Selection, draft and feedback props are specific to this row. A neighboring
// body's update only reaches its own summary subscription, not the rail.
const RailPoint = memo(function RailPoint({ entry, projection, selected, actionLabel, children, draft, pending, onNavigate,
  related, depth, nestedGraph, nestedSelectedId }) {
  const id = idOf(entry), { item } = entry;
  const node = projection.scopeFor(id);
  const relations = projection.incoming.get(id) ?? [];
  const revision = relations.find(edge => edge.kind === "revision");
  const relationship = revision ?? relations[0];
  const isBack = revision && revisionStatus(item, revision.source,
    projection.byId.get(revision.source.item.review?.sourceAssignmentId)).joinedOriginal;
  const title = item.review ? `请 ${entry.toolName} 审稿` : revision ? "带意见修订" :
    node.type === "unassigned" ? `${item.state === "failed" ? "启动失败" : "待确认会话"} · 第 ${entry.turn} 次派发` :
    <InstructionSummary projection={projection} entry={entry} fallback={`第 ${projection.turns.get(id)} 轮`}/>;
  return <div className={`collaboration-point${relationship ? " has-relation" : ""}${item.review ? " review-point" : ""}`}
    data-relation={relationship?.kind}>
    <button className="collaboration-node"
      id={`collaboration-node-${id}`} type="button" aria-current={selected ? "location" : undefined}
      data-state={actionLabel && statusTone(item) !== "error" ? "pending" : statusTone(item)} onClick={() => goto(onNavigate, entry, `collaboration-node-${id}`)}>
      <b><AgentIcon entry={entry}/>{isBack && <ArrowUpLeft size={14} aria-label="已确认回流" />}
        <span>{title}</span>{selected && <em>当前</em>}</b>
      <small>{describe(projection, entry)} · {stateText(item)}{actionLabel && ` · ${actionLabel}`}</small>
      {item.review?.parsedVerdict && <small>{verdictLabels[item.review.parsedVerdict] ?? item.review.parsedVerdict}</small>}
      {relationship && <small className={relationship.kind !== "revision" ? "sr-only" : undefined}><RelationCaption projection={projection} edge={relationship}/></small>}
      {projection.missing.has(id) && <small>来源不可定位</small>}
      {item.hasExternalHandoff && <small>跨机交接</small>}
    </button>
    {relations.map(edge => <div className="collaboration-edge-source" key={edge.kind+edge.sourceId}>
      <span>{edge.kind === "fork" && item.forkCursorId ? "已记录分叉点" : kindLabels[edge.kind]}</span>
      <SourceLink projection={projection} entry={edge.source} onNavigate={onNavigate}
        id={`collaboration-source-${id}-${edge.kind}`}/>
    </div>)}
    <ChildNodes entry={entry} children={children} onNavigate={onNavigate}/>
    <DraftState draft={draft} pending={pending}/>
    {related?.length > 0 && (depth < 1 ? related.map(child => <RailScope key={child.key}
      node={child} depth={depth + 1} graph={nestedGraph}
      selectedId={projection.scopeFor(nestedSelectedId) === child ? nestedSelectedId : undefined}/>) :
      <details className="collaboration-further" id={`collaboration-further-${id}`}>
        <summary>另有 {related.length} 个后续</summary>
        {related.map(child => <button className="collaboration-node" key={child.key}
          type="button" id={`collaboration-next-${idOf(child.entries[0])}`}
          onClick={() => goto(onNavigate, child.entries[0], `collaboration-next-${idOf(child.entries[0])}`)}>
          {describe(projection, child.entries[0])}<ChevronRight size={14}/>
        </button>)}
      </details>)}
  </div>;
});

// Scope identity and graph inputs are stable across a selection-only change.
// Forward the current selection just to the scope containing the selected row
// and, when it is displayed as a direct branch, its hosting scope and row.
const RailScope = memo(function RailScope({ node, depth = 0, graph, selectedId }) {
  const { projection, feedback, draftReviewId, pendingReviewIds, onNavigate } = graph;
  const selectedScope = projection.scopeFor(selectedId);
  const selectedBranchParent = depth < 1 ? selectedScope?.parent?.sourceId : undefined;
  return <section className={`collaboration-scope${depth ? " collaboration-scope-branch" : ""}`}
    data-tone={node.session?.tone} aria-label={node.session?.name ?? "其他派发"}>
    {node.session && !depth && <h3>{node.session.name} · {node.session.toolName}<small>{node.entries.length} 轮</small></h3>}
    {node.entries.map(entry => {
      const id = idOf(entry);
      const related = projection.childrenById.get(id);
      return <RailPoint key={id} entry={entry} projection={projection} selected={selectedId === id}
        actionLabel={collaborationActionLabel(feedback.countsById.get(id))} children={feedback.childrenById.get(id)}
        draft={draftReviewId === id} pending={pendingReviewIds?.has(id)} onNavigate={onNavigate}
        related={related} depth={depth}
        nestedGraph={depth < 1 && related?.length ? graph : undefined}
        nestedSelectedId={selectedBranchParent === id ? selectedId : undefined}/>;
    })}
  </section>;
});

function railSections(projection) {
  const root = projection.nodes.find(node => !node.parent && node.session) ?? projection.nodes[0];
  const otherSessions = projection.nodes.filter(node => !node.parent && node !== root && node.session);
  const relatedSessions = new Set(otherSessions.filter(node => node.entries.some(entry =>
    [...projection.incoming.get(idOf(entry)) ?? [], ...projection.outgoing.get(idOf(entry)) ?? []].some(edge =>
      projection.scopeFor(edge.sourceId) !== projection.scopeFor(edge.targetId)))));
  const independent = otherSessions.filter(node=>!relatedSessions.has(node));
  const unassigned = projection.nodes.filter(node => !node.parent && node !== root && !node.session);
  // Deeper relationships use a cross-reference and one full section instead of unbounded nesting.
  const deeper = projection.nodes.filter(node => node.parent && projection.scopeFor(node.parent.sourceId)?.parent);
  return { root, independent, relatedSessions, unassigned, deeper };
}

export function CollaborationRail({ projection, selectedId, onNavigate, feedbackStore, taskId,
  draftReviewId, pendingReviewIds, onClose }) {
  const feedback = useCollaborationFeedback(projection, feedbackStore, taskId);
  const { root, independent, relatedSessions, unassigned, deeper } = useMemo(() => railSections(projection), [projection]);
  const graph = useMemo(() => ({ projection, feedback, draftReviewId, pendingReviewIds, onNavigate }),
    [projection, feedback, draftReviewId, pendingReviewIds, onNavigate]);
  if (!root) return null;
  const selectedScope = projection.scopeFor(selectedId);
  const parent = projection.scopeFor(selectedScope?.parent?.sourceId);
  function renderScope(node, depth = 0) {
    return <RailScope key={node.key} node={node} depth={depth} graph={graph}
      selectedId={selectedScope === node || depth < 1 && parent === node ? selectedId : undefined}/>;
  }
  return <div className="collaboration-rail">
    <header><h2>任务协作</h2>{onClose && <button className="quiet" type="button" aria-label="收起协作图" onClick={onClose}><X size={17}/></button>}</header>
    <p className="collaboration-intro">选择节点，查看对应的对话或记录</p>
    {renderScope(root)}
    {!!independent.length && <div className="collaboration-section"><h3>同任务的独立会话</h3>{independent.map(node=>renderScope(node))}</div>}
    {!!relatedSessions.size && <div className="collaboration-section"><h3>其他协作会话</h3>{[...relatedSessions].map(node=>renderScope(node))}</div>}
    {!!unassigned.length && <div className="collaboration-section"><h3>尚未归属会话的派发</h3>{unassigned.map(node=>renderScope(node))}</div>}
    {!!deeper.length && <div className="collaboration-section"><h3>后续协作</h3>{deeper.map(node=>renderScope(node,1))}</div>}
  </div>;
}

export function CollaborationHeading({ projection, selectedId, onContinue, composerLabel, composerMismatch }) {
  const entry = projection.byId.get(selectedId);
  if (!entry) return null;
  const scope = projection.scopeFor(selectedId);
  return <div className="collaboration-heading" id="collaboration-heading" tabIndex={-1}>
    <div className="collaboration-heading-row">
      <AgentIcon entry={entry}/><h2>{scope.session ? `${scope.session.name} · ${scope.session.toolName}` : entry.item.review ? `独立审稿 · ${entry.toolName}` :
        `${entry.item.state === "failed" ? "启动失败" : "待确认会话"} · ${entry.toolName}`}</h2>
      {scope.session && <small>{scope.entries.length} 轮</small>}
      {scope.session?.resumable && onContinue && composerMismatch &&
        <button type="button" className="collaboration-link" onClick={()=>onContinue(idOf(scope.session.resumable))}>继续此会话</button>}
    </div>
    {composerMismatch && composerLabel && <small>当前发送目标 · {composerLabel}</small>}
  </div>;
}

export function CollaborationBranches(props) {
  const edges = props.projection?.outgoing.get(props.item.assignmentId) ?? [];
  if (!edges.length && !props.item.review) return null;
  return <BranchList {...props} edges={edges}/>;
}

function BranchList({ projection, item, onNavigate, feedbackStore, taskId, draftReviewId, pendingReviewIds, edges, expandedBranches }) {
  // A same-session history visit keeps this row mounted. Apply each snapshot
  // once, before the reading controller restores scroll and keyboard focus.
  const [state, setState] = useState(() => ({
    snapshot: expandedBranches, expanded: expandedBranches?.includes(item.assignmentId) ?? false,
  }));
  const { expanded } = state;
  if (state.snapshot !== expandedBranches) {
    setState({ snapshot: expandedBranches, expanded: expandedBranches?.includes(item.assignmentId) ?? expanded });
  }
  const feedback = collaborationFeedback(projection, feedbackStore, taskId);
  const labels = useSyncExternalStore(feedback.subscribe, () => {
    const { countsById, countsByScope } = feedback.getSnapshot();
    return JSON.stringify(edges.map(edge => collaborationActionLabel(edge.kind === "revision"
      ? countsById.get(edge.targetId) : countsByScope.get(projection.scopeFor(edge.targetId).key))));
  });
  const actionLabels = JSON.parse(labels);
  const actionsByEdge = new Map(edges.map((edge, index) => [edge, actionLabels[index]]));
  const actionLabelFor = edge => actionsByEdge.get(edge);
  const shown = edges.filter((edge,index)=>expanded || index<2 || actionLabelFor(edge));
  const other = edges.length-shown.length;
  const parallel = anyOverlap(edges.map(edge=>edge.target.item));
  return <div className="collaboration-branches" data-expanded-branches={expanded ? item.assignmentId : undefined}>
    {edges.length>0 && <h3>{item.review ? "修订去向" : edges.length>1 ? `交给 ${edges.length} 方${parallel ? " · 并行" : ""}` : "此轮协作"}</h3>}
    {shown.map(edge=>{
      const b=branchSummary(edge, projection), e=edge.target;
      const actionLabel=actionLabelFor(edge);
      const id=`collaboration-branch-${item.assignmentId}-${edge.targetId}-${edge.kind}`;
      return <button key={id} id={id} type="button" className="collaboration-branch" data-state={actionLabel && statusTone(b.entry.item) !== "error" ? "pending" : statusTone(b.entry.item)}
        onClick={()=>goto(onNavigate,e,id)}>
        <AgentIcon entry={e}/><span className="collaboration-branch-text">
          <b>{edge.kind==="review" ? `请 ${e.toolName} 审稿` : edge.kind==="revision" ? `带意见修订 · ${e.toolName}` :
            edge.kind==="fork" ? `分叉至 ${e.toolName}` : `交接给 ${e.toolName}`}</b>
          <small>{b.scope.session ? `${b.scope.session.name} · ${b.length} 轮` : `第 ${e.turn} 次派发`}</small>
          {edge.kind==="revision" ? <RevisionDetails projection={projection} edge={edge}/> :
            <small>{e.item.review?.parsedVerdict ? verdictLabels[e.item.review.parsedVerdict] : <InstructionSummary projection={projection} entry={e}/>}</small>}
          {edge.kind === "review" && <>
            {projection.outgoing.get(edge.targetId)?.filter(edge=>edge.kind==="revision").map(revision=>
              <RevisionDetails key={revision.targetId} projection={projection} edge={revision}/>)}
            <DraftState draft={draftReviewId === edge.targetId} pending={pendingReviewIds?.has(edge.targetId)}/>
          </>}
        </span>
        <span className="collaboration-branch-status">{actionLabel || b.state}</span>
        <ChevronRight size={16} aria-hidden="true"/>
      </button>;
    })}
    {(other>0 || expanded && edges.length>2) && <button className="collaboration-link" type="button"
      aria-expanded={expanded} onClick={() => setState({ ...state, expanded: !expanded })}>{expanded ? "收起协作" : `另有 ${other} 条协作`}</button>}
    <DraftState draft={draftReviewId === item.assignmentId} pending={pendingReviewIds?.has(item.assignmentId)}/>
  </div>;
}

export function CollaborationSources({ projection, item, source, onLoadSource, observeSource, onNavigate }) {
  const [open, setOpen] = useState(false);
  const id = item.assignmentId;
  const relations = projection?.incoming.get(id) ?? [];
  const handoff = relations.find(edge=>edge.kind==="handoff" || (edge.kind==="revision" && edge.source.item.result?.resultId===item.sourceResultId));
  const excerpt = item.sourceResultId ? sourceExcerpt(item,source) : null;
  const sourceId = handoff?.sourceId;
  useEffect(() => {
    if (open && sourceId) return observeSource(id, sourceId);
  }, [id, open, sourceId, observeSource]);
  if (!relations.length && !projection?.missing.has(id) && !item.sourceResultId) return null;
  return <div className="collaboration-sources">
    {relations.filter(edge=>edge.kind!=="handoff").map(edge=><div className="collaboration-source-row" key={edge.kind+edge.sourceId}>
      <span>{edge.kind==="review"?"审查原交付":edge.kind==="revision"?"审稿来源":"分叉来源"}</span>
      <SourceLink id={`collaboration-incoming-${id}-${edge.kind}`} entry={edge.source} projection={projection} onNavigate={onNavigate}
        resultId={edge.source.item.result?.resultId}/>
      {edge.kind==="revision" && <RevisionDetails projection={projection} edge={edge}/>}
    </div>)}
    {item.sourceResultId && !item.review && <div>
      <div className="collaboration-source-row">
        <span>交接来源</span>
        {handoff ? <SourceLink id={`collaboration-incoming-${id}-handoff`} entry={handoff.source}
          projection={projection} onNavigate={onNavigate} resultId={item.sourceResultId}/> : <span>来源不可定位</span>}
      </div>
      <details id={`collaboration-material-${id}`} className="handoff-history" onToggle={event=>{
        const next=event.currentTarget.open;
        setOpen(next);
      }}>
        <summary>{item.sourceRange ? "查看所选片段" : "查看交接材料"}</summary>
        {open && (excerpt?.error ? <p role="status">{excerpt.error}</p> :
          excerpt?.pending ? <><p role="status">{source?.bodyError ?? "正在读取交接来源…"}</p>{source?.bodyError && <button type="button" className="quiet"
            onClick={()=>onLoadSource?.(handoff?.sourceId,true)}>重试读取来源</button>}</> :
            <TextPages key={source?.resultId} text={excerpt?.text ?? ""}/>)}
      </details>
    </div>}
    {projection?.missing.has(id) && <small>部分来源不可定位。</small>}
    {handoff && projection.outgoing.get(handoff.sourceId)?.filter(edge=>edge.targetId!==id).map(edge=>
      <div className="collaboration-source-row" key={edge.kind+edge.targetId}><span>同源协作</span>
        <SourceLink id={`collaboration-sibling-${id}-${edge.targetId}`} entry={edge.target} projection={projection} onNavigate={onNavigate}/></div>)}
  </div>;
}
