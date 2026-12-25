// Opt-in comparison: node scripts/browser/benchmark-collaboration.ts <baseline dist> [candidate dist]
// Default legacy mode repeats the original five jumps. WINDROSE_BENCH_MODE=switch
// measures actual node clicks with independent cold/warm samples (50 each by default).
// WINDROSE_BENCH_SCENARIO=100|500|1000|long|concurrent|main filters fixtures.
// WINDROSE_BENCH_SAMPLES=4 provides a quick smoke run; WINDROSE_BENCH_DELAY=50 adds
// simulated API latency. WINDROSE_BENCH_FIRST_JUMP=plain|stable|idle (default idle)
// selects startup conditions (stable withholds optional idle callbacks until
// the first activation). WINDROSE_BENCH_MARKDOWN=paragraph|heading|list|code
// varies the first result block while leaving the default fixture unchanged.
// WINDROSE_BENCH_ORDER=revisit rotates the four-session fixture to include
// an uncached round in a previously visited session. WINDROSE_BENCH_GAP
// controls the post-measurement pause in ms (default 90).
// WINDROSE_BENCH_INPUT=sequence (default)|direct|move|title|keyboard|touch
// uses the original sequence or an independent page per first-jump sample,
// with a fixed target and matched pre-activation wait (WINDROSE_BENCH_PRELUDE_MS).
// WINDROSE_BENCH_SCALE=balanced|split uses fixed target neighborhoods in the
// 1000-row fixture. WINDROSE_BENCH_GRAPH_EXTRA adds rows outside both measured
// reading sessions (requires a scale fixture). Default fixtures are unchanged.
// Output is newline-delimited JSON (per wave and per-build summary).
import { chromium } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createApp } from "../../src/server/main.ts";
import { installCollaborationProbe, type FirstJump } from "./collaboration-benchmark-probe.ts";
import { mockTaskEvents, readTaskSnapshot } from "./helpers.ts";

const [before, after] = process.argv.slice(2).map(path => resolve(path));
if (!before) throw new Error("Pass one or two production build directories.");
const mode = process.env.WINDROSE_BENCH_MODE ?? "legacy";
const scenario = process.env.WINDROSE_BENCH_SCENARIO;
const requestedSamples = Number(process.env.WINDROSE_BENCH_SAMPLES ?? 50);
const networkDelay = Number(process.env.WINDROSE_BENCH_DELAY ?? 0);
const gap = Number(process.env.WINDROSE_BENCH_GAP ?? 90);
const order = process.env.WINDROSE_BENCH_ORDER ?? "standard";
const firstJump = (process.env.WINDROSE_BENCH_FIRST_JUMP ?? "idle") as FirstJump;
const markdownKind = process.env.WINDROSE_BENCH_MARKDOWN ?? "paragraph";
const inputGroup = process.env.WINDROSE_BENCH_INPUT ?? "sequence";
const preludeMs = Number(process.env.WINDROSE_BENCH_PRELUDE_MS ?? 200);
const scale = process.env.WINDROSE_BENCH_SCALE;
const graphExtra = Number(process.env.WINDROSE_BENCH_GRAPH_EXTRA ?? 0);
function markdownLead(marker: string) {
  if (markdownKind === "heading") return "# " + marker;
  if (markdownKind === "list") return "- " + marker;
  if (markdownKind === "code") return "```text\n" + marker + "\n```";
  return marker;
}
if (!["legacy", "switch"].includes(mode) || !Number.isSafeInteger(requestedSamples) || requestedSamples < 1 ||
    !Number.isFinite(gap) || gap < 0 || !["standard","revisit"].includes(order) ||
    !Number.isFinite(networkDelay) || networkDelay < 0 || !["plain","stable","idle"].includes(firstJump) ||
    !["paragraph","heading","list","code"].includes(markdownKind) ||
    !["sequence","direct","move","title","keyboard","touch"].includes(inputGroup) ||
    !Number.isFinite(preludeMs) || preludeMs < 0 ||
    scale !== undefined && !["balanced","split"].includes(scale) ||
    !Number.isSafeInteger(graphExtra) || graphExtra < 0 ||
    graphExtra > 0 && !scale ||
    scale !== undefined && (scenario !== "1000" || order !== "standard" || inputGroup !== "sequence") ||
    mode !== "switch" && (inputGroup !== "sequence" || scale !== undefined)) throw new Error("Invalid benchmark options.");
const builds = after ? [["before", before], ["after", after]] : [["before", before]];
const dir = await mkdtemp(join(tmpdir(),"windrose-benchmark-"));
const app = createApp({
  port: 0, databasePath: join(dir,"benchmark.sqlite"), timeoutMs: 5000,
  projects: [{id:"bench", name:"Benchmark",cwd:dir}],
  tools: ["codex","hermes","claude","fixture"].map(id=>({id,name:id,command:process.execPath,args:[]})),
  webRoot: before, pushNotifications:false, memory:{enabled:false,root:join(dir,"memory")},
}, {assistantCwd:false,execute:async()=>({text:"seed", sessionId:"seed-session"})});
const browser = await chromium.launch();
const origin = await app.listen({host:"127.0.0.1",port:0});
const uuid = (index:number, result=false) => `${result?"22222222":"11111111"}-1111-4111-8111-${String(index+1).padStart(12,"0")}`;

