import assert from "node:assert/strict";
import { test } from "node:test";
import { taskSessions } from "./session-labels.js";
import { createFeedbackOperations, feedbackOperation } from "./dispatch-feedback-operations.js";
import { anyOverlap, buildCollaboration, revisionStatus, sourceExcerpt, createCollaborationFeedback, collaborationActionLabel, groupStatus, reviewHandled } from "./collaboration.js";

const e = (id, toolId, sessionId, extra = {}) => ({
  item: { assignmentId: id, toolId, sessionId, state: "succeeded", result: { resultId: "res-" + id }, ...extra },
  toolName: toolId,
});
const projection = entries => buildCollaboration(entries, taskSessions(entries));

test("交接分支仅按实际执行区间标注并行，不推断未知时间或首尾相接的轮次", () => {
  const at = ms => new Date(ms).toISOString();
  const first = { state: "succeeded", startedAt: at(0), finishedAt: at(300) };
  const next = { state: "running", startedAt: at(300) };
  assert.equal(anyOverlap([first, { state: "queued" }, next]), false);
  assert.equal(anyOverlap([{ ...next, startedAt: at(150) }, first]), true);
});

test("按会话连续阅读，空键派发合并为待确认分组且在图中各自独立", () => {
  const entries = [e("a1","a","1"), e("b1","a","2"), e("a2","a","1"),
    e("q1","a",null,{state:"queued"}),e("q2","a",null,{state:"failed"}),e("b2","a","2")];
  const p = projection(entries);
  assert.deepEqual(p.entriesFor("a2").map(x => x.item.assignmentId), ["a1","a2"]);
  assert.deepEqual(p.entriesFor("b1").map(x => x.item.assignmentId), ["b1","b2"]);
  assert.deepEqual(p.entriesFor("q1").map(x => x.item.assignmentId), ["q1","q2"]);
  assert.deepEqual(p.groups.map(group => group.session?.name ?? group.key), ["会话 1","会话 2","pending"]);
  assert.equal(p.nodes.length,4);
  assert.equal(p.visible,true);
  assert.equal(p.outgoing.size,0);
});

test("迟到会话键补齐不会让已编号会话换号", () => {
  const aliases = new Map();
  const a=e("a","a","1"), b=e("b","b",null), c=e("c","a","2");
  assert.equal(taskSessions([a,b,c],()=>false,aliases).byAssignment.get("c").index,2);
  const next=taskSessions([a,e("b","b","3"),c],()=>false,aliases);
  assert.equal(next.byAssignment.get("c").index,2);
  assert.equal(next.byAssignment.get("b").index,3);
});

test("交接、审稿和每次修订使用真实轮次关系，审稿不重复为交接", () => {
  const a=e("a","a","1"), b=e("b","b","2",{sourceResultId:"res-a"});
  const r=e("r","r","3",{sourceResultId:"res-a",review:{sourceAssignmentId:"a",sourceResultId:"res-a"}});
  const a2=e("a2","a","1",{revisionOfReviewId:"r",resumeFromAssignmentId:"a"});
  const a3=e("a3","a","1",{revisionOfReviewId:"r",resumeFromAssignmentId:"a"});
  const p=projection([a,b,r,a2,a3]);
  assert.deepEqual(p.outgoing.get("a").map(x=>[x.kind,x.targetId]),[["handoff","b"],["review","r"]]);
  assert.deepEqual(p.outgoing.get("r").map(x=>x.targetId),["a2","a3"]);
  assert.deepEqual(p.entriesFor("r"),[a,r,a2,a3]);
  assert.equal(p.scopeFor("r").entries.length,1);
  const bad=e("bad","r","3",{sourceResultId:"res-a",review:{sourceAssignmentId:"a",sourceResultId:"wrong"}});
  assert.equal(projection([a,bad]).outgoing.size,0);
});

