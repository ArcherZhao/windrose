import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test } from "./fixtures.ts";
import { addRound, chooseSessionMode, createDeliveredTask, input, send, sessionSwitch } from "./helpers.ts";

test("七轮交错只挂载所读会话，交接往返保留材料、发送目标、位置与焦点", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 first");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  const base = data.assignments[0];
  const assignments = Array.from({length: 7}, (_, index) => ({
    ...base, assignmentId: randomUUID(), turn: index + 1, instruction: `任务分工第 ${index + 1} 次`,
    conversationKey: index % 2 ? "B" : "A", sessionId: index % 2 ? "B" : "A",
    result: { ...base.result, resultId: randomUUID(), text: "核对边界与状态\n\n" + "段落内容\n\n".repeat(12) },
  }));
  const [a,b] = assignments;
  Object.assign(b, {sourceResultId:a.result.resultId, sourceRange:{start:2,end:4}});
  await page.route(url+"?**", route => route.fulfill({json:{...data,assignments}}));
  await page.setViewportSize({width:1440,height:820});
  await page.goto(`${origin}/?task=${taskId}`);
  const cards = page.locator("article.assignment");
  const node = id => page.locator("#collaboration-node-"+id);
  const ids = () => cards.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-assignment")));
  await expect(cards).toHaveCount(4);
  expect(await ids()).toEqual(assignments.filter((_,i)=>i%2===0).map(x=>x.assignmentId));
  expect(new Set(await cards.evaluateAll(cards => cards.map(node => node.getBoundingClientRect().width))).size).toBe(1);
  await expect(page.locator(".collaboration-branch")).toHaveCount(1);
  await input(page).fill("保持原草稿");
  const target = await sessionSwitch(page).innerText();
  const branch = page.locator(".collaboration-branch");
  await branch.click();
  await expect(cards).toHaveCount(3);
  expect(await ids()).toEqual(assignments.filter((_,i)=>i%2===1).map(x=>x.assignmentId));
  await expect(input(page)).toHaveText("保持原草稿");
  expect(await sessionSwitch(page).innerText()).toBe(target);
  const material = page.locator("#collaboration-material-"+b.assignmentId);
  await material.locator("summary").click();
  await expect(material).toContainText("边界");
  const viewport = page.getByRole("region",{name:"任务内容"});
  await viewport.evaluate(element => element.scrollTop = 175);
  const before = await viewport.evaluate(element => element.scrollTop);
  await node(a.assignmentId).click();
  await expect(cards).toHaveCount(4);
  await page.goBack();
  await expect(material).toHaveJSProperty("open", true);
  await expect(material).toContainText("边界");
  await expect.poll(() => viewport.evaluate(element => element.scrollTop)).toBeCloseTo(before, 0);
  await expect(node(a.assignmentId)).toBeFocused();
  await page.getByRole("button",{name:"返回原位置"}).click();
  await expect(branch).toBeFocused();
  await expect(cards).toHaveCount(4);
  await page.goForward();
  await expect(cards).toHaveCount(3);
  const toggle = page.locator("#task-graph-toggle");
  for (const width of [1280, 1024, 768, 390, 320]) {
    await page.setViewportSize({width,height:820});
    await expect(toggle).toHaveAttribute("aria-expanded", width >= 1280 ? "true" : "false");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
  await page.emulateMedia({colorScheme:"dark"});
  await toggle.click();
  await expect(page.getByRole("dialog",{name:"协作图"})).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(toggle).toBeFocused();
  await toggle.click();
  await node(a.assignmentId).click();
  await expect(cards).toHaveCount(4);
  await page.goBack();
  await expect(toggle).toBeFocused();
  await expect(cards).toHaveCount(3);
});

