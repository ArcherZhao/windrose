// Usage: node --expose-gc scripts/bench-session-features.ts [source directory]
// Operates only on synthetic transcripts and in-memory SQLite. No user config or model calls.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setImmediate } from "node:timers/promises";

const root = resolve(process.argv[2] ?? ".");
const load = (path: string) => import(pathToFileURL(resolve(root, path)).href);
const { Store } = await load("src/server/store.ts");
const { liveSnapshot } = await load("src/server/dispatch-runtime.ts");
const { standaloneWorkspace } = await load("src/tools/tool-workspace.ts");
const { openSessionReader, runTool } = await load("src/tools/adapter.ts");
const { reconcileDispatchFeedback } = await load("web/src/dispatch-feedback-state.js");
const oldCallbacks = !readFileSync(resolve(root, "src/server/dispatch-runtime.ts"), "utf8").includes("collectForkPoints:");
const round = (n: number) => Math.round(n * 100) / 100;
function measure(fn: () => void) {
  const start = performance.now();
  fn();
  return round(performance.now() - start);
}

const script = String.raw`
import { createInterface } from "node:readline";
import { once } from "node:events";
const version=Number(process.argv[1]), count=Number(process.argv[2]);
const send = async m => {
  if (!process.stdout.write(JSON.stringify({ jsonrpc:"2.0", ...m })+"\n")) await once(process.stdout,"drain");
};
const update = u => send({method:"session/update",params:{sessionId:"bench",update:u}});
let batch=0;
for await (const line of createInterface({input:process.stdin})) {
  const {method,id}=JSON.parse(line);
  const reply = result => send({id,result});
  if(method==="initialize") await reply({protocolVersion:version,_meta:{sessionRead:{supported:true}},
    ...(version===1?{agentCapabilities:{sessionCapabilities:{list:{},resume:{}}}}:
      {info:{name:"bench",version:"1"},capabilities:{session:{}}})});
  else if(method==="session/list") await reply({sessions:[{sessionId:"bench",cwd:process.cwd()}]});
  else if(method==="_session/read") {
    ++batch;
    for(let i=0;i<count;i++) await update({sessionUpdate:"tool_call_update",toolCallId:batch+"."+i,
      title:"bench",kind:"other",status:"completed",rawInput:{text:"a".repeat(4000)}});
    await reply({cursorId:String(batch)});
  } else if(method==="session/new") await reply({sessionId:"bench"});
  else if(method==="session/prompt") {
    for(let i=0;i<count;i++){
      const messageId="message-"+i;
      await update({sessionUpdate:"agent_message_chunk",messageId,content:{type:"text",text:"x"}});
      await update({sessionUpdate:"cursor_update",cursorId:"cursor-"+i,capabilities:{fork:{}},
        anchor:{type:"agent_message",messageId,position:"after"}});
    }
    await reply({stopReason:"end_turn"});
  } else if(id!=null) throw new Error("unexpected "+method);
}`;
const tool = (v:number, n:number) => ({acpVersion:v,command:process.execPath,args:["--input-type=module","-e",script,String(v),String(n)]});

async function heap() {
  await setImmediate();
  assert.ok(global.gc,"use node --expose-gc");
  global.gc();
  return process.memoryUsage().heapUsed / 1048576;
}
async function memory(v:number) {
  const reader=await openSessionReader(tool(v,1024),{cwd:tmpdir(),workspace:standaloneWorkspace(tmpdir()),sessionId:"bench",timeoutMs:15000});
  let cursor: string | undefined;
  async function batch() {
    const r=await reader.read(cursor);
    assert.equal(r.events.length,1024);
    cursor=r.cursorId;
  }
  try {
    await batch();
    const start=await heap();
    const growth=[];
    for(let i=0;i<5;i++){ await batch(); growth.push(round(await heap()-start)); }
    return growth;
  } finally {await reader.close();}
}

async function cursors(n:number) {
  const start=performance.now();
  const r=await runTool(tool(1,n),{cwd:tmpdir(),workspace:standaloneWorkspace(tmpdir()),prompt:"bench",timeoutMs:30000,
    ...(oldCallbacks?{onCursor:()=>{},onForkPoints:()=>{}}:{collectForkPoints:true})});
  const elapsed=round(performance.now()-start);
  assert.equal(r.forkPoints.length,n);
  assert.equal(r.forkPoints.at(-1).boundary,"after");
  return elapsed;
}

function history() {
  const store=new Store(":memory:");
  try {
    const first=store.createTask("p","codex","first");
    const feedback={parts:[],subagents:[{text:"字".repeat(20000),childKey:"A",state:"idle"}]};
    for(let i=0;i<351;i++){
      const {assignmentId}=i===0?first:store.enqueue(first.taskId,"codex","continue",null,{sessionId:"parent",scope:"scope"});
      store.claim();
      store.succeed(assignmentId,"字".repeat(6000),{id:"parent",scope:"scope"},undefined,undefined,
        [{id:"acp:m"+i,start:0,end:6000}],undefined,undefined,true,undefined,feedback);
    }
    const point={cursorId:"point",position:"after",boundary:"after",canFork:true,anchor:{type:"agent_message",messageId:"m0",position:"after"}};
    const refresh=()=>assert.equal(store.reconcileForkHistory(first.taskId,"codex","parent",{scope:"scope"},[point],false,first.assignmentId).length,1);
    refresh();
    return Array.from({length:7},()=>measure(refresh));
  } finally {store.close();}
}

function feedback() {
  const now=new Date().toISOString();
  const subagents=Array.from({length:12},(_,i)=>({childKey:String(i),parentId:"p",sessionId:"c"+i,
    state:"running",generation:1,text:"中".repeat(20480),cancelSupported:true}));
  const live={taskId:"t",assignmentId:"a",stage:"running",startedAt:now,revision:1,partsRevision:1,
    subagentsRevision:1,parts:[],truncated:false,preview:"",subagents};
  const first=liveSnapshot(live,now,"parts");
  const next=liveSnapshot(live,now,"parts",1,false,1);
  const prior=reconcileDispatchFeedback(null,"t",first);
  function compare(){
    const merged=reconcileDispatchFeedback(prior,"t",next);
    assert.equal(merged.subagents.length,12);
    assert.equal(merged.subagents[11].text.length,20480);
  }
  compare();
  return {firstBytes:Buffer.byteLength(JSON.stringify(first)),repeatBytes:Buffer.byteLength(JSON.stringify(next)),
    compare100Ms:Array.from({length:7},()=>measure(()=>{for(let i=0;i<100;i++)compare();}))};
}

console.log(JSON.stringify({node:process.version,oldCallbacks}));
for(const v of [1,2]) console.log(JSON.stringify({v,heapDeltaMiB:await memory(v)}));
await cursors(80);
for(const n of [1000,2000,4000]){
  const ms=[];
  for(let i=0;i<3;i++) ms.push(await cursors(n));
  console.log(JSON.stringify({n,cursorMs:ms}));
}
console.log(JSON.stringify({historyMs:history(),feedback:feedback()}));