test("审稿插在被审轮次之后，审稿的审稿递归归入同一会话，来源缺失的审稿进入待确认", () => {
  const a1=e("a1","a","1"), a2=e("a2","a","1"), b1=e("b1","b","2");
  const r1=e("r1","r","x",{review:{sourceAssignmentId:"a1",sourceResultId:"res-a1"}});
  const r2=e("r2","r","y",{review:{sourceAssignmentId:"r1",sourceResultId:"res-r1"}});
  const r3=e("r3","r","z",{review:{sourceAssignmentId:"a1",sourceResultId:"res-a1"}});
  const lost=e("lost","r","w",{review:{sourceAssignmentId:"gone",sourceResultId:"res-gone"}});
  const q=e("q","a",null,{state:"queued"});
  const rq=e("rq","r","v",{review:{sourceAssignmentId:"q",sourceResultId:"res-q"}});
  const p=projection([a1,b1,r1,a2,r2,r3,lost,q,rq]);
  const ids=id=>p.entriesFor(id).map(x=>x.item.assignmentId);
  assert.deepEqual(ids("a2"),["a1","r1","r2","r3","a2"]);
  assert.equal(p.groupFor("r2"),p.groupFor("a1"));
  assert.deepEqual(ids("lost"),["lost","q","rq"]);
  assert.equal(p.groups.at(-1).session,null);
  assert.equal(p.entriesFor("a1"),p.entriesFor("r3"));
});

test("后确认的会话追加在标签末尾，已显示的会话不移位", () => {
  const aliases=new Map();
  const a=e("a","a","1"), b=e("b","b",null), c=e("c","a","2");
  const first=buildCollaboration([a,b,c],taskSessions([a,b,c],()=>false,aliases));
  assert.deepEqual(first.groups.map(g=>g.session?.name ?? "pending"),["会话 1","会话 2","pending"]);
  const late=[a,e("b","b","3"),c];
  const next=buildCollaboration(late,taskSessions(late,()=>false,aliases));
  assert.deepEqual(next.groups.map(g=>g.session.name),["会话 1","会话 2","会话 3"]);
  assert.deepEqual(next.entriesFor("b").map(x=>x.item.assignmentId),["b"]);
});

test("标签状态汇总组内执行、待办与最新普通轮次的失败", () => {
  const a1=e("a1","a","1"), a2=e("a2","a","1",{state:"failed"});
  const r=e("r","r","x",{state:"running",review:{sourceAssignmentId:"a1",sourceResultId:"res-a1"}});
  const p=projection([a1,r,a2]);
  const group=p.groupFor("a1");
  const counts=new Map([["a1",{approval:1,elicitation:0,needs_check:0,childWaiting:false}],
    ["r",{approval:0,elicitation:2,needs_check:0,childWaiting:true}]]);
  const status=groupStatus(group,counts);
  assert.equal(status.active,true);
  assert.equal(status.error,true);
  assert.equal(status.count,3);
  assert.equal(status.summary.childWaiting,true);
  assert.equal(collaborationActionLabel(status.summary),"1 项待审批 · 2 项待回答");
  assert.deepEqual(groupStatus(projection([a1]).groupFor("a1"),new Map()),
    {active:false,error:false,count:0,summary:{approval:0,elicitation:0,needs_check:0,childWaiting:false},last:a1.item});
});

test("审稿在驳回、通过、已修订或其后保存原派发裁决时视为已处理", () => {
  const a=e("a","a","1");
  const review={sourceAssignmentId:"a",sourceResultId:"res-a",parsedVerdict:"CONCERNS"};
  const r=e("r","r","x",{review,finishedAt:"2026-01-02T00:00:00Z"});
  const p=projection([a,r]);
  assert.equal(reviewHandled(r.item,a.item,p),false);
  assert.equal(reviewHandled({...r.item,state:"running"},a.item,p),false);
  assert.equal(reviewHandled({...r.item,verdict:{verdict:"review_dismissed"}},a.item,p),true);
  assert.equal(reviewHandled({...r.item,review:{...review,parsedVerdict:"PASS"}},a.item,p),true);
  assert.equal(reviewHandled(r.item,{...a.item,verdict:{updatedAt:"2026-01-01T00:00:00Z"}},p),false);
  assert.equal(reviewHandled(r.item,{...a.item,verdict:{updatedAt:"2026-01-03T00:00:00Z"}},p),true);
  const a2=e("a2","a","1",{revisionOfReviewId:"r",resumeFromAssignmentId:"a"});
  assert.equal(reviewHandled(r.item,a.item,projection([a,r,a2])),true);
  assert.equal(reviewHandled(a.item,a.item,p),false);
});