test("接手和原文均超出 24 轮，旧选段按需读取，未返回时可手动重试", async ({page,request,workstation}) => {
  const {origin} = workstation;
  const taskId = await createDeliveredTask(origin,request,"旧任务");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  const base = data.assignments[0];
  const assignments = Array.from({length:26}, (_,i) => ({
    ...base, assignmentId:randomUUID(), turn:i+1, conversationKey:String(i), bodiesLoaded:i>=2,
    instruction:i>=2 ? base.instruction : undefined,
    result:{resultId:randomUUID(),text:i>=2?"其他会话":undefined},
  }));
  const [source,child] = assignments;
  Object.assign(child,{sourceResultId:source.result.resultId,sourceRange:{start:2,end:4}});
  const reads: string[][] = [];
  await page.route(url+"?**", async route=>{
    const query = new URL(route.request().url()).searchParams;
    if (query.get("view")!=="bodies") return route.fulfill({json:{...data,view:"compact",assignments}});
    const ids = query.get("ids")!.split(",");
    reads.push(ids);
    const entry = assignments.find(x=>x.assignmentId===ids[0]);
    const bodies = entry === source && reads.length < 4 ? [] : [{
      assignmentId:ids[0],instruction:"本轮指令",result:{...entry.result,text:entry===child?"接手内容":"核对边界与状态"},
    }];
    await route.fulfill({json:{version:data.version,bodies}});
  });
  await page.goto(`${origin}/?task=${taskId}#assignment-${child.assignmentId}`);
  await expect(page.locator("article.assignment")).toContainText("接手内容");
  expect(reads).toEqual([[child.assignmentId]]);
  const details = page.locator(".handoff-history");
  await details.locator("summary").click();
  await expect(details).toContainText("工作机未返回匹配");
  expect(reads).toEqual([[child.assignmentId],[source.assignmentId],[source.assignmentId]]);
  await details.getByRole("button",{name:"重试读取来源"}).click();
  await expect(details).toContainText("边界");
  await expect(details).not.toContainText("核对边界与状态");
  expect(reads.length).toBe(4);
});

test("展开第三个分支再返回，恢复入口和焦点", async ({page,request,workstation}) => {
  const {origin} = workstation;
  const taskId = await createDeliveredTask(origin, request, "三处分工");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  const [first] = data.assignments;
  const children = Array.from({length:3},(_,i) => ({...first,assignmentId:randomUUID(),turn:i+2,
    conversationKey:String(i),sourceResultId:first.result.resultId,sourceRange:null,
    instruction:`协作 ${i+1}`,result:{...first.result,resultId:randomUUID()}}));
  await page.route(url+"?**", route=>route.fulfill({json:{...data,assignments:[first,...children]}}));
  await page.goto(`${origin}/?task=${taskId}#assignment-${first.assignmentId}`);
  const branches = page.locator(".collaboration-branch");
  await expect(branches).toHaveCount(2);
  await page.getByRole("button",{name:"另有 1 条协作"}).click();
  await branches.nth(2).click();
  await expect(page.locator("#assignment-"+children[2].assignmentId)).toBeVisible();
  await page.goBack();
  await expect(branches).toHaveCount(3);
  await expect(branches.nth(2)).toBeFocused();
});

test("选段正文仍在途时打开抽屉并定位同会话其他轮，来源保持可读", async ({page,request,workstation}) => {
  const {origin} = workstation;
  const taskId = await createDeliveredTask(origin,request,"原交付");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  const [first] = data.assignments;
  const b = {...first,assignmentId:randomUUID(),turn:2,conversationKey:"B",sourceResultId:first.result.resultId,
    sourceRange:{start:1,end:3},result:{...first.result,resultId:randomUUID()}};
  const c = {...first,assignmentId:randomUUID(),turn:3,conversationKey:"B",result:{...first.result,resultId:randomUUID()}};
  const source = {...first,bodiesLoaded:false,result:{resultId:first.result.resultId}};
  const delayed = Promise.withResolvers<void>();
  let reads = 0;
  await page.route(url+"?**", async route=>{
    const query = new URL(route.request().url()).searchParams;
    if(query.get("view")!=="bodies") return route.fulfill({json:{...data,view:"compact",assignments:[source,b,c]}});
    reads++;
    await delayed.promise;
    await route.fulfill({json:{version:data.version,bodies:[{assignmentId:first.assignmentId,instruction:"首次",result:{...first.result,text:"甲乙丙丁"}}]}});
  });
  await page.setViewportSize({width:390,height:800});
  await page.goto(`${origin}/?task=${taskId}#assignment-${b.assignmentId}`);
  const panel = page.locator("#collaboration-material-"+b.assignmentId);
  await panel.locator("summary").click();
  await expect.poll(()=>reads).toBe(1);
  await page.locator("#task-graph-toggle").click();
  await page.locator("#collaboration-node-"+c.assignmentId).click();
  await expect(page.locator("#assignment-"+c.assignmentId)).toBeFocused();
  delayed.resolve();
  await expect(panel).toContainText("乙丙");
  await expect(panel).not.toContainText("甲乙丙丁");
  await expect(page.locator("#assignment-"+c.assignmentId)).toBeFocused();
});

