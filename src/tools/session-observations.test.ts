import assert from "node:assert/strict";
import test from "node:test";
import { SessionCursors, Subagents } from "./session-observations.ts";
import { standaloneWorkspace } from "./tool-workspace.ts";
import { runTool, openSessionReader } from "./adapter.ts";
import { tmpdir } from "node:os";

test("fork point patches retain null anchor, revoke capability and reject unidentified anchors", () => {
  const cursors = new SessionCursors();
  cursors.observe({ sessionUpdate: "user_message_chunk", messageId: "u", content: { type: "text", text: "question" } });
  const userAnchor = { type: "user_message", position: "before", messageId: "u" };
  cursors.observe({ sessionUpdate: "cursor_update", cursorId: "before", anchor: userAnchor, capabilities: { fork: {} } });
  cursors.observe({ sessionUpdate: "agent_message_chunk", messageId: "a", content: { type: "text", text: "answer" } });
  cursors.observe({ sessionUpdate: "cursor_update", cursorId: "after", anchor: { type: "agent_message", position: "after", messageId: "a" }, capabilities: { fork: {} } });
  cursors.observe({ sessionUpdate: "cursor_update", cursorId: "before", anchor: null });
  cursors.observe({ sessionUpdate: "cursor_update", cursorId: "unknown", anchor: { type: "agent_message", position: "after", messageId: "missing" }, capabilities: { fork: {} } });
  cursors.finishTurn();
  assert.deepEqual(cursors.snapshot().map(({ cursorId, boundary, canFork }) => ({ cursorId, boundary, canFork })), [
    { cursorId: "before", boundary: "before", canFork: true },
    { cursorId: "after", boundary: "after", canFork: true },
  ]);
  cursors.observe({ sessionUpdate: "cursor_update", cursorId: "before", capabilities: null });
  assert.equal(cursors.snapshot()[0].canFork, false);
  cursors.observe({ sessionUpdate: "cursor_update", cursorId: "before", anchor: null, capabilities: { fork: {} } });
  assert.deepEqual(cursors.snapshot()[0].anchor, userAnchor);
});