test("确认加入、发送未知以及终态分别展示", () => {
  const a=e("a","a","1");
  const r=e("r","r","r",{review:{sourceAssignmentId:"a",sourceResultId:"res-a"}});
  const x=e("x","a","1",{revisionOfReviewId:"r",resumeFromAssignmentId:"a",state:"running",promptSentAt:"2026-01-01"});
  assert.deepEqual(revisionStatus(x.item, r, a), { label: "已发出 · 未确认加入", joinedOriginal: false });
  x.item.promptAcceptedAt="2026-01-01";
  assert.deepEqual(revisionStatus(x.item, r, a), { label: "已加入原会话", joinedOriginal: true });
  x.item.state="failed";
  assert.match(revisionStatus(x.item,r,a).label,/执行失败.*已加入原会话/);
  const h=e("h","a","new",{sourceResultId:"res-r",state:"queued"});
  assert.match(revisionStatus(h.item,r,a).label,/转交新会话.*已排队/);
});
test("引用只从同 ID 的实际正文和有效范围读取",()=>{
  const item={sourceResultId:"r",sourceRange:{start:1,end:3}};
  assert.deepEqual(sourceExcerpt(item,{resultId:"r",text:"abcde"}),{text:"bc"});
  assert.ok(sourceExcerpt(item,{resultId:"other",text:"abcde"}).error);
  assert.ok(sourceExcerpt({...item, sourceRange:{start:2,end:3}},{resultId:"r",text:"a😀de"}).error);
  assert.ok(sourceExcerpt(item,{resultId:"r"}).pending);
});

test("已有会话的后续交接不改变旧会话归属；新开修订只建立真实修订关系", () => {
  const a=e("a","a","1"), b=e("b","b","2");
  const r=e("r","r","3",{review:{sourceAssignmentId:"a",sourceResultId:"res-a"}});
  const h=e("h","a","new",{revisionOfReviewId:"r",sourceResultId:"res-r"});
  const b2=e("b2","b","2",{sourceResultId:"res-a"});
  const p=projection([a,b,r,h,b2]);
  assert.equal(p.scopeFor("b").parent,undefined);
  assert.equal(p.scopeFor("h").parent.sourceId,"r");
  assert.deepEqual(p.outgoing.get("r").map(x=>x.kind),["revision"]);
});

test("新开修订核对自己的会话回执，保留加入和执行结果的独立证据", () => {
  const a = e("a", "a", "original");
  const r = e("r", "r", "review", { review: { sourceAssignmentId: "a", sourceResultId: "res-a" } });
  const h = e("h", "a", "new", { revisionOfReviewId: "r", sourceResultId: "res-r", state: "running",
    promptSentAt: "2026-01-01", promptAcceptedAt: "2026-01-01", promptSessionId: "new" });
  assert.equal(revisionStatus(h.item, r, a).label, "转交新会话 · 已加入新会话");
  assert.equal(revisionStatus({ ...h.item, promptSessionId: "other" }, r, a).label, "转交新会话 · 已发出 · 未确认加入");
  assert.equal(revisionStatus({ ...h.item, sessionTargetUnconfirmed: true, conversationKey: null }, r, a).label,
    "转交新会话 · 已发出 · 未确认加入");
  assert.equal(revisionStatus({ ...h.item, sessionId: "original", promptSessionId: "original" }, r, a).label,
    "转交新会话 · 已发出 · 未确认加入");
  assert.equal(revisionStatus({ ...h.item, state: "succeeded" }, r, a).label, "转交新会话 · 已加入新会话 · 已交付");
  assert.equal(revisionStatus({ ...h.item, state: "failed", sessionId: null,
    conversationKey: JSON.stringify(["a", "new"]) }, r, a).label, "转交新会话 · 执行失败 · 已加入新会话");
  assert.equal(revisionStatus({ ...h.item, state: "succeeded", promptSentAt: null, promptAcceptedAt: null,
    promptSessionId: null }, r, a).label, "转交新会话 · 已交付");
  assert.equal(revisionStatus({ ...h.item, cancelledAt: "2026-01-02" }, r, a).label, "转交新会话 · 已取消 · 已加入新会话");
});

test("有效任务待办包括无实时快照的未知操作、已结束记录和 needs_check 状态", () => {
  const items = [e("old","a","1"), e("running","b","2",{state:"running"}), e("needs","b","2",{state:"needs_check"})];
  const p = projection(items);
  const operations = new Map([
    ["old-steer",{taskId:"task",assignmentId:"old",kind:"steer",unknown:true}],
    ["running-steer",{taskId:"task",assignmentId:"running",kind:"steer",phase:"unknown"}],
    ["other",{taskId:"other",assignmentId:"running",kind:"steer",unknown:true}],
  ]);
  const source = createCollaborationFeedback(p, {
    getSnapshot:()=>new Map(),getPendingOperations:()=>operations,
    approvalDetailsVisible:()=>true,operationsActive:()=>true,
  },"task");
  const snapshot = source.getSnapshot();
  assert.equal(collaborationActionLabel(snapshot.countsById.get("old")), "1 项待核对");
  assert.equal(collaborationActionLabel(snapshot.countsById.get("running")), "1 项待核对");
  assert.equal(collaborationActionLabel(snapshot.countsById.get("needs")), "1 项待核对");
  assert.equal(collaborationActionLabel(snapshot.countsByScope.get(p.scopeFor("running").key)), "2 项待核对");
});