test("发送后打开同地址的协作图，迟到的回执不关闭抽屉", async ({page,request,workstation}) => {
  const {origin} = workstation;
  const taskId = await createDeliveredTask(origin,request,"甲会话");
  const currentId = await addRound(origin,request,taskId,{instruction:"乙会话"});
  const delayed = Promise.withResolvers<void>();
  const accepted = Promise.withResolvers<string>();
  await page.route(`**/api/tasks/${taskId}/assignments`, async route=>{
    const response = await route.fetch();
    accepted.resolve((await response.json()).assignmentId);
    await delayed.promise;
    await route.fulfill({response});
  });
  await page.setViewportSize({width:390,height:800});
  await page.goto(`${origin}/?task=${taskId}`);
  await chooseSessionMode(page,"new");
  await input(page).fill("丙会话");
  await send(page).click();
  const id = await accepted.promise;
  await page.locator("#task-graph-toggle").click();
  const drawer = page.getByRole("dialog",{name:"协作图"});
  await expect(drawer).toBeVisible();
  delayed.resolve();
  const link = page.locator('a[href$="#assignment-'+id+'"]').filter({hasText:"查看已受理派发"});
  await expect(link).toBeAttached();
  await expect(drawer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#assignment-"+currentId)).toBeVisible();
  await link.click();
  await expect(page.locator("#assignment-"+id)).toBeVisible();
});

test("从图进入执行中的会话，贴底跟随，主动上滚后下一批输出不抢位置", async ({page,request,workstation}) => {
  const {origin} = workstation;
  const taskId = await createDeliveredTask(origin, request, "起始会话");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  const [first] = data.assignments;
  const live = {...first,assignmentId:randomUUID(),turn:2,conversationKey:"B",result:null,state:"running",finishedAt:null};
  let revision = 1;
  await page.route("**/api/bootstrap",async route=>{
    const response=await route.fetch();
    await route.fulfill({json:{...await response.json(),taskEvents:false}});
  });
  await page.route(url+"?**", route=>route.fulfill({json:{...data,assignments:[first,live]}}));
  await page.route(url+"/status**",route=>{
    const text = "内容随轮次增长\n\n".repeat(30*revision)+"状态第"+revision+"段";
    return route.fulfill({json:{version:data.version,resumeRevision:data.resumeRevision,liveAssignments:[{
      assignmentId:live.assignmentId,revision,stage:"running",serverTime:new Date().toISOString(),preview:text,
      partsRevision:revision,parts:[{type:"text",id:"a",messageId:"a",text}],
    }]}});
  });
  await page.goto(`${origin}/?task=${taskId}#assignment-${first.assignmentId}`);
  await page.locator("#collaboration-node-"+live.assignmentId).click();
  const viewport=page.getByRole("region",{name:"任务内容"});
  await expect(viewport).toContainText("状态第1段");
  await viewport.evaluate(el=>el.scrollTop=el.scrollHeight);
  await expect.poll(()=>viewport.evaluate(el=>el.scrollTop)).toBeGreaterThan(100);
  revision++;
  await expect(viewport).toContainText("状态第2段");
  await expect.poll(()=>viewport.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop)).toBeLessThan(9);
  await viewport.evaluate(el=>el.scrollTop=100);
  revision++;
  await expect(viewport).toContainText("状态第3段");
  await expect.poll(()=>viewport.evaluate(el=>el.scrollTop)).toBe(100);
});