test("子级生命周期保留后台工作与独立取消代次", async () => {
  const tracker = new Subagents(() => {}, undefined, 10);
  tracker.setRoot("root");
  tracker.observe("root", { sessionUpdate: "subagent_update", sessionId: "child",
    capabilities: { cancel: {} }, state: { state: "running" } });
  const [first] = tracker.snapshot();
  assert.equal(tracker.canCancel(first.childKey, first.generation), "child");
  tracker.observe("root", { sessionUpdate: "state_update", state: "idle", background: [{ type: "subagent", sessionId: "child" }] });
  tracker.observe("child", { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  assert.equal(tracker.hasWork(), true);
  tracker.observe("root", { sessionUpdate: "state_update", state: "idle", background: null });
  assert.equal(tracker.hasWork(), true);
  tracker.observe("child", { sessionUpdate: "state_update", state: "running" });
  assert.equal(tracker.canCancel(first.childKey, first.generation), undefined);
  const second = tracker.snapshot()[0];
  assert.equal(tracker.canCancel(second.childKey, second.generation), "child");
  tracker.observe("child", { sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: "child result" } });
  tracker.observe("child", { sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" });
  tracker.observe("root", { sessionUpdate: "state_update", state: "idle", background: [] });
  await tracker.wait();
  assert.equal(tracker.snapshot()[0].text, "child result");
});

const readerScript = String.raw`
import { createInterface } from "node:readline";
const version = Number(process.argv[1]);
const send = msg => console.log(JSON.stringify({jsonrpc:"2.0", ...msg}));
let reads = 0;
for await(const line of createInterface({input:process.stdin})) {
 const {id,method,params} = JSON.parse(line);
 if(method==="initialize") send({id,result:version===1 ?
   {protocolVersion:1, agentCapabilities:{sessionCapabilities:{list:{}}}, _meta:{sessionRead:{supported:true}}} :
   {protocolVersion:2, info:{name:"reader",version:"1"},capabilities:{session:{}}, _meta:{sessionRead:{supported:true}}}});
 else if(method==="session/list") send({id,result:{sessions:[{sessionId:"read",cwd:process.cwd()}]}});
 else if(method==="_session/read") {
   reads++;
   send({method:"session/update",params:{sessionId:"read",update:{sessionUpdate:"agent_message_chunk",messageId:"m"+reads,content:{type:"text",text:String(reads)}}}});
   send({id,result:{cursorId:String(reads)}});
 } else throw new Error("unexpected "+method);
}`;

for (const acpVersion of [1, 2] as const) {
  test(`ACP v${acpVersion} reader 复用原进程并跨准备预算读取`, async () => {
    const reader = await openSessionReader({ acpVersion, command: process.execPath, args: ["--input-type=module", "-e", readerScript, String(acpVersion)] },
      { cwd: tmpdir(), workspace: standaloneWorkspace(tmpdir()),  sessionId: "read", timeoutMs: 600 });
    try {
      const first = await reader.read();
      assert.equal(first.cursorId, "1");
      await new Promise(resolve => setTimeout(resolve, 1300));
      const second = await reader.read(first.cursorId);
      assert.equal(second.cursorId, "2");
      assert.deepEqual(second.events.map(event => event.update.content), [{type:"text",text:"2"}]);
    } finally { await reader.close(); }
  });
}

const childScript = String.raw`
import { createInterface } from "node:readline";
const version = Number(process.argv[1]);
const send = msg => console.log(JSON.stringify({jsonrpc:"2.0", ...msg}));
const update = (sessionId,update) => send({method:"session/update",params:{sessionId,update}});
const state = (sessionId,state,stopReason,background) => update(sessionId,{sessionUpdate:"state_update",state,stopReason,background});
const mirror = (sessionId,state,stopReason) => update("parent",{sessionUpdate:"subagent_update",sessionId,capabilities:{cancel:{}},state:{state,stopReason}});
for await(const line of createInterface({input:process.stdin})) {
 const {id,method,params} = JSON.parse(line);
 if(method==="initialize") send({id,result:version===1 ?
 {protocolVersion:1,agentInfo:{name:"@agentclientprotocol/claude-agent-acp",version:"0.119.2"},agentCapabilities:{sessionCapabilities:{resume:{}}}} :
 {protocolVersion:2,info:{name:"@agentclientprotocol/claude-agent-acp",version:"0.119.2"},capabilities:{session:{}}}});
 else if(method==="session/new") {if(version===2) state("parent","idle"); send({id,result:{sessionId:"parent"}});}
 else if(method==="session/prompt") {
    if(version===2){send({id,result:{messageId:"u"}});state("parent","running");update("parent",{sessionUpdate:"user_message_chunk",messageId:"u",content:{type:"text",text:"q"}});}
    mirror("child","running");
    update("parent",{sessionUpdate:"agent_message_chunk",messageId:"answer",content:{type:"text",text:"parent reply"}});
    if(version===1) send({id,result:{stopReason:"end_turn"}});
    else state("parent","idle","end_turn",[{type:"subagent",sessionId:"child"}]);
 } else if(method==="session/cancel") {
    if(params.sessionId!=="child") throw Error("wrong cancel target");
    update("child",{sessionUpdate:"agent_message_chunk",messageId:"childreply",content:{type:"text",text:"child reply"}});
    mirror("child","idle","cancelled");
    if(version===2) state("parent","idle","end_turn",[]);
 }
}`;
for (const acpVersion of [1,2] as const) {
  test(`ACP v${acpVersion} 父答复先交付并可单独取消子会话`,async () => {
    let snapshots: import("./adapter.ts").SubagentSnapshot[] = [];
    let handle: import("./adapter.ts").SubagentHandle | undefined;
    let delivered = false;
    const result = await runTool({acpVersion,command:process.execPath,args:["--input-type=module","-e",childScript,String(acpVersion)]},{
      cwd: tmpdir(), workspace: standaloneWorkspace(tmpdir()),  timeoutMs:3000, prompt:"q", unlimitedExecution:true,backgroundGraceMs:50,
      onSubagents: value=>{ snapshots=value; },
      onSubagentHandle:value=>{ handle=value; },
      async onParentDelivered(result) {
        assert.equal(result.text,"parent reply");
        assert.equal(snapshots.length,1);
        assert.equal(snapshots[0].state,"running");
        delivered=true;
        assert.equal(await handle?.cancel(snapshots[0].childKey,snapshots[0].generation),true);
      },
    });
    assert.equal(delivered,true);
    assert.equal(result.text,"parent reply");
    assert.equal(snapshots[0].text,"child reply");
    assert.equal(snapshots[0].stopReason,"cancelled");
  });
}

const formScript = String.raw`
import { createInterface } from "node:readline";
const version = Number(process.argv[1]);
const send = msg => console.log(JSON.stringify({jsonrpc:"2.0", ...msg}));
const update = (sessionId,update) => send({method:"session/update",params:{sessionId,update}});
const state = (sessionId,state,stopReason,background) => update(sessionId,{sessionUpdate:"state_update",state,stopReason,background});
const mirror = (sessionId,state,stopReason) => update("parent",{sessionUpdate:"subagent_update",sessionId,capabilities:{cancel:{}},state:{state,stopReason}});
let remaining = 2;
for await(const line of createInterface({input:process.stdin})) {
 const {id,method,params,result} = JSON.parse(line);
 if(method==="initialize") send({id,result:version===1 ?
 {protocolVersion:1,agentInfo:{name:"@agentclientprotocol/claude-agent-acp",version:"0.119.2"},agentCapabilities:{sessionCapabilities:{resume:{}}}} :
 {protocolVersion:2,info:{name:"@agentclientprotocol/claude-agent-acp",version:"0.119.2"},capabilities:{session:{}}}});
 else if(method==="session/new") {if(version===2) state("parent","idle"); send({id,result:{sessionId:"parent"}});}
 else if(method==="session/prompt") {
    if(version===2){send({id,result:{messageId:"u"}});state("parent","running");update("parent",{sessionUpdate:"user_message_chunk",messageId:"u",content:{type:"text",text:"q"}});}
    mirror("a","running");mirror("b","running");
    update("parent",{sessionUpdate:"agent_message_chunk",messageId:"answer",content:{type:"text",text:"parent reply"}});
    if(version===1) send({id,result:{stopReason:"end_turn"}});
    else state("parent","idle","end_turn",[{type:"subagent",sessionId:"a"},{type:"subagent",sessionId:"b"}]);
    setTimeout(()=>{
      for(const [id,sessionId] of [[100,"a"],[101,"b"]]) send({id,method:"elicitation/create",params:{sessionId,mode:"form",message:sessionId,requestedSchema:{type:"object",properties:{x:{type:"string"}},required:["x"]}}});
    },50);
 } else if (id===100 || id===101) {
   const sessionId = id===100 ? "a":"b";
   update(sessionId,{sessionUpdate:"agent_message_chunk",messageId:"m",content:{type:"text",text:JSON.stringify(result)}});
   mirror(sessionId,"idle","end_turn");
   if(--remaining===0 && version===2) state("parent","idle","end_turn",[]);
 }
}`;

for (const acpVersion of [1,2] as const) {
  test(`ACP v${acpVersion} 父交付后仍可并行接收两个子级表单`, async () => {
    let snapshots: import("./adapter.ts").SubagentSnapshot[] = [];
    const entered = new Set<string>();
    const allEntered = Promise.withResolvers<void>();
    let delivered = false;
    const stop = AbortSignal.timeout(4000);
    const result = await runTool({acpVersion,command:process.execPath,args:["--input-type=module","-e",formScript,String(acpVersion)]},{
      cwd: tmpdir(), workspace: standaloneWorkspace(tmpdir()),  timeoutMs:3000, prompt:"q", unlimitedExecution:true,backgroundGraceMs:50, signal:stop,
      onSubagents: value=>{ snapshots=value; },
      onParentDelivered(){ delivered=true; },
      async onElicitation(form, _signal, childKey) {
        assert(delivered);
        assert.equal(snapshots.find(child=>child.childKey===childKey)?.sessionId,form.message);
        entered.add(form.message);
        if(entered.size===2) allEntered.resolve();
        await allEntered.promise;
        return {action:"accept",content:{x:form.message}};
      },
    });
    assert.equal(result.text,"parent reply");
    assert.equal(entered.size,2);
    for (const child of snapshots) assert.deepEqual(JSON.parse(child.text), {action:"accept",content:{x:child.sessionId}});
  });
}

test("ACP v2 终态早于回执且有后续根会话时单独展示和等待", async () => {
  const script = String.raw`
    import { createInterface } from "node:readline";
    const send=msg=>console.log(JSON.stringify({jsonrpc:"2.0",...msg}));
    const update=(sessionId, update)=>send({method:"session/update",params:{sessionId,update}});
    const state=(sessionId,state,stopReason,background)=>update(sessionId,{sessionUpdate:"state_update",state,stopReason,background});
    for await(const line of createInterface({input:process.stdin})){
      const {id,method}=JSON.parse(line);
      if(method==="initialize")send({id,result:{protocolVersion:2,info:{name:"test",version:"1"},capabilities:{session:{}}}});
      else if(method==="session/new"){state("p","idle");send({id,result:{sessionId:"p"}});}
      else if(method==="session/prompt"){
        state("p","running");
        update("p",{sessionUpdate:"user_message_chunk",messageId:"user",content:{type:"text",text:"q"}});
        update("p",{sessionUpdate:"agent_message_chunk",messageId:"answer",content:{type:"text",text:"initial reply"}});
        update("p",{sessionUpdate:"subagent_update",sessionId:"c",state:{state:"running"}});
        state("p","idle","end_turn",[{type:"subagent",sessionId:"c"}]);
        update("p",{sessionUpdate:"subagent_update",sessionId:"c",state:{state:"idle",stopReason:"end_turn"}});
        state("p","running",undefined,[]);
        update("p",{sessionUpdate:"agent_message_chunk",messageId:"later",content:{type:"text",text:"follow-up reply"}});
        send({id,result:{messageId:"user"}});
        setTimeout(()=>state("p","idle","end_turn",[]),100);
      }
    }
  `;
  let snapshots: import("./adapter.ts").SubagentSnapshot[] = [];
  let delivered = false;
  const result=await runTool({acpVersion:2,command:process.execPath,args:["--input-type=module","-e",script]},{
    cwd: tmpdir(), workspace: standaloneWorkspace(tmpdir()),  timeoutMs:3000, prompt:"q", unlimitedExecution:true,backgroundGraceMs:50, onSubagents: value=>{ snapshots=value; },
    onParentDelivered(value){ assert.equal(value.text,"initial reply"); delivered=true; },
  });
  assert.equal(delivered,true);
  assert.equal(result.text,"initial reply");
  assert.equal(snapshots.find(child=>child.title==="父会话后续工作")?.text,"follow-up reply");
  assert.equal(snapshots.find(child=>child.title==="父会话后续工作")?.cancelSupported,false);
});

test("同一游标完全回放可重建，rewind 精确撤销后续实体", () => {
  const cursors = new SessionCursors();
  for (const id of ["old", "new"]) {
    cursors.observe({sessionUpdate:"agent_message_chunk",messageId:id});
    cursors.observe({sessionUpdate:"cursor_update",cursorId:id,anchor:{type:"agent_message",messageId:id,position:"after"},capabilities:{fork:{}}});
  }
  assert.deepEqual(cursors.rewind("old"),["old","new"]);
  assert(cursors.snapshot().every(point=>!point.canFork));
  cursors.reset();
  cursors.observe({sessionUpdate:"agent_message_chunk",messageId:"replayed-new"});
  cursors.observe({sessionUpdate:"cursor_update",cursorId:"old",anchor:{type:"agent_message",messageId:"replayed-new",position:"after"},capabilities:{fork:{}}});
  assert.deepEqual(cursors.snapshot().map(point=>[point.cursorId,point.anchor.messageId,point.canFork]),[["old","replayed-new",true]]);
});

test("ACP v2 子级撤回表单不撤销并行兄弟请求", async () => {
  const script = formScript.replace(
    '},50);',
    '},50); setTimeout(()=>send({method:"$/cancel_request",params:{requestId:100}}),100);',
  );
  let snapshots: import("./adapter.ts").SubagentSnapshot[] = [];
  const cancelled: string[] = [];
  const entered: string[] = [];
  let delivered = false;
  const result = await runTool({acpVersion:2,command:process.execPath,args:["--input-type=module","-e",script,"2"]},{
    cwd: tmpdir(), workspace: standaloneWorkspace(tmpdir()),  timeoutMs:3000, prompt:"q", unlimitedExecution:true,backgroundGraceMs:50, signal:AbortSignal.timeout(4000),
    onSubagents:value=>{snapshots=value;}, onParentDelivered(){delivered=true;},
    async onElicitation(form, signal, childKey) {
      assert(delivered);
      const child=snapshots.find(item=>item.childKey===childKey);
      assert.equal(child?.sessionId,form.message);
      entered.push(form.message);
      if(form.message==="a"){
        await new Promise<void>(resolve=>signal.addEventListener("abort",()=>resolve(),{once:true}));
        cancelled.push(form.message);
        return {action:"cancel"};
      }
      await new Promise(resolve=>setTimeout(resolve,100));
      assert(!signal.aborted);
      return {action:"accept",content:{x:"b"}};
    },
  });
  assert.equal(result.text,"parent reply");
  assert.deepEqual(entered.sort(),["a","b"]);
  assert.deepEqual(cancelled,["a"]);
  assert.deepEqual(JSON.parse(snapshots.find(child=>child.sessionId==="b")!.text),{action:"accept",content:{x:"b"}});
});

for (const acpVersion of [1,2] as const) {
  test(`ACP v${acpVersion} 父结束与整轮停止竞争时等待父结果落库`, async () => {
    const stop = new AbortController();
    let persisted = false;
    let handle: import("./adapter.ts").SubagentHandle | undefined;
    const pending = runTool({acpVersion,command:process.execPath,args:["--input-type=module","-e",childScript,String(acpVersion)]},{
      cwd: tmpdir(), workspace: standaloneWorkspace(tmpdir()),  timeoutMs:3000, prompt:"q", unlimitedExecution:true,backgroundGraceMs:50, signal:stop.signal,
      onSubagents() {},
      onSubagentHandle:value=>{ handle=value; },
      onPromptTerminal:()=>stop.abort(),
      async onParentDelivered(result) {
        assert.equal(result.text,"parent reply");
        await new Promise(resolve=>setTimeout(resolve,30));
        persisted=true;
      },
    });
    await assert.rejects(pending, /已中止/);
    assert.equal(persisted,true);
    assert.equal(handle,undefined);
  });
}

test("ACP v1 主轮与子级同时请求表单，拒绝子级仍保留父答复", async () => {
  const script = String.raw`
    import {createInterface} from "node:readline";
    const send=msg=>console.log(JSON.stringify({jsonrpc:"2.0",...msg}));
    const update=(sessionId,update)=>send({method:"session/update",params:{sessionId,update}});
    let promptId, rootResult, childResult;
    for await(const line of createInterface({input:process.stdin})){
      const {id,method,result}=JSON.parse(line);
      if(method==="initialize")send({id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}}}}});
      else if(method==="session/new")send({id,result:{sessionId:"parent"}});
      else if(method==="session/prompt"){
        promptId=id;
        update("parent",{sessionUpdate:"subagent_update",sessionId:"child",capabilities:{cancel:{}},state:{state:"running"}});
        for(const [id,sessionId] of [[100,"parent"],[101,"child"]])send({id,method:"elicitation/create",params:{sessionId,mode:"form",message:sessionId,requestedSchema:{type:"object",properties:{x:{type:"string"}},required:["x"]}}});
      } else if(id===100 || id===101){
        if(id===100)rootResult=result;else childResult=result;
        if(rootResult&&childResult){
          update("parent",{sessionUpdate:"subagent_update",sessionId:"child",state:{state:"idle",stopReason:"end_turn"}});
          update("parent",{sessionUpdate:"agent_message_chunk",messageId:"reply",content:{type:"text",text:JSON.stringify({rootResult,childResult})}});
          send({id:promptId,result:{stopReason:"end_turn"}});
        }
      }
    }
  `;
  const entered=new Set<string>();
  const concurrent=Promise.withResolvers<void>();
  let snapshots: import("./adapter.ts").SubagentSnapshot[]=[];
  const result=await runTool({acpVersion:1,command:process.execPath,args:["--input-type=module","-e",script]},{
    cwd: tmpdir(), workspace: standaloneWorkspace(tmpdir()), timeoutMs:3000,prompt:"q",unlimitedExecution:true,backgroundGraceMs:50,signal:AbortSignal.timeout(4000),
    onSubagents:value=>{snapshots=value;},
    async onElicitation(form,_signal,childKey){
      if(form.message==="parent")assert.equal(childKey,undefined);
      else assert.equal(snapshots.find(child=>child.childKey===childKey)?.sessionId,"child");
      entered.add(form.message);
      if(entered.size===2)concurrent.resolve();
      await concurrent.promise;
      return childKey?{action:"cancel"}:{action:"accept",content:{x:"root"}};
    },
  });
  assert.deepEqual(JSON.parse(result.text),{rootResult:{action:"accept",content:{x:"root"}},childResult:{action:"cancel"}});
});

test("同一派发的游标按实体首现排序，迟到的修订不改变轮末位置", () => {
  const cursors = new SessionCursors();
  cursors.beginTurn();
  for (const messageId of ["a", "b"]) cursors.observe({ sessionUpdate: "agent_message", messageId });
  for (const messageId of ["b", "a"]) cursors.observe({ sessionUpdate: "cursor_update", cursorId: messageId,
    anchor: { type: "agent_message", messageId, position: "after" }, capabilities: { fork: {} } });
  cursors.observe({ sessionUpdate: "agent_message", messageId: "a" });
  cursors.finishTurn();
  assert.deepEqual(cursors.snapshot(true).map(p => [p.cursorId, p.boundary]), [["a", "during"], ["b", "after"]]);
});

test("子会话交回消息按双向视图去重，委派指令不作为答复", () => {
  const tracker = new Subagents(() => {});
  tracker.setRoot("root");
  tracker.observe("root", { sessionUpdate: "subagent_update", sessionId: "c" });
  const msg = { sessionUpdate: "session_message", messageId: "reply", senderSessionId: "c",
    recipientSessionId: "root", content: [{type:"text", text:"child answer"}] };
  tracker.observe("c", { ...msg, messageId:"question", senderSessionId:"root", recipientSessionId:"c" });
  assert.equal(tracker.snapshot()[0].text, "");
  tracker.observe("c", { ...msg, recipientMessageId:"other-id" });
  tracker.observe("root", { ...msg, senderMessageId:"reply", messageId:"other-id" });
  assert.equal(tracker.snapshot()[0].text, "child answer");
});

for (const acpVersion of [1, 2] as const) {
  test(`ACP v${acpVersion} 只读工具不返回时按单次预算终止等待并清理`, { timeout: 6000 }, async () => {
    const script = readerScript.replace("reads++;", "continue;");
    const reader = await openSessionReader({acpVersion, command:process.execPath,
      args:["--input-type=module","-e",script,String(acpVersion)]}, { cwd: tmpdir(), workspace: standaloneWorkspace(tmpdir()), sessionId:"read",timeoutMs:1000 });
    const fallback = setTimeout(() => void reader.close(), 3600);
    try { await assert.rejects(reader.read(), /读取超时/); }
    finally { clearTimeout(fallback); await reader.close(); }
  });

  test(`ACP v${acpVersion} 父交付后适配器关闭输出但不退出，回收后台等待`, { timeout: 6000 }, async () => {
    const script = 'import { closeSync } from "node:fs";\n' + childScript.replace('mirror("child","running");',
      'mirror("child","running"); setTimeout(()=>closeSync(1),100);');
    let delivered = 0;
    let latest: import("./adapter.ts").SubagentSnapshot[] = [];
    const result = await runTool({acpVersion,command:process.execPath,args:["--input-type=module","-e",script,String(acpVersion)]},{
      cwd: tmpdir(), workspace: standaloneWorkspace(tmpdir()), timeoutMs:2500,prompt:"q",unlimitedExecution:true,backgroundGraceMs:50,signal:AbortSignal.timeout(4200),
      onSubagents: value=>{ latest=value; },onParentDelivered:()=>{ delivered++; },
    });
    assert.equal(delivered, 1);
    assert.equal(result.text, "parent reply");
    assert.equal(latest[0].state, "disconnected");
    assert.equal(latest[0].cancelSupported, false);
  });
}

test("子答复和根后续消息省略 content 时保留全文，null 和空列表明确撤回", () => {
  const tracker = new Subagents(() => {});
  tracker.setRoot("parent");
  tracker.observe("parent", {sessionUpdate:"subagent_update",sessionId:"child"});
  tracker.parentEnded();
  for (const session of ["child", "parent"]) {
    const view = () => tracker.snapshot().find(item => item.sessionId === session)?.text;
    tracker.observe(session, {sessionUpdate:"agent_message_chunk",messageId:"m",content:{type:"text",text:"hello"}});
    tracker.observe(session, {sessionUpdate:"agent_message",messageId:"m",_meta:{label:"new"}});
    assert.equal(view(), "hello");
    tracker.observe(session, {sessionUpdate:"agent_message",messageId:"m",content:[]});
    assert.equal(view(), "");
  }
  const message = { sessionUpdate:"session_message", messageId:"report", senderSessionId:"child",recipientSessionId:"parent" };
  tracker.observe("parent", { ...message, content:[{type:"text",text:"report"}] });
  tracker.observe("parent", { ...message, _meta:{} });
  assert.equal(tracker.snapshot()[0].text, "report");
  tracker.observe("parent", { ...message, content:null });
  assert.equal(tracker.snapshot()[0].text, "");
});

test("session_message 流式正文早于参与者，迟到的跨视图链接不重复或串入父级", () => {
  const tracker = new Subagents(() => {});
  tracker.setRoot("root");
  tracker.observe("root", {sessionUpdate:"subagent_update",sessionId:"child"});
  const upsert = { sessionUpdate:"session_message",senderSessionId:"child",recipientSessionId:"root" };
  const chunk = { sessionUpdate:"session_message_chunk", content:{type:"text",text:"ok"} };
  tracker.observe("root",{...chunk,messageId:"in"});
  assert.equal(tracker.snapshot()[0].text,"");
  tracker.observe("root",{...upsert,messageId:"in"});
  assert.equal(tracker.snapshot()[0].text,"ok");
  tracker.observe("child",{...upsert,messageId:"out",recipientMessageId:"in"});
  tracker.observe("child",{...chunk,messageId:"out"});
  assert.equal(tracker.snapshot()[0].text,"ok");
  tracker.observe("root",{sessionUpdate:"session_message",messageId:"in",senderMessageId:"out"});
  tracker.observe("root",{sessionUpdate:"session_message",messageId:"in",content:null});
  assert.equal(tracker.snapshot()[0].text,"");
  tracker.observe("root",{...chunk,messageId:"in"});
  tracker.observe("child",{...chunk,messageId:"out"});
  assert.equal(tracker.snapshot()[0].text,"ok");
});

test("首条提问与稍后状态以及 unknown 恢复共用代次", () => {
  const tracker = new Subagents(() => {});
  tracker.setRoot("root");
  tracker.observe("root", {sessionUpdate:"subagent_update", sessionId:"child", capabilities:{cancel:{}}});
  const end = tracker.interaction("child")!;
  const generation = tracker.generation("child");
  tracker.observe("child",{sessionUpdate:"state_update",state:"requires_action"});
  assert.equal(tracker.generation("child"),generation);
  tracker.observe("child",{sessionUpdate:"state_update",state:"unknown"});
  tracker.observe("child",{sessionUpdate:"state_update",state:"running"});
  assert.equal(tracker.generation("child"),generation);
  end();
  tracker.observe("child",{sessionUpdate:"state_update",state:"idle",stopReason:"end_turn"});
  tracker.observe("child",{sessionUpdate:"state_update",state:"running"});
  assert.notEqual(tracker.generation("child"),generation);
});

test("只有恢复关联而没有当前工作时不投影历史子 Agent", () => {
  const tracker = new Subagents(() => {});
  tracker.setRoot("root");
  tracker.observe("root",{sessionUpdate:"subagent_update",sessionId:"child",state:{state:"running"},capabilities:{cancel:{}}},true);
  tracker.observe("child",{sessionUpdate:"agent_message_chunk",messageId:"history",content:{type:"text",text:"old answer"}},true);
  assert.deepEqual(tracker.snapshot(),[]);
  assert.equal(tracker.isChild("child"),true);
  tracker.observe("root",{sessionUpdate:"subagent_update",sessionId:"child",state:{state:"idle",stopReason:"end_turn"}});
  assert.deepEqual(tracker.snapshot(),[]);
  tracker.observe("root",{sessionUpdate:"subagent_update",sessionId:"child",state:{state:"running"},capabilities:{cancel:{}}});
  assert.equal(tracker.snapshot()[0].text,"");
  tracker.observe("child",{sessionUpdate:"agent_message_chunk",messageId:"new",content:{type:"text",text:"new answer"}});
  assert.equal(tracker.snapshot()[0].text,"new answer");
});

test("整轮后续用户消息前的锚点属于 during", () => {
  const cursors = new SessionCursors();
  cursors.beginTurn();
  for (const [type, id] of [["user_message","first"],["agent_message","reply"],["user_message","steer"]]) {
    cursors.observe({sessionUpdate:type,messageId:id});
    cursors.observe({sessionUpdate:"cursor_update",cursorId:id,anchor:{type,position:"before",messageId:id},capabilities:{fork:{}}});
  }
  assert.deepEqual(cursors.snapshot(true).map(p=>p.boundary),["before","during","during"]);
});

test("子树正文限额按 UTF-8 字节控制且保留后续子会话", () => {
  const tracker = new Subagents(() => {});
  tracker.setRoot("root");
  for(let n=0;n<12;n++){
    const sessionId = "child"+n;
    tracker.observe("root",{sessionUpdate:"subagent_update", sessionId, state:{state:"running"},capabilities:{cancel:{}}});
    tracker.observe(sessionId,{sessionUpdate:"agent_message_chunk",messageId:"reply",content:{type:"text",text:"中".repeat(24000)}});
  }
  const children = tracker.snapshot();
  assert.equal(children.length,12);
  assert(children.some(c=>c.truncated));
  assert(children.every(c=>Buffer.byteLength(c.text)<=24*1024 && c.text.isWellFormed()));
  assert(children.reduce((sum,c)=>sum+Buffer.byteLength(c.text),0)<=256*1024);
});

for (const acpVersion of [1,2] as const) {
  test(`ACP v${acpVersion} 先提问再状态仍能接受答案`,async()=>{
    const script=formScript.replace('mirror("a","running");mirror("b","running");',
      'update("parent",{sessionUpdate:"subagent_update",sessionId:"a"});mirror("b","running");')
      .replace('},50);','},50); setTimeout(()=>mirror("a","requires_action"),110);');
    let snapshots: import("./adapter.ts").SubagentSnapshot[]=[];
    const result=await runTool({acpVersion,command:process.execPath,args:["--input-type=module","-e",script,String(acpVersion)]},{
      cwd: tmpdir(), workspace: standaloneWorkspace(tmpdir()), timeoutMs:3000,prompt:"q",unlimitedExecution:true,backgroundGraceMs:50,signal:AbortSignal.timeout(4000),
      onSubagents:children=>snapshots=children,onParentDelivered(){},
      async onElicitation(form){ await new Promise(resolve=>setTimeout(resolve,200));return {action:"accept",content:{x:form.message}}; }
    });
    assert.equal(result.text,"parent reply");
    for (const child of snapshots) assert.deepEqual(JSON.parse(child.text),{action:"accept",content:{x:child.sessionId}});
  });
}

for (const acpVersion of [1,2] as const) {
  test(`ACP v${acpVersion} 父提前交付冻结用量而非等待子任务收尾`, async () => {
    const script=childScript.replace('background});','background,usage:stopReason==="end_turn"?{inputTokens:3,outputTokens:4,totalTokens:7}:undefined});')
      .replace('result:{stopReason:"end_turn"}});','result:{stopReason:"end_turn",usage:{inputTokens:3,outputTokens:4,totalTokens:7}}});');
    let children: import("./adapter.ts").SubagentSnapshot[] = [];
    let handle: import("./adapter.ts").SubagentHandle | undefined;
    let frozen: import("./telemetry.ts").ToolTelemetry | undefined;
    const result=await runTool({acpVersion,command:process.execPath,args:["--input-type=module","-e",script,String(acpVersion)]},{
      cwd: tmpdir(), workspace: standaloneWorkspace(tmpdir()), timeoutMs:3000,prompt:"q",unlimitedExecution:true,backgroundGraceMs:50,signal:AbortSignal.timeout(4000),
      onSubagents:items=>children=items,onSubagentHandle:value=>handle=value,
      async onParentDelivered(result,telemetry) {
        assert.equal(result.text,"parent reply");
        assert.equal(telemetry?.tokens?.totalTokens,7);
        assert.equal(typeof telemetry?.firstOutputMs,"number");
        frozen=telemetry;
        assert.equal(await handle?.cancel(children[0].childKey,children[0].generation),true);
      },
      onTelemetry(sample) {
        assert.notEqual(sample, frozen);
        sample.tokens!.totalTokens=999;
      },
    });
    assert.equal(result.text,"parent reply");
    assert.equal(frozen?.tokens?.totalTokens,7);
  });
}

test("ACP v1 恢复历史关联不把此前子结果写入新轮反馈", async () => {
  const script = String.raw`
import {createInterface} from "node:readline";
const send=msg=>console.log(JSON.stringify({jsonrpc:"2.0",...msg}));
const update=(sessionId,update)=>send({method:"session/update",params:{sessionId,update}});
for await (const line of createInterface({input:process.stdin})) {
  const {method,id}=JSON.parse(line);
  if(method==="initialize") send({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}});
  else if(method==="session/load"){
    update("root",{sessionUpdate:"subagent_update",sessionId:"old",state:{state:"idle",stopReason:"end_turn"}});
    update("old",{sessionUpdate:"agent_message_chunk",messageId:"previous",content:{type:"text",text:"history"}});
    send({id,result:{}});
  }else if(method==="session/prompt"){
    update("root",{sessionUpdate:"agent_message_chunk",messageId:"current",content:{type:"text",text:"current only"}});
    send({id,result:{stopReason:"end_turn"}});
  }else send({id,result:{}});
}
`;
  let children: import("./adapter.ts").SubagentSnapshot[]=[];
  const result=await runTool({acpVersion:1,command:process.execPath,args:["--input-type=module","-e",script]},
    {cwd: tmpdir(), workspace: standaloneWorkspace(tmpdir()), resume:{sessionId:"root",requireListed:false},timeoutMs:3000,prompt:"q",onSubagents:items=>children=items});
  assert.equal(result.text,"current only");
  assert.deepEqual(children,[]);
});

test("单个子答复按 UTF-8 边界截断，后续块不能抹掉交回消息的省略提示", () => {
  const tracker = new Subagents(() => {});
  tracker.setRoot("root");
  tracker.observe("root", { sessionUpdate: "subagent_update", sessionId: "child" });
  tracker.observe("child", { sessionUpdate: "agent_message", messageId: "m",
    content: [{ type: "text", text: "中".repeat(9000) }] });
  const [row] = tracker.snapshot();
  assert.equal(row.text.length, 8192);
  assert.equal(row.truncated, true);

  const second = new Subagents(() => {});
  second.setRoot("root");
  second.observe("root", { sessionUpdate: "subagent_update", sessionId: "child" });
  const report = { sessionUpdate: "session_message", messageId: "report", senderSessionId: "child", recipientSessionId: "root" };
  second.observe("root", { ...report, content: [{ type: "text", text: "x".repeat(24574) + "字" }] });
  second.observe("root", { sessionUpdate: "session_message_chunk", messageId: "report", content: { type: "text", text: "a" } });
  assert.equal(second.snapshot()[0].truncated, true);
  second.observe("root", { ...report, content: [{ type: "text", text: "替换" }] });
  assert.equal(second.snapshot()[0].truncated, undefined);
});

for (const acpVersion of [1, 2] as const) {
  test(`ACP v${acpVersion} 仅声明子会话并提问，答复后没有状态帧也应释放`, async () => {
    const script = formScript
      .replace('mirror("a","running");mirror("b","running");',
        'update("parent",{sessionUpdate:"subagent_update",sessionId:"a"});mirror("b","running");')
      .replace('mirror(sessionId,"idle","end_turn");', 'if(sessionId==="b") mirror(sessionId,"idle","end_turn");');
    let snapshots: import("./adapter.ts").SubagentSnapshot[] = [];
    const result = await runTool({
      acpVersion, command: process.execPath, args: ["--input-type=module", "-e", script, String(acpVersion)],
    }, {
      cwd: tmpdir(), workspace: standaloneWorkspace(tmpdir()),  timeoutMs: 3000, prompt: "q", unlimitedExecution: true,backgroundGraceMs:50, signal: AbortSignal.timeout(4000),
      onSubagents(items) { snapshots = items; },
      onParentDelivered() {},
      async onElicitation(form) { return { action: "accept", content: { x: form.message } }; },
    });
    assert.equal(result.text, "parent reply");
    const child = snapshots.find(item => item.sessionId === "a")!;
    assert.deepEqual(JSON.parse(child.text), { action: "accept", content: { x: "a" } });
    assert.equal(child.state, "disconnected");
  });
}

test("根会话任何后台项都计入工作，null 沿用上次列表，[] 表示全部结束", () => {
  const counts: number[] = [];
  const tracker = new Subagents(() => {}, count => counts.push(count));
  tracker.setRoot("root");
  tracker.parentEnded();
  tracker.observe("root", { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background: [{ type: "terminal", terminalId: "t" }] });
  assert.equal(tracker.hasWork(), true);
  assert.equal(tracker.backgroundCount(), 1);
  tracker.observe("root", { sessionUpdate: "state_update", state: "idle", background: null });
  assert.equal(tracker.hasWork(), true);
  tracker.observe("root", { sessionUpdate: "state_update", state: "idle", background: [{ type: "tool_call", toolCallId: "m" }, { type: "terminal", terminalId: "t" }] });
  assert.equal(tracker.backgroundCount(), 2);
  tracker.observe("root", { sessionUpdate: "state_update", state: "idle", background: [] });
  assert.equal(tracker.hasWork(), false);
  assert.deepEqual(counts, [1, 2, 0]);
});

test("B04 子任务正文超过展示上限后，只有真实追加、替换和新消息刷新进展", () => {
  let progress = 0;
  const tracker = new Subagents(() => {}, undefined, undefined, () => progress++);
  tracker.setRoot("root");
  tracker.observe("root", { sessionUpdate: "subagent_update", sessionId: "child" });
  const prefix = "x".repeat(24 * 1024);
  const message = (text: string, messageId = "m", sessionUpdate = "agent_message") =>
    tracker.observe("child", { sessionUpdate, messageId, content: { type: "text", text } });
  message(prefix);
  const start = progress;
  message("a", "m", "agent_message_chunk");
  message(prefix + "a");
  message(prefix + "b");
  message(prefix + "b");
  message("new", "next");
  message("new", "next");
  assert.equal(progress - start, 3);
  assert.equal(tracker.snapshot()[0].text, prefix);
  assert.equal(tracker.snapshot()[0].truncated, true);
});

test("B04 子任务超限工具活动仍计入启动和结束，重复终态不刷新", () => {
  let progress = 0;
  const tracker = new Subagents(() => {}, undefined, undefined, () => progress++);
  tracker.setRoot("root");
  tracker.observe("root", { sessionUpdate: "subagent_update", sessionId: "child" });
  const tool = (id: string, status: string, sessionUpdate = "tool_call") =>
    tracker.observe("child", { sessionUpdate, toolCallId: id, kind: "execute", status });
  for (let i = 0; i < 128; i++) tool(String(i), "completed");
  const start = progress;
  tool("extra", "in_progress");
  tool("extra", "in_progress");
  tool("extra", "completed", "tool_call_update");
  tool("extra", "completed", "tool_call_update");
  assert.equal(progress - start, 2);
  assert.equal(tracker.snapshot()[0].activities?.length, 128);
});

test("B04 子任务工具活动总展示达到 1024 条后仍识别新任务进展", () => {
  let progress = 0;
  const tracker = new Subagents(() => {}, undefined, undefined, () => progress++);
  tracker.setRoot("root");
  const tool = (child: string, id: string, status: string) =>
    tracker.observe(child, { sessionUpdate: "tool_call", toolCallId: id, kind: "execute", status });
  for (let n = 0; n < 8; n++) {
    const child = "child-" + n;
    tracker.observe("root", { sessionUpdate: "subagent_update", sessionId: child });
    for (let i = 0; i < 128; i++) tool(child, String(i), "completed");
  }
  tracker.observe("root", { sessionUpdate: "subagent_update", sessionId: "extra" });
  const start = progress;
  tool("extra", "0", "in_progress");
  tool("extra", "0", "in_progress");
  tool("extra", "0", "completed");
  tool("extra", "0", "completed");
  assert.equal(progress - start, 2);
  assert.equal(tracker.snapshot().at(-1)?.activities?.length, 0);
  assert.equal(tracker.snapshot().at(-1)?.truncated, true);
});

test("B04 子任务跨会话答复截断后仅真实变化刷新进展", () => {
  let progress = 0;
  const tracker = new Subagents(() => {}, undefined, undefined, () => progress++);
  tracker.setRoot("root");
  tracker.observe("root", { sessionUpdate: "subagent_update", sessionId: "child" });
  const prefix = "x".repeat(24 * 1024);
  const reply = (text: string) => tracker.observe("root", {
    sessionUpdate: "session_message", messageId: "m", senderSessionId: "child",
    recipientSessionId: "root", content: [{ type: "text", text }],
  });
  reply(prefix + "a");
  const start = progress;
  reply(prefix + "b");
  reply(prefix + "b");
  assert.equal(progress - start, 1);
  assert.equal(tracker.snapshot()[0].text, prefix);
});

test("B04 后台身份变化刷新进展，忽略顺序、元数据、历史和重复快照", () => {
  let progress = 0;
  const counts: number[] = [];
  const tracker = new Subagents(() => {}, count => counts.push(count), undefined, () => progress++);
  tracker.setRoot("root");
  tracker.observe("root", { sessionUpdate: "subagent_update", sessionId: "child" });
  const terminal = { type: "terminal", terminalId: "a" };
  const tool = { type: "tool_call", toolCallId: "b" };
  const state = (session: string, background: unknown[], historical = false) =>
    tracker.observe(session, { sessionUpdate: "state_update", state: "running", background }, historical);
  for (const session of ["root", "child"]) {
    state(session, [terminal, tool]);
    const start = progress;
    state(session, [tool, { ...terminal, title: "更新标题" }]);
    state(session, [tool, { ...terminal, terminalId: "history" }], true);
    assert.equal(progress, start);
    state(session, [tool, { ...terminal, terminalId: "c" }]);
    state(session, [tool, { ...terminal, terminalId: "c" }]);
    assert.equal(progress, start + 1);
  }
  assert.deepEqual(counts, [2]);
});

test("后台清空后宽限期内开启后续轮时继续等待", async () => {
  const tracker = new Subagents(() => {}, undefined, 200);
  tracker.setRoot("root");
  tracker.parentEnded();
  tracker.observe("root", { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background: [{ type: "terminal", terminalId: "t" }] });
  let done = false;
  const waiting = tracker.wait().then(() => { done = true; });
  tracker.observe("root", { sessionUpdate: "state_update", state: "idle", background: [] });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(done, false);
  tracker.observe("root", { sessionUpdate: "state_update", state: "running" });
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(done, false, "后续轮运行时仍在等待");
  tracker.observe("root", { sessionUpdate: "agent_message_chunk", messageId: "f", content: { type: "text", text: "FINISHED" } });
  tracker.observe("root", { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background: [] });
  const started = performance.now();
  await waiting;
  assert.ok(performance.now() - started >= 150, "后续轮结束后仍要经过宽限期");
  assert.equal(tracker.snapshot().at(-1)?.text, "FINISHED");
});

// Leaves one background terminal after the turn. "finish" ends it and starts an autonomous follow-up turn.
const backgroundScript = String.raw`
import { createInterface } from "node:readline";
const mode = process.argv[1];
const send = msg => console.log(JSON.stringify({jsonrpc:"2.0", ...msg}));
const update = update => send({method:"session/update",params:{sessionId:"parent",update}});
const state = (state,stopReason,background) => update({sessionUpdate:"state_update",state,stopReason,background});
const chunk = (messageId,text) => update({sessionUpdate:"agent_message_chunk",messageId,content:{type:"text",text}});
const later = ms => new Promise(resolve => setTimeout(resolve, ms));
for await(const line of createInterface({input:process.stdin})) {
 const {id,method} = JSON.parse(line);
 if(method==="initialize") send({id,result:{protocolVersion:2,info:{name:"fake",version:"1"},capabilities:{session:{}}}});
 else if(method==="session/new") {state("idle"); send({id,result:{sessionId:"parent"}});}
 else if(method==="session/prompt") {
  if(mode!=="clear-before-response") send({id,result:{messageId:"u"}});
  state("running");update({sessionUpdate:"user_message_chunk",messageId:"u",content:{type:"text",text:"q"}});
  chunk("answer","parent reply");
  update({sessionUpdate:"token_usage",usage:{totalTokens:10,inputTokens:8,outputTokens:2}});
  state("idle","end_turn",mode==="none" ? [] : [{type:"terminal",terminalId:"t1"}]);
  if(mode!=="finish" && mode!=="clear-before-response") continue;
  if(mode==="finish") await later(300);
  state("idle",undefined,[]);
  if(mode==="clear-before-response") {
    await later(15);
    send({id,result:{messageId:"u"}});
  }
  await later(100);
  state("running");
  chunk("followup","FINISHED");
  update({sessionUpdate:"token_usage",usage:{totalTokens:500,inputTokens:400,outputTokens:100}});
  state("idle","end_turn",[]);
 }
}`;
test("ACP v2 交付后保留后台终端，结束后收取后续轮再收尾", async () => {
  let snapshots: import("./adapter.ts").SubagentSnapshot[] = [];
  const counts: number[] = [];
  let delivered = false;
  let parentTelemetry: import("./telemetry.ts").ToolTelemetry | undefined;
  let telemetry: import("./telemetry.ts").ToolTelemetry | undefined;
  const result = await runTool({acpVersion:2,command:process.execPath,args:["--input-type=module","-e",backgroundScript,"finish"]},{
    cwd: tmpdir(), workspace: standaloneWorkspace(tmpdir()),  timeoutMs:3000, prompt:"q", unlimitedExecution:true, backgroundGraceMs:250, signal:AbortSignal.timeout(4000),
    onSubagents: value => { snapshots = value; },
    onBackgroundWork: count => counts.push(count),
    onParentDelivered(value, sample) { delivered = true; parentTelemetry = sample; assert.equal(value.text, "parent reply"); },
    onTelemetry: sample => { telemetry = sample; },
  });
  assert.equal(delivered, true);
  assert.equal(result.text, "parent reply");
  assert.deepEqual(counts, [1, 0]);
  // Turn tokens cover the foreground turn only; a background follow-up turn's token_usage is not added.
  assert.deepEqual(parentTelemetry?.tokens, { inputTokens: 8, outputTokens: 2, totalTokens: 10 });
  assert.deepEqual(telemetry?.tokens, { inputTokens: 8, outputTokens: 2, totalTokens: 10 });
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].title, "父会话后续工作");
  assert.equal(snapshots[0].text, "FINISHED");
  assert.equal(snapshots[0].state, "idle");
});

for (const mode of ["clear-before-response", "none"]) {
  test(`ACP v2 ${mode === "none" ? "无后台活动时直接交付" : "后台在插入响应前清空仍收取后续报告"}`, async () => {
    const counts: number[] = [];
    let snapshots: import("./adapter.ts").SubagentSnapshot[] = [];
    let earlyDelivery = false;
    const result = await runTool({
      acpVersion: 2, command: process.execPath, args: ["--input-type=module", "-e", backgroundScript, mode],
    }, {
      cwd: tmpdir(), workspace: standaloneWorkspace(tmpdir()), timeoutMs: 3000,
      prompt: "q", unlimitedExecution: true, backgroundGraceMs: 350,
      onSubagents: value => { snapshots = value; },
      onBackgroundWork: count => counts.push(count),
      onParentDelivered(value) { earlyDelivery = true; assert.equal(value.text, "parent reply"); },
    });
    assert.equal(result.text, "parent reply");
    if (mode === "none") {
      assert.deepEqual(counts, []);
      assert.equal(earlyDelivery, false);
    } else {
      assert.deepEqual(counts, [1, 0]);
      assert.equal(earlyDelivery, true);
      assert.equal(snapshots.find(item => item.sessionId === "parent")?.text, "FINISHED");
    }
  });
}

test("ACP v2 后台等待中收到停止信号立即收尾", async () => {
  const stop = new AbortController();
  const started = performance.now();
  await assert.rejects(runTool({acpVersion:2,command:process.execPath,args:["--input-type=module","-e",backgroundScript,"hang"]},{
    cwd: tmpdir(), workspace: standaloneWorkspace(tmpdir()),  timeoutMs:3000, prompt:"q", unlimitedExecution:true, backgroundGraceMs:50, signal:stop.signal,
    onSubagents: () => {},
    onParentDelivered() { setTimeout(() => stop.abort(), 200); },
  }), /工具执行已中止/);
  assert.ok(performance.now() - started < 2500);
});

test("子会话活动支持标题更新、null 清空且总标题预算 64KB", () => {
  let progress = 0;
  const tracker = new Subagents(() => {}, undefined, undefined, () => progress++);
  tracker.setRoot("root");
  tracker.observe("root", { sessionUpdate: "subagent_update", sessionId: "child" });
  tracker.observe("child", { sessionUpdate: "tool_call_update", toolCallId: "t1", kind: "execute", status: "in_progress", title: "git\nstatus" });
  assert.equal(tracker.snapshot()[0].activities?.[0].title, "git status");
  assert.equal(progress, 1);

  // Title-only update changes title without triggering execution progress.
  tracker.observe("child", { sessionUpdate: "tool_call_update", toolCallId: "t1", title: "git status -sb" });
  assert.equal(tracker.snapshot()[0].activities?.[0].title, "git status -sb");
  assert.equal(progress, 1);

  // Null clears title.
  tracker.observe("child", { sessionUpdate: "tool_call_update", toolCallId: "t1", title: null });
  assert.equal(tracker.snapshot()[0].activities?.[0].title, undefined);
  assert.equal(progress, 1);

  // Total activity title budget across subagent snapshots is capped at 64KB.
  const budget = new Subagents(() => {});
  budget.setRoot("root");
  const longTitle = "命".repeat(200); // 600 UTF-8 bytes each; 109 * 600 = 65400 > 65536
  for (let c = 0; c < 2; c++) {
    const sid = "child-" + c;
    budget.observe("root", { sessionUpdate: "subagent_update", sessionId: sid });
    for (let i = 0; i < 80; i++) {
      budget.observe(sid, { sessionUpdate: "tool_call", toolCallId: `${c}-${i}`, kind: "execute", status: "completed", title: longTitle });
    }
  }
  const snap = budget.snapshot();
  const allActivities = snap.flatMap(child => child.activities ?? []);
  assert.equal(allActivities.length, 160);
  const titled = allActivities.filter(item => item.title !== undefined);
  const untitled = allActivities.filter(item => item.title === undefined);
  assert.ok(titled.length > 0 && untitled.length > 0);
  const totalTitleBytes = titled.reduce((sum, item) => sum + Buffer.byteLength(item.title!), 0);
  assert.ok(totalTitleBytes <= 64 * 1024);
});

test("ACP v2 只经 token_usage 报告用量时按本轮模型调用累加，子会话用量不计入父轮", async () => {
  // Codex 2.18 on v2: no usage on the prompt result or idle state, one token_usage per model call.
  const script = String.raw`
import { createInterface } from "node:readline";
const send = msg => console.log(JSON.stringify({jsonrpc:"2.0", ...msg}));
const update = (sessionId,update) => send({method:"session/update",params:{sessionId,update}});
for await(const line of createInterface({input:process.stdin})) {
 const {id,method} = JSON.parse(line);
 if(method==="initialize") send({id,result:{protocolVersion:2,info:{name:"@agentclientprotocol/codex-acp",version:"2.18.0"},capabilities:{session:{}}}});
 else if(method==="session/new") {update("root",{sessionUpdate:"state_update",state:"idle"}); send({id,result:{sessionId:"root"}});}
 else if(method==="session/prompt") {
  send({id,result:{messageId:"u"}});
  update("root",{sessionUpdate:"state_update",state:"running"});
  update("root",{sessionUpdate:"user_message_chunk",messageId:"u",content:{type:"text",text:"q"}});
  update("root",{sessionUpdate:"token_usage",usage:{totalTokens:120,inputTokens:100,outputTokens:20,cachedReadTokens:80,thoughtTokens:5}});
  update("child",{sessionUpdate:"token_usage",usage:{totalTokens:1000,inputTokens:900,outputTokens:100}});
  update("root",{sessionUpdate:"agent_message_chunk",messageId:"a",content:{type:"text",text:"done"}});
  update("root",{sessionUpdate:"token_usage",usage:{totalTokens:60,inputTokens:50,outputTokens:10,cachedReadTokens:40}});
  update("root",{sessionUpdate:"state_update",state:"idle",stopReason:"end_turn"});
 } else send({id,result:{}});
}`;
  let telemetry: import("./telemetry.ts").ToolTelemetry | undefined;
  const result = await runTool({ acpVersion: 2, command: process.execPath, args: ["--input-type=module", "-e", script] }, {
    cwd: tmpdir(), workspace: standaloneWorkspace(tmpdir()), timeoutMs: 3000, prompt: "q",
    onTelemetry: sample => { telemetry = sample; },
  });
  assert.equal(result.text, "done");
  assert.deepEqual(telemetry?.tokens, { totalTokens: 180, inputTokens: 150, outputTokens: 30, cachedReadTokens: 120, thoughtTokens: 5 });
  assert.equal(telemetry?.tokenScope, "turn");
});

test("后续回复在历史消息、字节和子会话预算饱和后仍可见", () => {
  const tracker = new Subagents(() => {});
  tracker.setRoot("root");
  const message = (sessionId: string, messageId: string, text: string, chunk = false) => tracker.observe(sessionId, {
    sessionUpdate: chunk ? "agent_message_chunk" : "agent_message", messageId,
    content: { type: "text", text },
  });
  for (let index = 0; index < 12; index++) {
    const id = `child${index}`;
    tracker.observe("root", { sessionUpdate: "subagent_update", sessionId: id, state: { state: "idle" } });
    message(id, "text", "子".repeat(9_000));
  }
  tracker.parentEnded();
  for (let index = 0; index < 128; index++) message("root", `old${index}`, "old");
  message("root", "new", "补".repeat(9_000));
  message("root", "old0", "过时的修订");
  message("root", "old127", "过时的分片", true);
  const snapshot = tracker.snapshot();
  const followup = snapshot.at(-1)!;
  assert.equal(followup.text, "补".repeat(8_192));
  assert.equal(followup.truncated, true);
  assert.ok(snapshot.reduce((sum, child) => sum + Buffer.byteLength(child.text), 0) <= 256 * 1024);
});

const appendScript = String.raw`
import { createInterface } from "node:readline";
const mode = process.argv[1];
const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
const update = update => send({ method: "session/update", params: { sessionId: "parent", update } });
const state = (state, stopReason, background) => update({ sessionUpdate: "state_update", state, stopReason, background });
const chunk = (messageId, text) => update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
const echo = messageId => update({ sessionUpdate: "user_message_chunk", messageId, content: { type: "text", text: messageId } });
let main;
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 2,
    info: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" }, capabilities: { session: {} } } });
  else if (method === "session/new") { state("idle"); send({ id, result: { sessionId: "parent" } }); }
  else if (method === "session/prompt" && !main) {
    main = id;
    state("running");
    echo("a");
    send({ id, result: { messageId: "a" } });
  } else if (method === "session/prompt") {
    if (params.idempotencyKey !== "append-key") throw Error("unexpected key");
    chunk("parent", "parent reply");
    state("idle", "end_turn");
    if (mode === "stop") continue;
    await new Promise(resolve => setTimeout(resolve, 60));
    echo("b");
    state("running");
    send({ id, result: { messageId: "b" } });
    chunk("child", "append reply");
    state("idle", "end_turn", [{ type: "tool_call", toolCallId: "delayed" }]);
    await new Promise(resolve => setTimeout(resolve, 60));
    chunk("tail", " after background");
    state("idle", undefined, []);
  } else if (method === "session/cancel") state("idle", "cancelled", []);
}
`;

for (const mode of ["finish", "stop"] as const) {
  test(`ACP v2 附加动作跨独立前台轮及后台收尾 ${mode}`, async () => {
    const stop = new AbortController();
    const ready = Promise.withResolvers<import("./adapter.ts").ActiveTurnHandle>();
    const main = Promise.withResolvers<string>();
    const counts: number[] = [];
    const resolved: boolean[] = [];
    let promptSends = 0;
    let snapshots: import("./adapter.ts").SubagentSnapshot[] = [];
    const settlement = runTool({ acpVersion: 2, command: process.execPath,
      args: ["--input-type=module", "-e", appendScript, mode] }, {
      cwd: tmpdir(), workspace: standaloneWorkspace(tmpdir()), timeoutMs: 3000, prompt: "question",
      unlimitedExecution: true, backgroundGraceMs: 10, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(4000)]),
      onSubagents: value => { snapshots = value; },
      onBackgroundWork: value => counts.push(value),
      onParentDelivered: value => { main.resolve(value.text); },
      onPromptSent: () => { promptSends++; },
      onTurnHandle: handle => { if (handle?.append) ready.resolve(handle); },
      onAppendResolved: (key, attributed) => { assert.equal(key, "append-key"); resolved.push(attributed); },
    });
    const completed = settlement.then(value => value.text, error => error);
    const turn = await ready.promise;
    const append = turn.append!("more", "append-key");
    assert.equal(await main.promise, "parent reply");
    if (mode === "stop") {
      stop.abort();
      assert.equal((await append).outcome, "unknown");
      assert.ok(await completed instanceof Error);
      assert.deepEqual(resolved, [false]);
    } else {
      assert.equal((await append).outcome, "accepted");
      assert.equal(await completed, "parent reply");
      assert.deepEqual(resolved, [true]);
      assert.deepEqual(counts, [1, 0]);
      assert.equal(snapshots.at(-1)?.text, "append reply after background");
    }
    assert.equal(promptSends, 1);
  });
}