test("任务待办聚合复用相同快照，同一请求不重复计数，输入和 token 不通知图", () => {
  const p=projection([e("a","a","1",{state:"running"})]);
  const request = {requestId:"req",expiresAt:"2026-12-23T01:00:00Z",command:"example",cwd:"/example"};
  const feedbackBase = {taskId:"task",assignmentId:"a",serverTime:"2026-12-23T00:00:00Z",
    receivedAt:performance.now(),approvals:[request,request],approvalPending:{count:1,expiresAt:request.expiresAt}};
  let feedback=new Map([["a",feedbackBase]]), operations=new Map();
  const feedListeners=new Set(), operationListeners=new Set();
  let active=true, details=true;
  const source=createCollaborationFeedback(p,{
    getSnapshot:()=>feedback,getPendingOperations:()=>operations,operationsActive:()=>active,approvalDetailsVisible:()=>details,
    subscribeSnapshot(listener){feedListeners.add(listener);return ()=>feedListeners.delete(listener);},
    subscribePendingOperations(listener){operationListeners.add(listener);return ()=>operationListeners.delete(listener);},
  },"task");
  const initial=source.getSnapshot();
  assert.equal(collaborationActionLabel(initial.countsById.get("a")),"1 项待审批");
  let notices=0;
  const stopA=source.subscribe(()=>notices++);
  const stopB=source.subscribe(()=>{});
  assert.equal(feedListeners.size,1);
  assert.equal(operationListeners.size,1);
  const initialNotices=notices;
  feedback=new Map([["a",{...feedbackBase,preview:"新 token",revision:2}]]);
  for(const listener of feedListeners)listener();
  assert.equal(source.getSnapshot(),initial);
  assert.equal(notices,initialNotices);
  operations=new Map([["approval",{taskId:"task",assignmentId:"a",kind:"approval",requestId:"req",phase:"unknown"}]]);
  for(const listener of operationListeners)listener();
  assert.equal(collaborationActionLabel(source.getSnapshot().countsById.get("a")),"1 项待核对");
  assert.equal(notices,initialNotices+1);
  operations=new Map();
  details=false;
  active=false;
  for(const listener of operationListeners)listener();
  assert.equal(collaborationActionLabel(source.getSnapshot().countsById.get("a")),"1 项待核对");
  stopA(); stopB();
  assert.equal(feedListeners.size,0);
  assert.equal(operationListeners.size,0);
});

test("补读摘要按任务、状态、结果和版本核验，不改变协作结构", () => {
  const a = e("a", "a", "1", { bodiesLoaded: false });
  const b = e("b", "b", "2", { bodiesLoaded: false, sourceResultId: "res-a", state: "running" });
  const entries = [a, b];
  const snapshots = new Map();
  const reader = { get: id => snapshots.get(id) };
  const p = buildCollaboration(entries, taskSessions(entries), reader, "scope", "v2");
  const body = (id, state, overrides = {}) => ({ scope: "scope", version: "v2", state, resultId: "res-" + id,
    body: { instruction: "补齐正文 " + id, result: { resultId: "res-" + id } }, ...overrides });
  const edge = p.outgoing.get("a")[0];
  const initial = p.scopeFor("b");
  snapshots.set("b", body("b", "running", { version: "v1" }));
  assert.equal(p.bodyFor("b"), undefined);
  snapshots.set("b", body("b", "running", { scope: "other" }));
  assert.equal(p.bodyFor("b"), undefined);
  snapshots.set("b", body("b", "running", { resultId: "other" }));
  assert.equal(p.bodyFor("b"), undefined);
  snapshots.set("b", body("b", "running"));
  assert.equal(p.bodyFor("b").instruction, "补齐正文 b");
  snapshots.set("a", body("a", "succeeded", { version: "v1" }));
  assert.equal(p.bodyFor("a").instruction, "补齐正文 a");
  assert.equal(p.scopeFor("b"), initial);
  assert.equal(p.outgoing.get("a")[0], edge);
  assert.equal(p.byId.get("b"), b);
});