test("隐藏接手分支的纠偏结果待核对时自动展示，并能从图定位原轮", async ({page,request,workstation}) => {
  const {origin} = workstation;
  const taskId = await createDeliveredTask(origin, request, "三路验证");
  const url = `${origin}/api/tasks/${taskId}`;
  const detail = await (await request.get(url)).json();
  const [source] = detail.assignments;
  const branches = Array.from({length:3}, (_, index) => ({
    ...source, assignmentId: randomUUID(), turn:index+2, conversationKey:`branch-${index}`,
    sessionId:`branch-${index}`, sourceResultId:source.result.resultId, sourceRange:null,
    instruction:`验证分支 ${index+1}`, result:{...source.result, resultId:randomUUID()},
  }));
  const third = branches[2];
  Object.assign(third,{state:"running",result:null,finishedAt:null});
  let steerPosts=0;
  await page.route("**/api/bootstrap",async route=>{
    const response=await route.fetch();
    await route.fulfill({response,json:{...await response.json(),taskEvents:false}});
  });
  await page.route(url+"?**",route=>route.fulfill({json:{...detail,assignments:[source,...branches]}}));
  await page.route(url+"/status**",route=>route.fulfill({json:{
    version:detail.version,resumeRevision:detail.resumeRevision,liveAssignments:[{
      assignmentId:third.assignmentId,revision:1,stage:"running",startedAt:new Date().toISOString(),
      serverTime:new Date().toISOString(),truncated:false,canSteer:true,parts:[],
    }],
  }}));
  await page.route(`**/api/assignments/${third.assignmentId}/steer`,route=>{
    steerPosts++;
    return route.fulfill({status:503,json:{error:"中途纠偏结果未知",errorCode:"STEER_OUTCOME_UNKNOWN"}});
  });
  await page.setViewportSize({width:1440,height:900});
  await page.goto(`${origin}/?task=${taskId}#assignment-${source.assignmentId}`);
  const cards=page.locator(".collaboration-branch");
  const node=page.locator(`#collaboration-node-${third.assignmentId}`);
  await expect(cards).toHaveCount(2);
  await node.click();
  const card=page.locator(`#assignment-${third.assignmentId}`);
  await card.getByLabel("中途纠偏内容").fill("核对第三分支结果");
  await card.getByRole("button",{name:"发送纠偏"}).click();
  await expect(card).toContainText("纠偏结果未知");
  expect(steerPosts).toBe(1);
  await page.goBack();
  await expect(page.getByLabel("待审批提醒")).toContainText("1 项待核对");
  await expect(cards).toHaveCount(3);
  const branch=page.locator(`#collaboration-branch-${source.assignmentId}-${third.assignmentId}-handoff`);
  await expect(branch).toContainText("1 项待核对");
  await expect(node).toContainText("1 项待核对");
  await branch.click();
  await expect(card).toContainText("纠偏结果未知");
  await expect(card.getByRole("button",{name:"发送纠偏"})).toBeDisabled();
  expect(steerPosts).toBe(1);
});