try {
  const created = await fetch(origin+"/api/tasks",{method:"POST",headers:{"Content-Type":"application/json","Idempotency-Key":"bench-seed"},
    body: JSON.stringify({projectId:"bench",toolId:"codex",instruction:"固定性能测试"})});
  if(!created.ok) throw new Error(await created.text());
  const {taskId} = await created.json();
  let base:any;
  for(let attempt=0;attempt<100;attempt++){
    base=await (await fetch(`${origin}/api/tasks/${taskId}`)).json();
    if(base.assignments?.[0]?.state==="succeeded") break;
    await delay(50);
  }
  if(base.assignments?.[0]?.state!=="succeeded") throw new Error("Seed task failed");
  const baseSnapshot=await readTaskSnapshot(origin, taskId);
  function fixture(n:number, long:boolean, concurrent:boolean, main:boolean){
    const date=(second:number)=>new Date(Date.UTC(2026,0,1)+second*1000).toISOString();
    return Array.from({length:n},(_,index)=>{
      const toolId=main ? (index%10===1?"hermes":"codex") : ["codex","hermes","claude","fixture"][index%4];
      const sessionId="bench-"+toolId;
      const running=concurrent && index>=n-4;
      const text = markdownLead(`基准答复 ${index+1}。`) + "\n\n检查状态与测试报告。\n\n- 条目一\n- 条目二\n" +
        (long && index%9===0 ? "\n\n```js\n"+Array.from({length:240},(_,line)=>`const result${line} = "${"x".repeat(40)}";`).join("\n")+"\n```" : "");
      const previous = main ? (index%10===1 ? index-10 : index%10===2 ? index-2 : index-1) : index-4;
      return {...base.assignments[0],assignmentId:uuid(index),turn:index+1,toolId, sessionId,
        conversationKey:JSON.stringify([toolId,sessionId]), state:running?"running":"succeeded",
        instruction:`基准指令 ${index+1}`, result:running?null:{resultId:uuid(index,true),text},
        sourceResultId:index===1||(!main&&index===2)?uuid(0,true):null,
        resumed:previous>=0,resumeFromAssignmentId:previous>=0?uuid(previous):null,
        startedAt:date(Math.floor(index/4)*10),finishedAt:running?null:date(Math.floor(index/4)*10+8),
        canResume:true, canCursorFork:false, forkPoints:[], error:null};
    });
  }
  function scaleFixture(records: any[]) {
    // Keep the first/last 100 rows in their original sessions. The selected
    // row and the four measured targets retain their neighbors, IDs and text.
    const moved = records.map((record, index) => {
      if (scale !== "split" || index < 100 || index >= 900 || record.toolId !== "codex") return record;
      return { ...record, toolId: "hermes", sessionId: "bench-hermes", conversationKey: JSON.stringify(["hermes","bench-hermes"]) };
    });
    const extra = (graphExtra ? fixture(records.length + graphExtra, false, false, false).slice(records.length) : []).map((record, index) => {
      const toolId = index % 2 === 0 ? "hermes" : "claude";
      return { ...record, toolId, sessionId: "bench-"+toolId,
        conversationKey: JSON.stringify([toolId,"bench-"+toolId]), sourceResultId: null,
        startedAt:records[899].startedAt, finishedAt:records[899].finishedAt };
    });
    // Insert graph-only rows before the initial neighborhood, so recent-body
    // loading and every measured row's identity/text remain unchanged.
    const ordered = [...moved.slice(0, 900), ...extra, ...moved.slice(900)];
    const previous = new Map<string,string>();
    return ordered.map((record, index) => {
      const prior = previous.get(record.conversationKey);
      previous.set(record.conversationKey, record.assignmentId);
      return { ...record, turn: index+1, resumed: Boolean(prior), resumeFromAssignmentId: prior ?? null };
    });
  }
  const markerFor = (record: any) => `基准答复 ${Number(record.assignmentId.slice(-12))}。`;
  const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
  function inputTiming(sample: any) {
    const { input, began } = sample;
    const duration = (end: unknown, start: unknown) =>
      finite(end) && finite(start) && end >= start ? end-start : null;
    const timings: Record<string, number|null> = {
      inputWait:duration(input?.startObservedAt,input?.startedAt),
      releaseWait:duration(input?.releaseObservedAt,input?.releasedAt),
      held:duration(input?.releasedAt,input?.startedAt),
      pressToActivation:duration(input?.activatedAt,input?.startedAt),
      releaseToActivation:duration(input?.activatedAt,input?.releasedAt),
    };
    for (const field of ["text","visible","stable","neighbors","formattedNeighbors",
      "textVerified","visibleVerified","stableVerified","neighborsVerified","formattedNeighborsVerified"]) {
      const absolute = finite(began) && finite(sample[field]) ? began+sample[field] : null;
      timings["pressTo"+field[0].toUpperCase()+field.slice(1)] = duration(absolute,input?.startedAt);
      timings["releaseTo"+field[0].toUpperCase()+field.slice(1)] = duration(absolute,input?.releasedAt);
    }
    return timings;
  }
  const round=(number:number)=>Math.round(number*10)/10;
  const quantile=(samples:number[],q:number)=>samples.length?round(samples.toSorted((a,b)=>a-b)[Math.ceil(q*samples.length)-1]):null;
  const scenarios = [
    ["100",100,false,false,false], ["500",500,false,false,false], ["1000",1000,false,false,false],
    ["long",100,true,false,false], ["concurrent",100,false,true,false], ["main",1000,false,false,true],
  ] as const;
  if(scenario && !scenarios.some(row=>row[0]===scenario))throw new Error("Unknown benchmark scenario: "+scenario);
  for(const [name,n,long,concurrent,main] of scenarios){
    if (scenario ? scenario!==name : mode==="legacy" && main) continue;
    const original=fixture(n,long,concurrent,main);
    const records=scale ? scaleFixture(original) : original;
    const sessionRows = new Map<string,any[]>();
    for (const record of records) {
      const members = sessionRows.get(record.conversationKey) ?? [];
      members.push(record);
      sessionRows.set(record.conversationKey, members);
    }
    const byId=new Map(records.map(record=>[record.assignmentId,record]));
    const selected=records.length-(concurrent?5:1);
    const initial=records[selected].assignmentId;
    const probeRows = records.map(record => ({
      id: record.assignmentId, session: record.conversationKey, resultId: record.result?.resultId,
      marker: markerFor(record), instruction: record.instruction,
    }));
    // Short independent waves avoid reporting a prefetched body as a cold miss.
    const waveSize = inputGroup === "sequence" ? 4 : 1;
    const waves = mode === "switch" ? Math.ceil(requestedSamples / waveSize) : 1;
    const measured = new Map<string, any[]>();
    for (let wave = 0; wave < waves; wave++) {
      for (const [build,root] of wave%2 ? [...builds].reverse() : builds) {
      const context=await browser.newContext({viewport:{width:1440,height:900},serviceWorkers:"block", ...(inputGroup === "touch" ? {hasTouch:true} : {})});
      const page=await context.newPage();
      const cdp=await context.newCDPSession(page);
      await cdp.send("Performance.enable");
      const metrics=async()=>Object.fromEntries(
        (await cdp.send("Performance.getMetrics")).metrics
          .filter(metric=>["JSHeapUsedSize","Nodes","LayoutCount","RecalcStyleCount","LayoutDuration","RecalcStyleDuration","ScriptDuration","TaskDuration"].includes(metric.name))
          .map(metric=>[metric.name,metric.value]));
      const errors:string[]=[];
      page.on("pageerror",error=>errors.push(error.message));
      const counts={detail:0,bodies:0,events:0,bytes:0};
      const requests: {phase:string,view:string,ids:string[],returned:string[],bytes:number,failed?:string}[]=[];
      const loaded = new Set<string>();
      const inFlight = new Set<string>();
      let phase="initial";
      const requestLog = new Map<any, typeof requests[number]>();
      page.on("requestfailed", request => {
        const entry = requestLog.get(request);
        if(entry) {
          entry.failed = request.failure()?.errorText || "requestfailed";
          for (const id of entry.ids) inFlight.delete(id);
        }
      });
      page.on("requestfinished", request => {
        const entry = requestLog.get(request);
        if (entry && !entry.failed) {
          for (const id of entry.returned) loaded.add(id);
          for (const id of entry.ids) inFlight.delete(id);
        }
      });
      const bodyFor = (item:any) => ({assignmentId:item.assignmentId,instruction:item.instruction,error:item.error,
        result:item.result,deliveryEvidence:item.deliveryEvidence,processFeedback:item.processFeedback,
        externalHandoff:item.externalHandoff,instructionParts:item.instructionParts,fileReferenceBinding:item.fileReferenceBinding});
      const takeBodies = (ids:string[], explicit:boolean) => {
        const bodies:any[]=[];
        let remaining=256*1024;
        for (const id of ids) {
          const item=byId.get(id);
          if(!item) continue;
          const body=bodyFor(item);
          const size=Buffer.byteLength(JSON.stringify(body))+1;
          if(size>remaining && !(explicit && !bodies.length)) {
            if(explicit) break;
            continue;
          }
          bodies.push(body);
          remaining-=size;
          if(remaining<=0) break;
        }
        return bodies;
      };
      let revision=0;
      const snapshotFrame = () => {
        revision++;
        const liveAssignments = records.filter(record => record.state === "running").map(record => ({
          assignmentId: record.assignmentId, stage: "running", startedAt: record.startedAt, revision,
          serverTime: new Date().toISOString(), truncated: false,
          parts: [{ type: "text", id: "stream", messageId: "stream", text: `并发输出 ${revision} ${"流".repeat(250)}` }], partsRevision: revision,
        }));
        const frame = { ...baseSnapshot, version: base.version, resumeRevision: base.resumeRevision, active: concurrent, liveAssignments };
        const bytes = Buffer.byteLength(`data: ${JSON.stringify({ type: "snapshot", ...frame })}\n\n`);
        counts.events++;
        counts.bytes += bytes;
        requests.push({ phase, view: "events", ids: [], returned: [], bytes });
        return frame;
      };
      const events = await mockTaskEvents(page, taskId, async () => {
        if (networkDelay) await delay(networkDelay);
        return snapshotFrame();
      });
      await page.addInitScript(()=>{
        (window as any).__long=[];
        new PerformanceObserver(list=>(window as any).__long.push(...list.getEntries().map(entry=>entry.duration))).observe({type:"longtask",buffered:true});
      });
      if (mode === "switch") await page.addInitScript(installCollaborationProbe, { rows: probeRows, initial, firstJump });
      await page.route(origin+"/**",async route=>{
        const url=new URL(route.request().url());
        const path=url.pathname;
        if(path===`/api/tasks/${taskId}`){
          const view=url.searchParams.get("view");
          let data:any;
          if(view==="bodies"){
            counts.bodies++;
            const ids=[...new Set(url.searchParams.get("ids")?.split(",")??[])].slice(0,24);
            const bodies=takeBodies(ids,true);
            data={version:base.version,bodies};
            const log={phase,view:"bodies",ids,returned:bodies.map(body=>body.assignmentId),bytes:0};
            requests.push(log); requestLog.set(route.request(),log);
            ids.forEach(id=>inFlight.add(id));
          }else{
            counts.detail++;
            const candidates=records.slice(-24).reverse().map(item=>item.assignmentId);
            const anchor=url.searchParams.get("anchorId");
            const anchorItem=records.find(item=>item.assignmentId===anchor||item.result?.resultId===anchor);
            const ids=anchorItem?[anchorItem.assignmentId,...candidates.filter(id=>id!==anchorItem.assignmentId)].slice(0,24):candidates;
            const included=view==="compact"?takeBodies(ids,false).map(body=>body.assignmentId):records.map(item=>item.assignmentId);
            const includedSet=new Set(included);
            const assignments=records.map(item=>{
              if(includedSet.has(item.assignmentId)) return {...item,bodiesLoaded:true};
              const {instruction,error,result,...summary}=item;
              return {...summary,result:result?{resultId:result.resultId}:null,bodiesLoaded:false};
            });
            const log={phase,view:"detail",ids,returned:included,bytes:0};
            requests.push(log); requestLog.set(route.request(),log);
            data={...base,...(view==="compact"?{view:"compact"}:{}),assignments};
          }
          const body=JSON.stringify(data);counts.bytes+=Buffer.byteLength(body);
          requestLog.get(route.request())!.bytes=Buffer.byteLength(body);
          if(networkDelay) await delay(networkDelay);
          return route.fulfill({status:200,contentType:"application/json",body});
        }
        if(path.startsWith("/api/")) return route.continue();
        const target = join(root,path==="/"?"index.html":path);
        return route.fulfill({path:target});
      });
      const waveSamples:any[]=[];
      try{
        const ready=async(index:number)=>{
          const locator=page.locator(`#assignment-${records[index].assignmentId}`);
          await locator.waitFor({state:"visible",timeout:15000});
          await locator.locator(".assignment-body").waitFor({state:"visible",timeout:15000});
          if(!(await locator.textContent())?.includes(markerFor(records[index]))){
            await locator.getByText(markerFor(records[index]),{exact:true}).waitFor({state:"visible",timeout:10000});
          }
        };
        const start=performance.now();
        await page.goto(`${origin}/?task=${taskId}#assignment-${initial}`,{waitUntil:"domcontentloaded"});
        if(mode==="legacy") await ready(selected);
        if (mode === "switch") await page.waitForFunction(condition => {
          const sample = (window as any).__collaborationProbe.startup;
          return sample[condition] !== null;
        }, firstJump === "plain" ? "text" : firstJump === "stable" ? "stable" : "formatted", { timeout: 10000 });
        // Keep the former process-clock comparison in firstMs. startup uses
        // the browser clock and records text, formatted, neighbors and stable.
        const firstMs=round(performance.now()-start);
        if (mode === "legacy" || firstJump === "idle") await page.waitForTimeout(300);
        const initialMounted=await page.locator("article[data-assignment] .assignment-body").count();
        const initialRequests={...counts};
        if(mode==="switch"){
          const waveCount=Math.min(waveSize,requestedSamples-wave*waveSize);
          const beforeMetrics=await metrics();
          let peakHeap=beforeMetrics.JSHeapUsedSize;
          const targetWave=inputGroup === "sequence" ? wave : 0;
          const indices=scale ? [4,31,64,95] : main ? [4,21,44,61].map(i=>i+(targetWave%8)*100) :
            (order === "revisit" ? [21,4,53,38] : [4,21,38,55]).map(i=>i+Math.floor((n-76)*(targetWave%13)/13/4)*4);
          // Main-line fixture starts in Codex, so select a branch first there.
          if(main) indices.reverse();
          const waveIndices=indices.slice(0,waveCount);
          const visited = new Set([records[selected].conversationKey]);
          const samples=waveSamples;
          let physicalClicks=0;
          const activeSnapshot = () => page.evaluate(() => {
            const selectedNode = document.querySelector('.collaboration-node[aria-current="location"]');
            const viewport = document.querySelector('.workspace-scroll[aria-label="任务内容"]');
            const rail = document.querySelector(".task-graph, .collaboration-rail");
            const focus = document.activeElement;
            return { time:performance.now(), currentId:selectedNode?.id.slice("collaboration-node-".length) ?? null,
              hash:location.hash, focus:focus?.id || focus?.tagName || null,
              scrollTop:viewport?.scrollTop ?? null, railTop:rail?.scrollTop ?? null };
          });
          function sessionSize(record: any) {
            const members = sessionRows.get(record.conversationKey) ?? [];
            const at = members.indexOf(record);
            const neighbors = members.slice(Math.max(0,at-4),at+5);
            return { rows:members.length, loaded:members.filter(item=>loaded.has(item.assignmentId)).length,
              neighbors:neighbors.map(item=>({id:item.assignmentId,loaded:loaded.has(item.assignmentId),
                bytes:Buffer.byteLength(JSON.stringify(bodyFor(item))),active:item.state==="running"})) };
          }
          const collect=async(index:number,cache:string)=>{
            const record=records[index], id=record.assignmentId;
            const first = cache === "cold" && index === waveIndices[0];
            const expectedCache=cache!=="cold";
            const phaseName=cache+":"+index;
            const target=page.locator("#collaboration-node-"+id);
            phase=phaseName;
            let prelude: any;
            let input: string = "pointer";
            let armed=false;
            const metadata = {cache,index,firstJump:first};
            try {
              if (inputGroup !== "sequence" && first) {
                phase="prelude";
                await target.scrollIntoViewIfNeeded();
                const before = await activeSnapshot();
                const beforeReads=requests.length;
                const beforeLoaded = [...loaded].sort(), beforePending=[...inFlight].sort();
                if(inputGroup==="move") await page.mouse.move(20,100);
                if(inputGroup==="title") {
                  await page.locator(".collaboration-rail h2").click();
                  physicalClicks++;
                }
                if(inputGroup==="keyboard") await target.focus();
                const afterAction = await activeSnapshot();
                // A title click may bring the header into view; restore the
                // actual target position before sampling every first group.
                if (inputGroup==="title") await page.evaluate(top=>{
                  const rail=document.querySelector(".task-graph, .collaboration-rail");
                  if(rail && top!==null) rail.scrollTop=top;
                },before.railTop);
                const restored = await activeSnapshot();
                await page.waitForTimeout(Math.max(0,preludeMs-(restored.time-before.time)));
                const after=await activeSnapshot();
                const reads=requests.slice(beforeReads);
                const loadedChanged=JSON.stringify(beforeLoaded)!==JSON.stringify([...loaded].sort());
                const pendingChanged=JSON.stringify(beforePending)!==JSON.stringify([...inFlight].sort());
                const changedNavigation=before.currentId!==after.currentId || before.hash!==after.hash;
                prelude={ group:inputGroup, before, afterAction, after, desiredWaitMs:preludeMs,
                  actionMs:round(afterAction.time-before.time), totalMs:round(after.time-before.time),
                  requests:reads.map(r=>({view:r.view,ids:r.ids,returned:r.returned,failed:r.failed})),
                  loadedChanged,pendingChanged,changedNavigation,focusChanged:before.focus!==after.focus,
                  viewportChanged:before.scrollTop!==after.scrollTop,railChanged:before.railTop!==after.railTop};
                if(changedNavigation || prelude.viewportChanged || prelude.railChanged ||
                  loadedChanged || pendingChanged || reads.some(r=>r.view==="bodies"||r.view==="detail")) {
                  samples.push({...metadata,prelude,invalidPrelude:true,error:"first-jump prelude changed navigation, geometry or body loading"});
                  return;
                }
                phase=phaseName;
              }
              if(inputGroup==="keyboard"){
                input="keyboard";
                if(!first) await target.focus();
              }else if(inputGroup==="touch") input="touch";
              const beforeCache=loaded.has(id), pending=inFlight.has(id);
              if(beforeCache!==expectedCache || pending) {
                samples.push({...metadata,prelude,invalidCache:true,beforeCache,pending});
                return;
              }
              const currentId=await page.evaluate(({id,first}) => {
                const active=document.querySelector('.collaboration-node[aria-current="location"]');
                (window as any).__collaborationProbe.armSwitch(id,first);
                return active?.id.slice("collaboration-node-".length);
              },{id,first});
              armed=true;
              const from=currentId && byId.get(currentId);
              if(!from || (from.conversationKey===record.conversationKey)!==(cache==="same")){
                await page.evaluate(()=>(window as any).__cancelArmedSwitch?.());
                samples.push({...metadata,prelude,error:cache==="same"?"expected a same-session activation":"expected a cross-session activation",currentId});
                return;
              }
              const fromSize=sessionSize(from), targetSize=sessionSize(record);
              if(input==="keyboard") await page.keyboard.press("Enter");
              else if(input==="touch") await target.tap({timeout:5000});
              else await target.click({timeout:5000});
              const result=await page.evaluate(()=>(window as any).__sample);
              const {frames,...sample}=result;
              const selectedAfter=await page.evaluate(()=>document.querySelector('.collaboration-node[aria-current="location"]')?.id??null);
              const session=record.conversationKey;
              const inputExpected=input==="keyboard"?"keyboard":"pointer";
              const invalidInput=sample.outcome==="activated" &&
                (sample.input?.kind!==inputExpected ||
                  input==="touch"&&sample.input?.pointerType!=="touch" ||
                  input==="pointer"&&sample.input?.pointerType!=="mouse");
              const invalidNavigation=sample.outcome==="activated" && selectedAfter!=="collaboration-node-"+id;
              const firstPhysicalClick=sample.outcome==="activated"&&sample.input?.kind==="pointer"&&physicalClicks===0;
              if(sample.outcome==="activated"&&sample.input?.kind==="pointer") physicalClicks++;
              samples.push({...metadata,from:from.turn-1,sessionVisit:visited.has(session)?"return":"new",firstPhysicalClick,
                fromSize,targetSize,beforeCache,pending,prelude,inputGroup,requestedInput:input,
                selectedAfter,invalidInput,invalidNavigation,...sample,inputTiming:inputTiming(sample)});
              if(selectedAfter==="collaboration-node-"+id) visited.add(session);
            } catch(error){
              // A Playwright action can fail before an actual click. Settle
              // the armed browser sample and retain the failure with its cause.
              const partial=armed ? await page.evaluate(async()=>{
                const w=window as any;
                w.__cancelArmedSwitch?.();
                return w.__sample ? await w.__sample : null;
              }).catch(()=>null) : null;
              const {frames,...sample}=partial??{};
              if(sample.outcome==="activated"&&sample.input?.kind==="pointer") physicalClicks++;
              samples.push({...metadata,prelude,inputGroup,requestedInput:input,...sample,firstJump:first,driverAborted:true,error:String(error)});
            }
            // Keep actual startup conditions at physical activation. The
            // target may already be formatted even in the requested plain group.
            if(gap) await page.waitForTimeout(gap);
            const reads=requests.filter(request=>request.phase===phaseName&&
              (request.view==="bodies"&&request.ids.includes(id)||request.view==="detail"&&request.returned.includes(id)));
            const sample=samples.at(-1);
            if(!sample.error && (reads.length>0)===expectedCache) {
              sample.invalidCache=true;
              sample.observedTargetReads=reads.length;
            }
            peakHeap=Math.max(peakHeap,(await metrics()).JSHeapUsedSize);
          };
          for(const index of waveIndices) await collect(index,"cold");
          if(records[waveIndices.at(-1)!].conversationKey===records[waveIndices[0]].conversationKey){
            // The last cold and first warm targets can also share a session
            // in a partial three-sample wave. Reset outside the timed group.
            phase="reset";
            await page.locator("#collaboration-node-"+initial).click({timeout:5000});
            physicalClicks++;
            await ready(selected);
          }
          for(const index of waveIndices) await collect(index,"warm");
          let lastMeasured=waveIndices.at(-1)!;
          if(scale){
            const same=waveIndices.find(index=>index!==lastMeasured&&
              records[index].conversationKey===records[lastMeasured].conversationKey);
            if(same!==undefined){
              await collect(same,"same");
              lastMeasured=same;
            }
          }
          const afterMetrics=await metrics();
          const metricDelta=Object.fromEntries(Object.keys(afterMetrics)
            .filter(key=>key!=="JSHeapUsedSize"&&key!=="Nodes").map(key=>[key,afterMetrics[key]-beforeMetrics[key]]));
          // Separate history/scroll probe: do not include its navigation in cold/warm latency.
          phase="history";
          let drift:number|null=null, scroll:any=null, historyError:string|undefined;
          try {
            const last=lastMeasured;
            const id=records[last].assignmentId;
            const offset=()=>page.evaluate(id=>{
              const value = (window as any).__collaborationProbe.readPosition(id);
              if (value === undefined) throw Error("anchor text not visible");
              return value - document.querySelector(".workspace-scroll[aria-label=任务内容]")!.getBoundingClientRect().top;
            }, id);
            const prior=await offset();
            const away = waveIndices.find(index => records[index].conversationKey !== records[last].conversationKey);
            if(away !== undefined){
              await page.locator("#collaboration-node-"+records[away].assignmentId).click({timeout:5000});
              await ready(away);
              await page.goBack();
              await ready(last);
              await page.waitForTimeout(200);
              drift=round(Math.abs(await offset()-prior));
            }
            phase="scroll";
            await page.locator(".workspace-scroll[aria-label=任务内容]").hover();
            await page.evaluate(id => (window as any).__collaborationProbe.armScroll(id), id);
            await page.mouse.wheel(0,1100);
            scroll=await page.evaluate(()=>(window as any).__scrollSample);
          }catch(error){historyError=String(error);}
          const runs=measured.get(build)??[];
          const longTasks:number[]=await page.evaluate(()=>(window as any).__long);
          const heap=await page.evaluate(()=>(performance as any).memory?.usedJSHeapSize??null);
          const startup = await page.evaluate(() => ({ ...(window as any).__collaborationProbe.startup }));
          runs.push({wave,firstMs,startup,initialMounted,samples,counts,requests,errors,heap,longTasks,drift,scroll,historyError,peakHeap,metricDelta,
            nodes:await page.locator(".collaboration-node").count()});
          measured.set(build,runs);
          console.log(JSON.stringify({mode,scenario:name,build,wave,firstMs,firstJump,markdownKind,inputGroup,scale,graphExtra,preludeMs,
            graphRows:records.length,startup,initialMounted,samples,counts,requests,errors,heap,longTasks,drift,scroll,historyError,peakHeap,metricDelta}));
          continue;
        }
        const samples:number[]=[];
        const indices=[4,9,14,19,selected];
        for(const index of indices){
          phase="switch:"+index;
          const time=performance.now();
          await page.evaluate(id=>{location.hash="assignment-"+id;},records[index].assignmentId);
          await ready(index);
          samples.push(performance.now()-time);
        }
        const anchorOffset=()=>page.locator(`#assignment-${initial}`).evaluate(element=>
          element.getBoundingClientRect().top-(document.querySelector(".workspace-scroll[aria-label=任务内容]")?.getBoundingClientRect().top??0));
        await page.locator(`#assignment-${initial}`).evaluate(element=>element.scrollIntoView({block:"start"}));
        await page.waitForTimeout(300);
        const offset=await anchorOffset();
        // Same in-task history operation on both builds.
        phase="history";
        await page.evaluate(id=>{location.hash="assignment-"+id;},records[5].assignmentId);await ready(5);
        await page.goBack();await ready(selected);await page.waitForTimeout(400);
        const drift=round(Math.abs((await anchorOffset())-offset));
        if(concurrent) {
          await page.getByText(/并发输出 [0-9]+ 流/).first().waitFor({state:"visible",timeout:5000});
          await page.waitForTimeout(1000);
          await events.push(snapshotFrame());
          await page.getByText(/并发输出 [2-9][0-9]* 流/).first().waitFor({state:"visible",timeout:5000});
        }
        const liveMounted=concurrent?await page.getByText(/并发输出 [0-9]+ 流/).count():0;
        const finalMounted=await page.locator("article[data-assignment] .assignment-body").count();
        const longTasks:number[]=await page.evaluate(()=>(window as any).__long);
        console.log(JSON.stringify({mode,scenario:name,build,n,long,concurrent,firstMs,switchP50:quantile(samples,.5),switchP95:quantile(samples,.95),
          initialMounted,finalMounted,liveMounted,initialRequests,requests:counts,longTasks:longTasks.length,longTaskMs:round(longTasks.reduce((a,b)=>a+b,0)),
          drift,requestLog:requests,errors}));
      }catch(error){console.log(JSON.stringify({mode,scenario:name,build,wave,n,long,concurrent,error:String(error),errors,samples:waveSamples,requests:counts,requestLog:requests}));process.exitCode=1;}
      finally{await context.close();}
      }
    }
    if(mode==="switch") for(const [build,runs] of measured){
      const samples=runs.flatMap(run=>run.samples);
      const summary=(cache:string, first?:boolean, condition?:string, subset=samples)=>{
        const group=subset.filter(sample=>sample.cache===cache && (first===undefined || Boolean(sample.firstJump)===first) &&
          (condition===undefined || sample.initialState?.observedFirstJump===condition));
        const successful=group.filter(sample=>!sample.error&&!sample.invalidCache&&!sample.invalidPrelude&&
          !sample.invalidNavigation&&!sample.invalidInput&&!sample.cancelReason&&!sample.timeout&&
          sample.outcome==="activated"&&Number.isFinite(sample.visible));
        const metric=(get:(sample:any)=>unknown)=>{
          const values=successful.map(get).filter(finite);
          return {samples:values.length,p50:quantile(values,.5),p95:values.length>=50?quantile(values,.95):null,max:quantile(values,1)};
        };
        const verificationFields=["text","visible","stable","neighbors","formattedNeighbors"];
        const timingFields=Object.keys(inputTiming({}));
        const median=(field:string)=>quantile(successful.map(sample=>sample[field]).filter(Number.isFinite),.5);
        return {attempts:group.length,valid:successful.length,invalidCache:group.filter(s=>s.invalidCache).length,
          errors:group.filter(s=>s.error).length,timeout:group.filter(s=>s.timeout).length,neighborTimeout:group.filter(s=>s.neighborTimeout).length,
          invalidPrelude:group.filter(s=>s.invalidPrelude).length,invalidNavigation:group.filter(s=>s.invalidNavigation).length,
          invalidInput:group.filter(s=>s.invalidInput).length,notActivated:group.filter(s=>s.outcome==="not-activated").length,
          cancelReasons:group.reduce((sum,s)=>{if(s.cancelReason)sum[s.cancelReason]=(sum[s.cancelReason]??0)+1;return sum;},{}),
          inputKinds:group.reduce((sum,s)=>{const kind=s.input?.kind??"unobserved";sum[kind]=(sum[kind]??0)+1;return sum;},{}),
          verification:Object.fromEntries(verificationFields.map(field=>[field,{
            verified:metric(s=>s[field+"Verified"]),cost:metric(s=>s[field+"VerificationMs"])}])),
          inputTiming:Object.fromEntries(timingFields.map(field=>[field,metric(s=>s.inputTiming?.[field])])),
          requestStartP50:median("requestStart"),responseEndP50:median("responseEnd"),
          jsonStartP50:median("jsonStart"),jsonEndP50:median("jsonEnd"),textP50:median("text"),
          statusOverlap:group.filter(s=>s.statusOverlap>0).length,
          domP50:median("dom"),p50:median("visible"),
          p95:successful.length>=50 ? quantile(successful.map(s=>s.visible),.95) : null,
          max:quantile(successful.map(s=>s.visible),1),
          stableP50:median("stable"),neighborsP50:median("neighbors"),formattedNeighborsP50:median("formattedNeighbors"),blankMsP50:median("blankMs"),
          incompleteFrames:group.reduce((sum,s)=>{for(const [key,value] of Object.entries(s.incompleteFrames??{}))sum[key]=(sum[key]??0)+Number(value);return sum;},{}),
          peakCards:Math.max(0,...successful.map(s=>s.peakCards)),peakBodies:Math.max(0,...successful.map(s=>s.peakBodies))};
      };
      const cold=summary("cold"),warm=summary("warm");
      const scaleSampleGroups = scale ? Object.fromEntries(["short-to-long","long-to-short","equal"].map(direction=>{
        const group=samples.filter(sample=>{
          const diff=(sample.targetSize?.rows??0)-(sample.fromSize?.rows??0);
          return sample.cache!=="same"&&sample.fromSize&&sample.targetSize&&
            (direction==="short-to-long"?diff>0:direction==="long-to-short"?diff<0:diff===0);
        });
        return [direction,{cold:summary("cold",undefined,undefined,group),warm:summary("warm",undefined,undefined,group)}];
      })) : undefined;
      const sameSession=scale?summary("same"):undefined;
      if(cold.valid<requestedSamples||warm.valid<requestedSamples||cold.neighborTimeout||warm.neighborTimeout||
        sameSession&&(sameSession.attempts!==sameSession.valid||sameSession.neighborTimeout)||
        runs.some(run=>run.errors.length||run.historyError||run.drift>2||!run.scroll?.moved||run.scroll.timeout ||
          firstJump === "idle" && (run.startup?.stable === null || run.startup?.formattedNeighbors === null)))process.exitCode=1;
      const firstConditionCounts = Object.fromEntries(["plain","formatted","stable","idle","unavailable"].map(condition =>
        [condition,samples.filter(s=>s.firstJump&&s.initialState?.observedFirstJump===condition).length]));
      const startupSummary = Object.fromEntries(["text","plain","formatted","stable","neighbors","formattedNeighbors"].flatMap(field=>[field,field+"Verified",field+"VerificationMs"]).map(field=>{
        const values=runs.map(run=>run.startup?.[field]).filter(Number.isFinite);
        return [field,{samples:values.length,p50:quantile(values,.5),p95:values.length>=50 ? quantile(values,.95) : null,max:quantile(values,1)}];
      }));
      console.log(JSON.stringify({mode,scenario:name,build,summary:true,cold,warm,firstJump,markdownKind,order,gap,
        inputGroup,preludeMs,scale,graphExtra,graphRows:records.length,scaleSampleGroups,sameSession,
        firstCold:summary("cold",true),laterCold:summary("cold",false),firstConditionCounts,
        firstColdByCondition:Object.fromEntries(Object.keys(firstConditionCounts).map(condition=>[condition,summary("cold",true,condition)])),
        startup:startupSummary,startupSuperseded:runs.filter(run=>run.startup?.superseded).length,
        firstP50:quantile(runs.map(run=>run.firstMs),.5),
        firstP50Endpoint:firstJump === "plain" ? "text" : firstJump === "stable" ? "stable" : "formatted",
        requests:runs.reduce((sum,run)=>Object.fromEntries(Object.entries(run.counts).map(([k,v])=>[k,(sum[k]??0)+v])),{}),
        switchRequests:runs.flatMap(run=>run.requests).filter(r=>/^(cold|warm):/.test(r.phase)&&r.view==="bodies").length,
        failedBodies:runs.flatMap(run=>run.requests).filter(r=>r.view==="bodies"&&r.failed).length,
        history:{driftMax:Math.max(0,...runs.map(run=>run.drift).filter(Number.isFinite)),samples:runs.filter(run=>run.drift!==null).length,
          errors:runs.flatMap(run=>run.historyError?[run.historyError]:[])},
        scroll:{samples:runs.filter(run=>run.scroll?.moved>0).length,
          blankMsP50:quantile(runs.filter(run=>run.scroll?.moved>0).map(run=>run.scroll.blankMs),.5),
          blankFrames:runs.reduce((sum,run)=>sum+(run.scroll?.blankFrames??0),0),
          timeouts:runs.filter(run=>run.scroll?.timeout).length,
          incompleteFrames:runs.reduce((sum,run)=>{for(const [key,value] of Object.entries(run.scroll?.incompleteFrames??{}))sum[key]=(sum[key]??0)+Number(value);return sum;},{})},
        longTasks:runs.flatMap(run=>run.longTasks).length,
        peakSampledHeapBytes:Math.max(0,...runs.map(run=>run.peakHeap)),
        switchMetrics:runs.reduce((sum,run)=>Object.fromEntries(Object.entries(run.metricDelta).map(([k,v])=>[k,(sum[k]??0)+v])),{}),
        errors:runs.flatMap(run=>run.errors)}));
    }
  }
}finally{
  await browser.close();
  app.server.closeAllConnections();
  await app.close();
  await rm(dir,{recursive:true,force:true});
}