test("补齐旧轮历史子项通知图和待办，实时树优先，缓存失效清理历史摘要", () => {
  const a = e("a","a","1",{state:"running",bodiesLoaded:false});
  const snapshots = new Map(), historyListeners = new Set(), feedbackListeners = new Set();
  let historyVersion = 0, feedback = new Map();
  const reader = {
    get: id => snapshots.get(id),
    historyVersion: () => historyVersion,
    subscribeHistory(listener) { historyListeners.add(listener); return () => historyListeners.delete(listener); },
  };
  const p = buildCollaboration([a], taskSessions([a]), reader, "scope", "v2");
  const feed = createCollaborationFeedback(p, {
    getSnapshot:()=>feedback,
    subscribeSnapshot(listener){feedbackListeners.add(listener);return ()=>feedbackListeners.delete(listener);},
  },"task");
  assert.equal(p.visible,false);
  assert.equal(feed.getSnapshot().childrenById.size,0);
  let notices = 0;
  const release = feed.subscribe(() => notices++);
  const initialNotices = notices;
  const publishHistory = () => {
    historyVersion++;
    for (const listener of historyListeners) listener();
  };
  snapshots.set("a", {scope:"scope",state:"running",resultId:"res-a",version:"v2",
    body:{processFeedback:{subagents:[{childKey:"child",title:"旧树",state:"requires_action"}]}}});
  publishHistory();
  assert.equal(feed.getSnapshot().childrenById.get("a")[0].title,"旧树");
  assert.equal(collaborationActionLabel(feed.getSnapshot().countsByScope.get(p.scopeFor("a").key)),"等待操作");
  assert.equal(notices,initialNotices+1);
  const publishFeedback = () => { for (const l of feedbackListeners) l(); };
  feedback = new Map([["a",{taskId:"task",subagents:[{childKey:"child",title:"实时树",state:"running"}]}]]);
  publishFeedback();
  assert.equal(feed.getSnapshot().childrenById.get("a")[0].title,"实时树");
  const live = feedback.get("a");
  feedback = new Map([["a",{...live,stale:true}]]);
  publishFeedback();
  assert.equal(feed.getSnapshot().childrenById.get("a")[0].state,"unknown");
  feedback = new Map([["a",{...live,taskId:"other"}]]);
  publishFeedback();
  assert.equal(feed.getSnapshot().childrenById.get("a")[0].title,"旧树");
  assert.equal(collaborationActionLabel(feed.getSnapshot().countsById.get("a")),"等待操作");
  feedback = new Map([["a",{taskId:"task",subagents:[]}]]);
  publishFeedback();
  assert.equal(feed.getSnapshot().childrenById.size,0);
  feedback = new Map();
  publishFeedback();
  assert.equal(feed.getSnapshot().childrenById.size,1);
  snapshots.delete("a");
  publishHistory();
  assert.equal(feed.getSnapshot().childrenById.size,0);
  release();
  assert.equal(historyListeners.size,0);
  assert.equal(feedbackListeners.size,0);
});

test("父会话后续工作不产生子 Agent 节点或子项待办，混合树保留真正的子 Agent", () => {
  const followup = {childKey:"root-turn", sessionId:"root", parentId:"root", state:"requires_action"};
  const child = {childKey:"child", sessionId:"other", parentId:"root", state:"running"};
  for (const state of ["running","succeeded"]) {
    for (const subagents of [[followup], [followup, child]]) {
      const p = projection([e("a","a","1",{state,processFeedback:{subagents}})]);
      const map = new Map([["a",{taskId:"task",parentDelivered:true,subagents}]]);
      const graph = createCollaborationFeedback(p,{getSnapshot:()=>map},"task").getSnapshot();
      assert.deepEqual(graph.childrenById.get("a")?.map(item => item.childKey),subagents.length === 1 ? undefined : ["child"]);
      assert.ok(!graph.countsById.get("a")?.childWaiting);
    }
  }
});

test("父答复交付后子项仍可运行，派发结束时归档替换轮询保留的旧树", () => {
  const waiting = {childKey:"child", title:"子项", state:"requires_action"};
  const archived = {...waiting, state:"idle"};
  const map = new Map([["a",{taskId:"task",parentDelivered:true,subagents:[waiting]}]]);
  for (const state of ["running","succeeded","failed","interrupted","needs_check"]) {
    const p = projection([e("a","a","1",{state,processFeedback:{subagents:[archived]}})]);
    const graph = createCollaborationFeedback(p,{getSnapshot:()=>map},"task").getSnapshot();
    assert.equal(graph.childrenById.get("a")[0].state, state === "running" ? "requires_action" : "idle");
    assert.equal(Boolean(graph.countsById.get("a")?.childWaiting),state === "running");
    assert.equal(Boolean(graph.countsByScope.get(p.scopeFor("a").key)?.childWaiting),state === "running");
  }
});