test("单会话提问变化不关闭或重新打开移动协作图，退出后保留正文编辑焦点", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "移动端单会话待办");
  const url = `${origin}/api/tasks/${taskId}`;
  const detail = await (await request.get(url)).json();
  const assignment = { ...detail.assignments[0], state: "running", result: null, finishedAt: null };
  const { assignmentId } = assignment;
  let revision = 1;
  let question = randomUUID();
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), taskEvents: false } });
  });
  await page.route(url + "?**", route => route.fulfill({ json: { ...detail, assignments: [assignment] } }));
  await page.route(url + "/status**", route => route.fulfill({ json: {
    version: detail.version, resumeRevision: detail.resumeRevision, liveAssignments: [{
      assignmentId, revision, startedAt: assignment.startedAt, serverTime: new Date().toISOString(),
      stage: "running", canSteer: true, parts: [], truncated: false,
      elicitations: question ? [{ requestId: question, expiresAt, message: "请核对", fields: [] }] : [],
    }],
  } }));
  const update = async (id: string) => {
    question = id;
    revision++;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
  };
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/?task=${taskId}`);
  const toggle = page.locator("#task-graph-toggle");
  const dialog = page.getByRole("dialog", { name: "协作图" });
  const card = page.locator("#assignment-" + assignmentId);
  const steer = card.getByLabel("中途纠偏内容");
  await toggle.click();
  await expect(dialog).toContainText("1 项待回答");
  const close = dialog.getByRole("button", { name: "收起协作图" });
  await close.focus();
  await update("");
  await expect(toggle).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toContainText("待回答");
  await expect(close).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(card).toBeFocused();
  await steer.fill("保留输入位置");
  await update(randomUUID());
  await expect(toggle).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(steer).toBeFocused();
  await expect(steer).toHaveValue("保留输入位置");
  await page.goForward();
  await expect(dialog).toContainText("1 项待回答");
  await page.goBack();
  await expect(dialog).toHaveCount(0);
  await expect(toggle).toBeFocused();
});

test("跨层协作图的选中状态、后续折叠和未选中会话反馈独立更新", async ({page,request,workstation}) => {
  const {origin} = workstation;
  const taskId = await createDeliveredTask(origin, request, "跨层协作图");
  const url = `${origin}/api/tasks/${taskId}`;
  const detail = await (await request.get(url)).json();
  const [first] = detail.assignments;
  const branch = (name: string, turn: number, source?: typeof first) => ({
    ...first, assignmentId: randomUUID(), turn, instruction: name, conversationKey: name, sessionId: name,
    sourceResultId: source?.result.resultId ?? null, sourceRange: null,
    result: { ...first.result, resultId: randomUUID() },
  });
  const child = branch("接手一层", 2, first);
  const deeper = branch("接手二层", 3, child);
  const unrelated = { ...branch("独立执行", 4), state: "running", result: null, finishedAt: null };
  const assignments = [first, child, deeper, unrelated];
  const childKey = randomUUID();
  const questionId = randomUUID();
  let revision = 1;
  let waiting = false;
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    await route.fulfill({json: {...await response.json(), taskEvents:false}});
  });
  await page.route(url+"?**", route=>route.fulfill({json:{...detail,assignments}}));
  await page.route(url+"/status**", route=>route.fulfill({json:{
    version:detail.version, resumeRevision:detail.resumeRevision, liveAssignments:[{
      assignmentId:unrelated.assignmentId, revision, stage:"running", startedAt:unrelated.startedAt,
      serverTime:new Date().toISOString(), parts:[], truncated:false,
      subagents:[{childKey,title:"独立核对 Agent",generation:1,state:waiting?"requires_action":"running"}],
      elicitations:waiting?[{requestId:questionId,childKey,expiresAt,message:"核对当前进度",fields:[]}]:[],
    }],
  }}));
  await page.setViewportSize({width:1440,height:900});
  await page.goto(`${origin}/?task=${taskId}#assignment-${first.assignmentId}`);
  const graph=page.getByRole("complementary",{name:"协作图"});
  const current=graph.locator('[aria-current="location"]');
  const node=(assignmentId: string)=>graph.locator("#collaboration-node-"+assignmentId);
  const selected=async (assignmentId: string)=>{
    await expect(current).toHaveCount(1);
    await expect(current).toHaveAttribute("id","collaboration-node-"+assignmentId);
    await expect(current).toContainText("当前");
    await expect(page.locator("#assignment-"+assignmentId)).toBeVisible();
    await expect(graph.locator('[id^="collaboration-node-"]')).toHaveCount(assignments.length);
  };

  await selected(first.assignmentId);
  const further=graph.locator("#collaboration-further-"+child.assignmentId);
  await further.locator("summary").click();
  const next=further.locator("#collaboration-next-"+deeper.assignmentId);
  await expect(next).toBeVisible();

  await node(child.assignmentId).click();
  await selected(child.assignmentId);
  await expect(further).toHaveJSProperty("open",true);
  await next.click();
  await selected(deeper.assignmentId);
  await expect(further).toHaveJSProperty("open",true);

  // Feedback for a scope that the user is not reading updates its graph row,
  // without disturbing current selection or mounted nested relation details.
  const liveNode=node(unrelated.assignmentId);
  const agent=graph.locator(`#collaboration-child-${unrelated.assignmentId}-${childKey}`);
  await expect(agent).toContainText("执行中");
  waiting=true;
  revision++;
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await expect(liveNode).toContainText("1 项待回答");
  await expect(agent).toContainText("等待操作");
  await selected(deeper.assignmentId);
  await expect(further).toHaveJSProperty("open",true);

  await page.goBack();
  await selected(child.assignmentId);
  await expect(next).toBeFocused();
  await expect(further).toHaveJSProperty("open",true);
  await page.goBack();
  await selected(first.assignmentId);
  await expect(node(child.assignmentId)).toBeFocused();
  await expect(liveNode).toContainText("1 项待回答");

  waiting=false;
  revision++;
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await expect(liveNode).not.toContainText("待回答");
  await expect(agent).toContainText("执行中");
  await selected(first.assignmentId);
  await expect(further).toHaveJSProperty("open",true);
});