test("一条归档子项更新不改变其他节点的子项快照引用", () => {
  const a = e("a","a","1",{bodiesLoaded:false});
  const b = e("b","b","2",{processFeedback:{subagents:[{childKey:"b-child",state:"idle"}]}});
  const entries = [a,b];
  const snapshots = new Map();
  let revision = 0;
  const reader = { get: id => snapshots.get(id), historyVersion: () => revision };
  const p = buildCollaboration(entries,taskSessions(entries),reader,"scope","v1");
  const empty = new Map();
  const source = createCollaborationFeedback(p,{ getSnapshot:()=>empty },"task");
  const previous = source.getSnapshot().childrenById.get("b");
  snapshots.set("a",{scope:"scope",state:"succeeded",resultId:"res-a",version:"v1",
    body:{processFeedback:{subagents:[{childKey:"a-child",state:"requires_action"}]}}});
  revision++;
  const next = source.getSnapshot();
  assert.equal(next.childrenById.get("a")[0].childKey,"a-child");
  assert.equal(next.childrenById.get("b"),previous);
});

test("只有输出文本变化时不读归档，待办、子项变化与全量汇总一致", () => {
  const p = projection([e("a","a","1",{state:"running"}),e("b","a","2")]);
  let reads = 0;
  const watched = {...p, bodyFor(id) { reads++; return p.bodyFor(id); }};
  let live = {taskId:"task", assignmentId:"a", approvals:[], elicitations:[], subagents:[],
    receivedAt:performance.now(), serverTime:"2026-12-23T00:00:00Z"};
  let map = new Map([["a",live]]);
  const store = {getSnapshot:() => map};
  const stream = createCollaborationFeedback(watched,store,"task");
  const initial = stream.getSnapshot();
  reads = 0;
  function publish(patch) {
    live = {...live, ...patch};
    map = new Map([["a",live]]);
    const state = stream.getSnapshot();
    assert.deepEqual(state, createCollaborationFeedback(p,store,"task").getSnapshot());
    return state;
  }
  assert.equal(publish({preview:"正在输出", approvals:[], elicitations:[]}), initial);
  assert.equal(reads, 0);
  publish({subagents:[{childKey:"a1", state:"requires_action", title:"子任务"}]});
  publish({stale:true});
  publish({stale:false, subagents:[], approvalPending:{count:1, expiresAt:"2026-12-23T00:01:00Z"}});
  publish({stopRequested:true});
  publish({stopRequested:false});
  publish({serverTime:"2026-12-23T00:02:00Z"});
  publish({approvalPending:{count:1, expiresAt:"2026-12-23T00:03:00Z"}});
  publish({approvalPending:undefined});
  map = new Map();
  assert.deepEqual(stream.getSnapshot(), initial);
});

test("相同数量的待办按校正后的工作机时间重排，到期无需新反馈", t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  let now = 100;
  t.mock.method(performance,"now",() => now);
  const p = projection([e("a","a","1",{state:"running"})]);
  const live = {taskId:"task",assignmentId:"a",receivedAt:now,serverTime:"2026-12-23T00:00:00Z",
    approvalPending:{count:1,expiresAt:"2026-12-23T00:01:00Z"}};
  let feedback = new Map([["a",live]]), refresh;
  const source = createCollaborationFeedback(p, {getSnapshot:()=>feedback,
    subscribeSnapshot(listener) { refresh=listener; }}, "task");
  const notices = [];
  const stop = source.subscribe(() => notices.push(source.getSnapshot().countsById.get("a")?.approval));
  assert.equal(source.getSnapshot().countsById.get("a").approval,1);
  feedback = new Map([["a",{...live,serverTime:"2026-12-23T00:00:59Z"}]]);
  refresh();
  now += 999;
  t.mock.timers.tick(999);
  assert.deepEqual(notices,[1]);
  now += 3;
  t.mock.timers.tick(3);
  assert.deepEqual(notices,[1,undefined]);
  stop();
});

test("千轮任务逐字编辑提问和纠偏时跳过聚合，核对状态变化时更新", t => {
  const taskId = "task";
  const records = [e("a", "tool", "one", { state: "running" }),
    ...Array.from({ length: 999 }, (_, i) => e(String(i), "tool", "one"))];
  const p = projection(records);
  let reads = 0;
  const watched = { ...p, bodyFor(id) { reads++; return p.bodyFor(id); } };
  const question = { requestId: "q", expiresAt: "2026-12-23T00:01:00Z" };
  const live = { taskId, assignmentId: "a", serverTime: "2026-12-23T00:00:00Z",
    receivedAt: performance.now(), elicitations: [question] };
  const feedback = new Map([["a", live]]);
  const store = createFeedbackOperations(() => feedback);
  const scope = { taskId, active: true, approvalAllowed: true, approvalVisible: true };
  store.setScope("workstation", scope);
  const graph = createCollaborationFeedback(watched, { ...store, getSnapshot: () => feedback }, taskId);
  t.after(graph.subscribe(() => {}));
  const initial = graph.getSnapshot();
  assert.equal(collaborationActionLabel(initial.countsById.get("a")), "1 项待回答");
  reads = 0;
  const steer = feedbackOperation(live, "steer");
  const elicitation = feedbackOperation(live, "elicitation", question);
  for (let i = 1; i <= 25; i++) {
    store.updateOperation(store.operationKey(steer), steer, () => ({ text: "a".repeat(i) }));
    store.updateOperation(store.operationKey(elicitation), elicitation, () => ({ values: { field: "b".repeat(i) } }));
  }
  assert.equal(store.getOperations().get(store.operationKey(steer)).text.length, 25);
  assert.equal(store.getOperations().get(store.operationKey(elicitation)).values.field.length, 25);
  assert.equal(graph.getSnapshot(), initial);
  assert.equal(reads, 0);
  store.updateOperation(store.operationKey(steer), steer, previous => ({ ...previous, unknown: true }));
  assert.equal(reads, 0);
  assert.equal(collaborationActionLabel(graph.getSnapshot().countsById.get("a")), "1 项待回答 · 1 项待核对");
  store.updateOperation(store.operationKey(steer), steer, previous => ({ ...previous, statusMessage: "处理中" }));
  assert.equal(reads, 0);
  store.updateOperation(store.operationKey(steer), steer, previous => ({ ...previous, unknown: false }));
  assert.equal(reads, 0);
  assert.equal(collaborationActionLabel(graph.getSnapshot().countsById.get("a")), "1 项待回答");
  store.setScope("workstation", { ...scope, active: false });
  assert.equal(collaborationActionLabel(graph.getSnapshot().countsById.get("a")), "1 项待核对");
});

test("千轮中带审批的流式反馈校准截止时间，无需重读归档子项", () => {
  let childReads = 0;
  const entries = Array.from({ length: 999 }, (_, i) => e(String(i), "tool", "one", {
    processFeedback: { subagents: [{ childKey: "past-" + i, get state() {
      childReads++;
      return i === 0 ? "requires_action" : "idle";
    } }] },
  }));
  const p = projection([...entries, e("live", "tool", "one", { state: "running" })]);
  let reads = 0;
  const watched = { ...p, bodyFor(id) { reads++; return p.bodyFor(id); } };
  const base = { taskId: "task", assignmentId: "live", receivedAt: performance.now(),
    serverTime: "2026-12-23T00:00:00Z", approvalPending: { count: 1, expiresAt: "2026-12-23T00:01:00Z" } };
  let feedback = new Map([["live", base]]), operations = new Map();
  const store = { getSnapshot: () => feedback, getPendingOperations: () => operations };
  const graph = createCollaborationFeedback(watched, store, "task");
  const initial = graph.getSnapshot();
  assert.equal(initial.countsById.get("live").approval, 1);
  assert.equal(initial.childrenById.size, 999);
  assert.equal(collaborationActionLabel(initial.countsById.get("0")), "等待操作");
  reads = 0;
  childReads = 0;
  for (let i = 1; i <= 25; i++) {
    feedback = new Map([["live", { ...base, preview: String(i), receivedAt: base.receivedAt + i,
      approvalPending: { ...base.approvalPending } }]]);
    assert.equal(graph.getSnapshot(), initial);
  }
  assert.equal(childReads, 0, "时钟校准无需重复汇总 999 条归档子项");
  feedback = new Map([["live", { ...base, serverTime: "2026-12-23T00:01:01Z" }]]);
  const expired = graph.getSnapshot();
  assert.equal(expired.countsById.has("live"), false);
  assert.equal(collaborationActionLabel(expired.countsByScope.get(p.scopeFor("live").key)), "等待操作");
  assert.equal(expired.childrenById.get("0"), initial.childrenById.get("0"));
  assert.equal(expired.childrenById, initial.childrenById);
  assert.equal(childReads, 0);
  assert.equal(reads, 0);
  operations = new Map([["uncertain", { taskId: "task", assignmentId: "0", kind: "steer", unknown: true }]]);
  const checking = graph.getSnapshot();
  assert.equal(collaborationActionLabel(checking.countsById.get("0")), "1 项待核对");
  assert.equal(checking.countsById.get("0").childWaiting, true);
  assert.equal(checking.childrenById, initial.childrenById);
  operations = new Map();
  assert.equal(collaborationActionLabel(graph.getSnapshot().countsById.get("0")), "等待操作");
  const live = { ...base, approvalPending: undefined, subagents: [{ childKey: "live-child", state: "requires_action" }] };
  feedback = new Map([["live",live]]);
  const waiting = graph.getSnapshot();
  assert.equal(waiting.childrenById.size, 1000);
  assert.equal(waiting.childrenById.get("0"), initial.childrenById.get("0"));
  assert.equal(collaborationActionLabel(waiting.countsById.get("live")), "等待操作");
  feedback = new Map([["live",{...live,stale:true}]]);
  const stale = graph.getSnapshot();
  assert.equal(stale.childrenById.get("live")[0].state, "unknown");
  assert.equal(stale.countsById.has("live"), false);
  feedback = new Map([["live",{...live,subagents:[]}]]);
  const cleared = graph.getSnapshot();
  assert.equal(cleared.childrenById.size, 999);
  assert.equal(cleared.childrenById.get("0"), initial.childrenById.get("0"));
  assert.equal(collaborationActionLabel(cleared.countsByScope.get(p.scopeFor("live").key)), "等待操作");
  assert.equal(childReads, 0);
  assert.equal(reads, 0);
});