test("修订来源区分审稿归因、完整引用及确认回流", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 review-source");
  const url = origin + "/api/tasks/" + taskId;
  const detail = await (await request.get(url)).json();
  const [original] = detail.assignments;
  const review = { ...original, assignmentId: randomUUID(), turn: 2, sessionId: "independent-review",
    result: { ...original.result, resultId: randomUUID() },
    review: { sourceAssignmentId: original.assignmentId, sourceResultId: original.result.resultId } };
  const makeRevision = (turn: number, kind: string, confirmed: boolean) => ({
    ...original, assignmentId: randomUUID(), turn, instruction: confirmed ? "完整修订" : "完全改写",
    result: { ...original.result, resultId: randomUUID() },
    revisionOfReviewId: review.assignmentId, revisionQuoteKind: kind, resumeFromAssignmentId: original.assignmentId,
    promptSentAt: "2026-01-01", promptAcceptedAt: confirmed ? "2026-01-01" : null,
    promptSessionId: confirmed ? original.sessionId : null,
  });
  const rewritten = makeRevision(3, "source", false);
  const quoted = makeRevision(4, "full", true);
  const checking = { ...makeRevision(5, "source", false), state: "needs_check", result: null };
  await page.route(url + "?**", route => route.fulfill({ json: { ...detail, assignments: [original, review, rewritten, quoted, checking] } }));
  await page.setViewportSize({ width: 1440, height: 820 });
  await page.goto(origin + "/?task=" + taskId + "#assignment-" + rewritten.assignmentId);
  const sourceRow = (id: string) => page.locator("#assignment-" + id + " .collaboration-source-row")
    .filter({ has: page.locator("#collaboration-incoming-" + id + "-revision") });
  const returnArrow = (id: string) => page.locator("#collaboration-node-" + id).getByLabel("已确认回流");
  await expect(sourceRow(rewritten.assignmentId)).toContainText("审稿来源");
  await expect(sourceRow(rewritten.assignmentId)).toContainText("从该审稿发起");
  await expect(sourceRow(rewritten.assignmentId)).not.toContainText(/引用审稿/);
  await expect(sourceRow(quoted.assignmentId)).toContainText("引用审稿原文");
  await expect(returnArrow(rewritten.assignmentId)).toHaveCount(0);
  await expect(returnArrow(quoted.assignmentId)).toBeVisible();
  await page.locator("#collaboration-node-" + review.assignmentId).click();
  // The review reads inline in the reviewed session; its revisions are listed on its own card.
  const branches = page.locator("#assignment-" + review.assignmentId + " .collaboration-branch");
  await expect(branches).toHaveCount(3);
  await expect(branches.locator(".collaboration-branch-status")).toHaveText(["已交付", "已交付", "1 项待核对"]);
});

test("同会话跳转后退恢复分支展开，允许用户再次收起", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 branch-history");
  const url = origin + "/api/tasks/" + taskId;
  const data = await (await request.get(url)).json();
  const [first] = data.assignments;
  const children = Array.from({ length: 3 }, (_, i) => ({ ...first, assignmentId: randomUUID(),
    conversationKey: String(i), sourceResultId: first.result.resultId, sourceRange: null,
    instruction: "协作 " + (i + 1), result: { ...first.result, resultId: randomUUID() } }));
  const end = { ...first, assignmentId: randomUUID(), result: { ...first.result, resultId: randomUUID() } };
  await page.route(url + "?**", route => route.fulfill({ json: { ...data, assignments: [first, ...children, end] } }));
  await page.setViewportSize({ width: 1440, height: 890 });
  await page.goto(origin + "/?task=" + taskId + "#assignment-" + first.assignmentId);
  const branches = page.locator(".collaboration-branch");
  const collapse = page.getByRole("button", { name: "收起协作", exact: true });
  await page.getByRole("button", { name: "另有 1 条协作" }).click();
  await page.locator("#collaboration-node-" + end.assignmentId).click();
  await collapse.click();
  await expect(branches).toHaveCount(2);
  await page.goBack();
  await expect(page.locator("#collaboration-node-" + first.assignmentId)).toHaveAttribute("aria-current", "location");
  await expect(branches).toHaveCount(3);
  await collapse.click();
  await expect(branches).toHaveCount(2);
});