test("持续开页保留千轮反馈，纯文本更新只比较执行中的派发，仍识别同大小快照的替换", () => {
  const history = Array.from({ length: 999 }, (_, i) => e(String(i), "tool", "one"));
  const p = projection([...history, e("live", "tool", "one", { state: "running" })]);
  let archivedReads = 0;
  class Snapshot extends Map {
    get(id) {
      if (id !== "live") archivedReads++;
      return super.get(id);
    }
  }
  const retained = history.map(({ item }) => [item.assignmentId, { taskId: "task", assignmentId: item.assignmentId }]);
  const live = { taskId: "task", assignmentId: "live" };
  let feedback = new Snapshot([...retained, ["live", live]]);
  const graph = createCollaborationFeedback(p, { getSnapshot: () => feedback }, "task");
  const initial = graph.getSnapshot();
  for (let i = 1; i <= 25; i++) {
    feedback = new Snapshot([...retained, ["live", { ...live, preview: String(i) }]]);
    assert.equal(graph.getSnapshot(), initial);
  }
  assert.equal(archivedReads, 0);
  feedback = new Snapshot([...retained, ["live", { ...live, subagents: [{ childKey: "child", state: "requires_action" }] }]]);
  assert.ok(graph.getSnapshot().countsById.get("live").childWaiting);
  feedback = new Snapshot([...retained, ["other", { taskId: "task", assignmentId: "other" }]]);
  assert.equal(graph.getSnapshot().countsById.has("live"), false);
});

test("来源落在其他任务时显示为跨任务链接，不算来源不可定位", () => {
  const p = projection([
    e("h", "a", "1", { sourceResultId: "res-moved", sourceTasks: { handoff: { taskId: "other", title: "任务 Y" } } }),
    e("f", "a", "2", { forkFromAssignmentId: "moved", forkCursorId: "c", sourceTasks: { fork: { taskId: "other", title: "任务 Y" } } }),
    e("both", "a", "4", { sourceResultId: "res-p", revisionOfReviewId: "review-q",
      sourceTasks: { handoff: { taskId: "p", title: "任务 P" }, revision: { taskId: "q", title: "任务 Q" } } }),
    e("lost", "a", "3", { sourceResultId: "res-gone" }),
  ]);
  assert.deepEqual(p.external.get("h"), [{ kind: "handoff", anchor: "result-res-moved", taskId: "other", title: "任务 Y" }]);
  assert.deepEqual(p.external.get("f"), [{ kind: "fork", anchor: "assignment-moved", taskId: "other", title: "任务 Y" }]);
  assert.deepEqual(p.external.get("both"), [{ kind: "handoff", anchor: "result-res-p", taskId: "p", title: "任务 P" },
    { kind: "revision", anchor: "assignment-review-q", taskId: "q", title: "任务 Q" }]);
  assert.deepEqual([...p.missing], ["lost"]);
});
