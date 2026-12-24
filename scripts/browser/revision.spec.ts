import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, type APIRequestContext } from "@playwright/test";
import { failedLongReplyPrompt, test } from "./fixtures.ts";
import { addRound, createDeliveredTask, input, isBoundRequest, openPendingNotice, taskAssignments } from "./helpers.ts";

const reviewTest = test.extend({ workstationMode: "review" });

async function createReviewedTask(origin: string, request: APIRequestContext) {
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 review-revision-source");
  const [original] = await taskAssignments(origin, request, taskId);
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const result = await request.post(`${origin}/api/tasks/${taskId}/assignments/${original.assignmentId}/review`, {
    headers: { "Idempotency-Key": randomUUID(), "x-windrose-expected-workstation": workstationUuid },
    data: { toolId: "alternate" },
  });
  expect(result.status()).toBe(201);
  const { assignmentId: reviewId } = await result.json();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId))[1]?.state).toBe("succeeded");
  return { taskId, original, reviewId, workstationUuid };
}

// Reviews read inside the reviewed session. Another session's tab unmounts them.
async function addOtherSession(origin: string, request: APIRequestContext, taskId: string) {
  await addRound(origin, request, taskId, { toolId: "alternate", instruction: "验证默认续聊 other-session" });
  return (page: import("@playwright/test").Page) => page.getByRole("tablist", { name: "任务会话" })
    .getByRole("tab", { name: /^会话 2 ·/ }).click();
}

reviewTest("取消临时交接后普通续聊不会恢复已失效的修订归因", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, original, reviewId } = await createReviewedTask(origin, request);
  await page.goto(`${origin}/?task=${taskId}#assignment-${reviewId}`);
  const review = page.locator(`#assignment-${reviewId}`);
  await review.getByRole("button", { name: "带意见回原会话修订" }).click();
  const removeRevision = page.getByRole("button", { name: "移除审稿关联" });
  await expect(removeRevision).toBeVisible();
  await review.getByRole("link", { name: /审查 #/ }).click();
  await page.locator(`#assignment-${original.assignmentId}`).getByRole("button", { name: "用此结果交接" }).click();
  await input(page).fill("");
  const instruction = "核对一个无关的新问题";
  await input(page).fill(instruction);
  await page.locator("#dispatch").getByRole("button", { name: "移除", exact: true }).click();
  const submitted = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments`));
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const response = await submitted;
  expect(response.status()).toBe(201);
  const posted = response.request().postDataJSON();
  expect(posted).toMatchObject({ instruction, resumeFromAssignmentId: original.assignmentId });
  expect(posted).not.toHaveProperty("revisionOfReviewId");
  expect(posted).not.toHaveProperty("revisionQuoteRange");
  const { assignmentId } = await response.json();
  using db = new DatabaseSync(workstation.databasePath, { readOnly: true });
  expect(db.prepare("SELECT revision_of_review_id, revision_quote_kind FROM assignments WHERE id = ?").get(assignmentId))
    .toMatchObject({ revision_of_review_id: null, revision_quote_kind: null });
});

reviewTest("切换阅读分支保留裁决理由草稿，且按裁决对象隔离", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, original, reviewId } = await createReviewedTask(origin, request);
  const openOther = await addOtherSession(origin, request, taskId);
  await page.goto(`${origin}/?task=${taskId}#assignment-${reviewId}`);
  const review = page.locator(`#assignment-${reviewId}`);
  const reason = review.getByRole("textbox", { name: "裁决理由（可选）" });
  await review.getByRole("button", { name: "采纳原实现" }).click();
  await reason.fill("原派发未保存的理由");
  await openOther(page);
  await expect(review).toHaveCount(0);
  await page.locator(`#collaboration-node-${reviewId}`).click();
  await expect(reason).toHaveValue("原派发未保存的理由");
  await review.getByRole("button", { name: "驳回审稿意见" }).click();
  await expect(reason).toHaveValue("");
  await reason.fill("审稿未保存的理由");
  await review.getByRole("button", { name: "补充原派发理由" }).click();
  await expect(reason).toHaveValue("原派发未保存的理由");
  const saved = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments/${original.assignmentId}/verdict`));
  await review.getByRole("button", { name: "保存理由" }).click();
  const response = await saved;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toMatchObject({ verdict: "accepted", reasonOnly: true, note: "原派发未保存的理由" });
  await review.getByRole("button", { name: "补充审稿理由" }).click();
  await expect(reason).toHaveValue("审稿未保存的理由");
  const assignments = await taskAssignments(origin, request, taskId);
  expect(assignments[0].verdict.note).toBe("原派发未保存的理由");
  expect(assignments[1].verdict.note).toBeNull();
  await review.getByRole("button", { name: "带意见回原会话修订" }).click();
  await expect(page.getByRole("button", { name: "移除审稿关联" })).toBeVisible();
  await review.getByRole("button", { name: "补充审稿理由" }).click();
  await expect(reason).toHaveValue("审稿未保存的理由");
});

for (const verdict of ["revised", "accepted"]) {
  reviewTest(`拒绝替换派发草稿后保留未保存的 ${verdict} 裁决理由`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const { taskId, original, reviewId } = await createReviewedTask(origin, request);
    await page.goto(`${origin}/?task=${taskId}#assignment-${reviewId}`);
    const review = page.locator(`#assignment-${reviewId}`);
    const revise = review.getByRole("button", { name: "带意见回原会话修订" });
    await review.getByRole("button", { name: verdict === "revised" ? "带意见回原会话修订" : "采纳原实现" }).click();
    await expect(review.getByRole("button", { name: "补充原派发理由" })).toBeEnabled();
    await review.getByRole("button", { name: "补充原派发理由" }).click();
    const reason = review.getByRole("textbox", { name: "裁决理由（可选）" });
    await reason.fill("此理由还没有保存");
    await input(page).fill("独立的派发草稿");
    const refused = page.waitForEvent("dialog").then(dialog => dialog.dismiss());
    const saved = page.waitForResponse(response => response.request().method() === "POST" &&
      isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments/${reviewId}/verdict`));
    await revise.click();
    await refused;
    expect((await saved).status()).toBe(200);
    await expect(input(page)).toHaveText("独立的派发草稿");
    const assignments = await taskAssignments(origin, request, taskId);
    expect(assignments.find(item => item.assignmentId === original.assignmentId).verdict)
      .toMatchObject({ verdict: "revised", note: null });
    if (verdict === "accepted") {
      await expect(reason).toHaveCount(0);
      await review.getByRole("button", { name: "采纳原实现" }).click();
    }
    await expect(reason).toHaveValue("此理由还没有保存");
  });
}

reviewTest("保存裁决理由期间切换阅读分支，成功后只清除已保存的编辑", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, original, reviewId } = await createReviewedTask(origin, request);
  const openOther = await addOtherSession(origin, request, taskId);
  await page.goto(`${origin}/?task=${taskId}#assignment-${reviewId}`);
  const review = page.locator(`#assignment-${reviewId}`);
  const reason = review.getByRole("textbox", { name: "裁决理由（可选）" });
  await review.getByRole("button", { name: "驳回审稿意见" }).click();
  await reason.fill("审稿独立理由草稿");
  await review.getByRole("button", { name: "采纳原实现" }).click();
  await reason.fill("原派发将要保存的理由");
  const responseHeld = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(url => isBoundRequest(url, `/api/tasks/${taskId}/assignments/${original.assignmentId}/verdict`), async route => {
    const response = await route.fetch();
    responseHeld.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  const saved = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments/${original.assignmentId}/verdict`));
  try {
    await review.getByRole("button", { name: "保存理由" }).click();
    await responseHeld.promise;
    await openOther(page);
    await expect(review).toHaveCount(0);
  } finally {
    release.resolve();
  }
  expect((await saved).status()).toBe(200);
  await page.locator(`#collaboration-node-${reviewId}`).click();
  await expect(review.getByText("原派发裁决理由 · 原派发将要保存的理由")).toBeVisible();
  await expect(reason).toHaveCount(0);
  await review.getByRole("button", { name: "补充审稿理由" }).click();
  await expect(reason).toHaveValue("审稿独立理由草稿");
});

reviewTest("详情尚未刷新时重复修订保留刚保存的理由", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, original, reviewId } = await createReviewedTask(origin, request);
  const taskPath = `/api/tasks/${taskId}`;
  let holdDetails = false;
  let oldDetails;
  await page.route(url => url.pathname === taskPath, async route => {
    if (route.request().method() !== "GET" || new URL(route.request().url()).searchParams.get("view") === "bodies") {
      return route.continue();
    }
    if (holdDetails && oldDetails) return route.fulfill({ json: oldDetails });
    const response = await route.fetch();
    oldDetails = await response.json();
    return route.fulfill({ response, json: oldDetails });
  });
  await page.goto(`${origin}/?task=${taskId}#assignment-${reviewId}`);
  const review = page.locator(`#assignment-${reviewId}`);
  const revise = review.getByRole("button", { name: "带意见回原会话修订" });
  await revise.click();
  await review.getByRole("button", { name: "补充原派发理由" }).click();
  const reason = review.getByRole("textbox", { name: "裁决理由（可选）" });
  const note = "保存后的最新修订理由";
  await reason.fill(note);
  await input(page).fill("保留这个派发草稿");
  holdDetails = true;
  await review.getByRole("button", { name: "保存理由" }).click();
  await expect(reason).toHaveCount(0);
  using db = new DatabaseSync(workstation.databasePath, { readOnly: true });
  const verdict = db.prepare("SELECT verdict, note FROM assignment_verdicts WHERE assignment_id = ?");
  expect(verdict.get(original.assignmentId)).toMatchObject({ verdict: "revised", note });
  const repeated = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments/${reviewId}/verdict`));
  const refused = page.waitForEvent("dialog").then(dialog => dialog.dismiss());
  await revise.click();
  await refused;
  const receipt = await repeated;
  expect(receipt.status()).toBe(200);
  const repeatedInput = receipt.request().postDataJSON();
  expect(repeatedInput.verdict).toBe("revised");
  expect(repeatedInput.note ?? "").toBe("");
  expect(await receipt.json()).toMatchObject({ verdict: "revised", note });
  await expect(input(page)).toHaveText("保留这个派发草稿");
  expect(verdict.get(original.assignmentId)).toMatchObject({ verdict: "revised", note });
});

for (const [verdictValue, label] of [["accepted", "采纳原实现"], ["review_dismissed", "驳回审稿意见"]] as const) {
  reviewTest(`详情停在首次裁决前时重复「${label}」保留最新理由`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const { taskId, original, reviewId } = await createReviewedTask(origin, request);
    const taskPath = `/api/tasks/${taskId}`;
    let initialDetail;
    await page.route(url => url.pathname === taskPath && url.searchParams.get("view") !== "bodies", async route => {
      if (initialDetail) return route.fulfill({ json: initialDetail });
      const response = await route.fetch();
      initialDetail = await response.json();
      return route.fulfill({ response, json: initialDetail });
    });
    await page.goto(`${origin}/?task=${taskId}#assignment-${reviewId}`);
    const review = page.locator(`#assignment-${reviewId}`);
    const decide = review.getByRole("button", { name: label });
    const reason = review.getByRole("textbox", { name: "裁决理由（可选）" });
    const assignmentId = verdictValue === "accepted" ? original.assignmentId : reviewId;
    const waitForVerdict = () => page.waitForResponse(response => response.request().method() === "POST" &&
      isBoundRequest(response.url(), `${taskPath}/assignments/${assignmentId}/verdict`));
    const first = waitForVerdict();
    await decide.click();
    expect((await first).status()).toBe(200);
    const note = "保存后的最新裁决理由";
    await reason.fill(note);
    const saved = waitForVerdict();
    await review.getByRole("button", { name: "保存理由" }).click();
    const response = await saved;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toMatchObject({ verdict: verdictValue, reasonOnly: true, note });
    const savedReceipt = await response.json();
    await expect(reason).toHaveCount(0);
    await expect(decide).toHaveAttribute("aria-pressed", "false");
    const repeated = waitForVerdict();
    await decide.click();
    const receipt = await repeated;
    expect(receipt.status()).toBe(200);
    expect(receipt.request().postDataJSON()).toEqual({ verdict: verdictValue, reasonTags: [], note: "" });
    expect(await receipt.json()).toEqual(savedReceipt);
    using db = new DatabaseSync(workstation.databasePath, { readOnly: true });
    expect(db.prepare("SELECT verdict, reason_tags, note, updated_at FROM assignment_verdicts WHERE assignment_id = ?")
      .get(assignmentId)).toEqual({ verdict: verdictValue, reason_tags: "[]", note, updated_at: savedReceipt.updatedAt });
    await expect(reason).toHaveValue(note);
    await reason.fill("对原理由的补充说明");
    const repeatWhileEditing = waitForVerdict();
    await decide.click();
    expect(await (await repeatWhileEditing).json()).toEqual(savedReceipt);
    await expect(reason).toHaveValue("对原理由的补充说明");
    await review.getByRole("button", { name: "保存理由" }).click();
    await expect(reason).toHaveCount(0);
    expect(db.prepare("SELECT note FROM assignment_verdicts WHERE assignment_id = ?")
      .get(assignmentId)).toEqual({ note: "对原理由的补充说明" });
    await page.unrouteAll({ behavior: "wait" });
  });
}

for (const [verdict, name] of [["accepted", "采纳原实现"], ["review_dismissed", "驳回审稿意见"]] as const) {
  reviewTest(`已显示裁决后立即编辑 · ${name}`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const { taskId, original, reviewId, workstationUuid } = await createReviewedTask(origin, request);
    const target = verdict === "accepted" ? original.assignmentId : reviewId;
    const path = `/api/tasks/${taskId}`;
    const endpoint = `${path}/assignments/${target}/verdict`;
    const initial = verdict === "accepted" ? { reasonTags: [], note: "" } : { reasonTags: ["边界测试"], note: "初始审稿理由" };
    const decided = await request.post(origin + endpoint, {
      headers: { "Idempotency-Key": randomUUID(), "X-Windrose-Expected-Workstation": workstationUuid },
      data: { verdict, ...initial },
    });
    expect(decided.status()).toBe(200);
    const snapshot = await (await request.get(origin + path)).json();
    await page.route(url => url.pathname === path && url.searchParams.get("view") !== "bodies",
      route => route.fulfill({ json: snapshot }));
    await page.goto(`${origin}/?task=${taskId}#assignment-${reviewId}`);
    const review = page.locator(`#assignment-${reviewId}`);
    const button = review.getByRole("button", { name });
    const reasonLabel = verdict === "accepted" ? "原派发" : "审稿";
    const reasonEdit = review.getByRole("button", { name: `编辑${reasonLabel}理由` });
    await expect(button).toHaveAttribute("aria-pressed", "true");
    const field = review.getByRole("textbox", { name: "裁决理由（可选）" });
    await button.click();
    await expect(field).toHaveValue(initial.note);
    await field.fill("刚保存的理由");
    const save = async (note: string) => {
      const mutation = page.waitForResponse(response => response.request().method() === "POST" &&
        isBoundRequest(response.url(), endpoint));
      await review.getByRole("button", { name: "保存理由" }).click();
      expect(await (await mutation).json()).toMatchObject({
        verdict, reasonTags: initial.reasonTags, note: note || null,
      });
      await expect(field).toHaveCount(0);
    };
    await save("刚保存的理由");
    await expect(review.getByText(`${reasonLabel}裁决理由 · ${[...initial.reasonTags, "刚保存的理由"].join(" · ")}`)).toBeVisible();
    await button.click();
    await expect(field).toHaveValue("刚保存的理由");
    await field.fill("本地未保存的补充");
    await reasonEdit.click();
    await expect(field).toHaveValue("本地未保存的补充");
    await review.getByRole("button", { name: "关闭" }).click();
    await reasonEdit.click();
    await expect(field).toHaveValue("刚保存的理由");
    await field.fill("");
    await save("");
    await review.getByRole("button", { name: `${initial.reasonTags.length ? "编辑" : "补充"}${reasonLabel}理由` }).click();
    await expect(field).toHaveValue("");
    if (verdict === "accepted") {
      await field.fill("仅属于采纳的草稿");
      const revise = review.getByRole("button", { name: "带意见回原会话修订" });
      await revise.click();
      await expect(revise).toHaveAttribute("aria-pressed", "true");
      await expect(button).toHaveAttribute("aria-pressed", "false");
      await expect(field).toHaveCount(0);
      await review.getByRole("button", { name: "补充原派发理由" }).click();
      await expect(field).toHaveValue("");
      await field.fill("刚保存的修订理由");
      const mutation = page.waitForResponse(response => response.request().method() === "POST" &&
        isBoundRequest(response.url(), endpoint));
      await review.getByRole("button", { name: "保存理由" }).click();
      expect(await (await mutation).json()).toMatchObject({ verdict: "revised", note: "刚保存的修订理由" });
      await expect(field).toHaveCount(0);
      await reasonEdit.click();
      await expect(field).toHaveValue("刚保存的修订理由");
    }
    await page.unrouteAll({ behavior: "wait" });
  });
}

for (const mode of ["自动打开", "手动打开后隐藏"] as const) {
  reviewTest(`同一原派发两份审稿，未输入的理由框应回显新值 · ${mode}`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const { taskId, original, reviewId, workstationUuid } = await createReviewedTask(origin, request);
    const path = `/api/tasks/${taskId}/assignments/${original.assignmentId}`;
    const post = (suffix: string, data: object) => request.post(origin + path + suffix, {
      headers: { "Idempotency-Key": randomUUID(), "X-Windrose-Expected-Workstation": workstationUuid },
      data,
    });
    const secondResponse = await post("/review", { toolId: "alternate" });
    expect(secondResponse.status()).toBe(201);
    const { assignmentId: secondId } = await secondResponse.json();
    await expect.poll(async () => (await taskAssignments(origin, request, taskId))[2]?.state).toBe("succeeded");
    if (mode === "手动打开后隐藏") {
      expect((await post("/verdict", { verdict: "accepted", note: "初始理由" })).status()).toBe(200);
    }
    await page.goto(`${origin}/?task=${taskId}#assignment-${reviewId}`);
    const first = page.locator(`#assignment-${reviewId}`);
    const second = page.locator(`#assignment-${secondId}`);
    const reason = first.getByRole("textbox", { name: "裁决理由（可选）" });
    if (mode === "手动打开后隐藏") {
      await first.getByRole("button", { name: "编辑原派发理由" }).click();
      await expect(reason).toHaveValue("初始理由");
      await first.getByRole("button", { name: "驳回审稿意见" }).click();
      await expect(reason).toHaveValue("");
      await first.getByRole("button", { name: "关闭" }).click();
    } else {
      await first.getByRole("button", { name: "采纳原实现" }).click();
      await expect(reason).toHaveValue("");
    }
    await page.locator(`#collaboration-node-${secondId}`).click();
    await second.getByRole("button", { name: mode === "自动打开" ? "补充原派发理由" : "编辑原派发理由" }).click();
    await second.getByRole("textbox", { name: "裁决理由（可选）" }).fill("第二份审稿保存的新值");
    await second.getByRole("button", { name: "保存理由" }).click();
    await expect(second.getByText("原派发裁决理由 · 第二份审稿保存的新值")).toBeVisible();
    await page.locator(`#collaboration-node-${reviewId}`).click();
    await expect(first.getByText("原派发裁决理由 · 第二份审稿保存的新值")).toBeVisible();
    if (mode === "手动打开后隐藏") await first.getByRole("button", { name: "编辑原派发理由" }).click();
    await expect(reason).toHaveValue("第二份审稿保存的新值");
    const saved = page.waitForResponse(response => response.request().method() === "POST" && isBoundRequest(response.url(), path + "/verdict"));
    await first.getByRole("button", { name: "保存理由" }).click();
    expect((await saved).request().postDataJSON()).toMatchObject({ verdict: "accepted", reasonOnly: true, note: "第二份审稿保存的新值" });
    await expect(reason).toHaveCount(0);
    expect((await taskAssignments(origin, request, taskId))[0].verdict.note).toBe("第二份审稿保存的新值");
  });
}

for (const note of [undefined, "手动输入", "", "初始理由"]) {
  reviewTest(`相同裁决获得新标签后保留真实输入并提交最新标签 · ${note === undefined ? "未输入" : JSON.stringify(note)}`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const { taskId, original, reviewId, workstationUuid } = await createReviewedTask(origin, request);
    const path = `/api/tasks/${taskId}/assignments/${original.assignmentId}/verdict`;
    const peer = async (value: string, reasonTags: string[], reasonOnly: boolean) => {
      const response = await request.post(origin + path, {
        headers: { "Idempotency-Key": randomUUID(), "X-Windrose-Expected-Workstation": workstationUuid },
        data: { verdict: "accepted", note: value, reasonTags, reasonOnly },
      });
      expect(response.status()).toBe(200);
    };
    await peer("初始理由", ["初始标签"], false);
    await page.goto(`${origin}/?task=${taskId}#assignment-${reviewId}`);
    const review = page.locator(`#assignment-${reviewId}`);
    const field = review.getByRole("textbox", { name: "裁决理由（可选）" });
    await review.getByRole("button", { name: "编辑原派发理由" }).click();
    await expect(field).toHaveValue("初始理由");
    if (note !== undefined) {
      await field.fill("尚未保存");
      await field.fill(note);
    }
    await peer("另一客户端保存的理由", ["新标签"], true);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(review.getByText("原派发裁决理由 · 新标签 · 另一客户端保存的理由")).toBeVisible();
    const expectedNote = note ?? "另一客户端保存的理由";
    await expect(field).toHaveValue(expectedNote);
    const saved = page.waitForResponse(response => response.request().method() === "POST" && isBoundRequest(response.url(), path));
    await review.getByRole("button", { name: "保存理由" }).click();
    expect((await saved).request().postDataJSON()).toMatchObject({
      verdict: "accepted", reasonOnly: true, note: expectedNote, reasonTags: ["新标签"],
    });
    await expect(field).toHaveCount(0);
    expect((await taskAssignments(origin, request, taskId))[0].verdict).toMatchObject({
      verdict: "accepted", note: expectedNote || null, reasonTags: ["新标签"],
    });
  });
}

reviewTest("重复采纳使用服务端实际保存的理由和标签继续编辑", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, original, reviewId, workstationUuid } = await createReviewedTask(origin, request);
  const verdictPath = `/api/tasks/${taskId}/assignments/${original.assignmentId}/verdict`;
  await page.goto(`${origin}/?task=${taskId}#assignment-${reviewId}`);
  const review = page.locator(`#assignment-${reviewId}`);
  const decide = review.getByRole("button", { name: "采纳原实现" });
  await expect(decide).toHaveAttribute("aria-pressed", "false");
  const savedElsewhere = { verdict: "accepted", reasonTags: ["边界测试"], note: "另一客户端的最新理由" };
  let first = true;
  await page.route(url => isBoundRequest(url, verdictPath), async route => {
    if (first) {
      first = false;
      const response = await request.post(origin + verdictPath, {
        headers: { "Idempotency-Key": randomUUID(), "X-Windrose-Expected-Workstation": workstationUuid },
        data: savedElsewhere,
      });
      expect(response.status()).toBe(200);
    }
    await route.continue();
  });
  await decide.click();
  const reason = review.getByRole("textbox", { name: "裁决理由（可选）" });
  await expect(reason).toHaveValue(savedElsewhere.note);
  await reason.fill("补充审稿理由");
  const response = page.waitForResponse(response => isBoundRequest(response.url(), verdictPath) &&
    response.request().method() === "POST");
  await review.getByRole("button", { name: "保存理由" }).click();
  expect((await response).request().postDataJSON()).toMatchObject({
    verdict: "accepted", reasonOnly: true, note: "补充审稿理由", reasonTags: savedElsewhere.reasonTags,
  });
  await expect(reason).toHaveCount(0);
  const [delivered] = await taskAssignments(origin, request, taskId);
  expect(delivered.verdict).toMatchObject({ ...savedElsewhere, note: "补充审稿理由" });
});

reviewTest("历史分叉中取回审稿修订时确认切换，保留独立分叉草稿", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, original, reviewId } = await createReviewedTask(origin, request);
  const cursorId = randomUUID();
  const path = `/api/tasks/${taskId}`;
  await page.route(url => url.pathname === path && url.searchParams.get("view") !== "bodies", async route => {
    const response = await route.fetch();
    const data = await response.json();
    if (data.assignments?.length) data.assignments[0].forkPoints = [{ cursorId, boundary: "after", canFork: true }];
    await route.fulfill({ response, json: data });
  });
  await page.setViewportSize({ width: 1440, height: 890 });
  await page.goto(`${origin}/?task=${taskId}#assignment-${original.assignmentId}`);
  await input(page).fill("任务已有草稿");
  const source = page.locator(`#assignment-${original.assignmentId}`);
  await source.getByText("历史分叉", { exact: true }).click();
  await page.getByRole("button", { name: /从此分叉/ }).click();
  await input(page).fill("独立分叉草稿");
  await page.locator(`#collaboration-node-${reviewId}`).click();
  const revise = page.getByRole("button", { name: "带意见回原会话修订" });
  const refuse = page.waitForEvent("dialog").then(dialog => dialog.dismiss());
  await revise.click();
  await refuse;
  await expect(input(page)).toHaveText("独立分叉草稿");
  await expect(page.getByRole("button", { name: "确认分叉并发送" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "移除审稿关联" })).toHaveCount(0);

  const confirm = page.waitForEvent("dialog").then(dialog => dialog.accept());
  await revise.click();
  await confirm;
  await expect(input(page)).toHaveText(/补充边界测试/);
  await expect(page.getByRole("button", { name: "移除审稿关联" })).toBeVisible();
  await expect(page.getByRole("button", { name: "确认分叉并发送" })).toHaveCount(0);
  const review = page.locator(`#assignment-${reviewId}`);
  await review.getByRole("link", { name: /审查 #/ }).click();
  const forkFromHere = page.getByRole("button", { name: /从此分叉/ });
  // The reviewed turn stays mounted beside the inline review, so its fork history may still be open.
  if (!await forkFromHere.isVisible()) await source.getByText("历史分叉", { exact: true }).click();
  await forkFromHere.click();
  await expect(input(page)).toHaveText("独立分叉草稿");
  await expect(page.getByRole("button", { name: "确认分叉并发送" })).toBeEnabled();
  await page.getByRole("button", { name: "返回原草稿" }).click();
  await expect(page.getByRole("button", { name: "移除审稿关联" })).toBeVisible();
  await expect(input(page)).toHaveText(/补充边界测试/);
  await page.unrouteAll({ behavior: "wait" });
  const submitted = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `${path}/assignments`));
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const response = await submitted;
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON()).toMatchObject({ revisionOfReviewId: reviewId, resumeFromAssignmentId: original.assignmentId });
  expect(response.request().postDataJSON()).not.toHaveProperty("forkFromAssignmentId");
  expect(response.request().postDataJSON()).not.toHaveProperty("cursorId");
});

for (const mode of ["auto", "manual", "newer"] as const) {
  reviewTest({
    auto: "保存理由断线后自动查回回执并清除原编辑",
    manual: "保存理由断线后手动查回回执并清除原编辑",
    newer: "核对理由回执时保留后续修改的版本",
  }[mode], async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const { taskId, original, reviewId } = await createReviewedTask(origin, request);
    await page.goto(`${origin}/?task=${taskId}#assignment-${reviewId}`);
    const review = page.locator(`#assignment-${reviewId}`);
    const accept = review.getByRole("button", { name: "采纳原实现" });
    await accept.click();
    await expect(accept).toHaveAttribute("aria-pressed", "true");
    const taskPath = `/api/tasks/${taskId}`;
    const snapshot = await (await request.get(origin + taskPath)).json();
    await page.route(url => url.pathname === taskPath && url.searchParams.get("view") !== "bodies",
      route => route.fulfill({ json: snapshot }));
    const reason = review.getByRole("textbox", { name: "裁决理由（可选）" });
    const note = "已经写入但响应丢失的理由";
    await reason.fill(note);
    let key: string | undefined;
    let posts = 0;
    let checks = 0;
    let allowReceipt = mode === "auto";
    const verdictPath = `/api/tasks/${taskId}/assignments/${original.assignmentId}/verdict`;
    await page.route(url => isBoundRequest(url, verdictPath), async route => {
      posts++;
      key = route.request().headers()["idempotency-key"];
      expect((await route.fetch()).status()).toBe(200);
      await route.abort("connectionreset");
    });
    await page.route(url => Boolean(key && isBoundRequest(url, `/api/commands/${key}`)), route => {
      checks++;
      if (allowReceipt) return route.continue();
      return route.fulfill({ status: 404, json: { error: "找不到原回执", errorCode: "COMMAND_RECEIPT_MISSING" } });
    });
    await review.getByRole("button", { name: "保存理由" }).click();
    if (mode !== "auto") {
      await expect.poll(() => checks).toBe(2);
      const pending = await openPendingNotice(page, "待核对提交");
      await expect(pending).toContainText("暂未找到回执");
      await expect(reason).toHaveValue(note);
      if (mode === "newer") await reason.fill("本地更新的理由");
      allowReceipt = true;
      await pending.getByRole("button", { name: "核对回执" }).click();
    }
    await expect(page.getByRole("region", { name: "待核对提交" })).toHaveCount(0);
    if (mode === "newer") await expect(reason).toHaveValue("本地更新的理由");
    else {
      await expect(reason).toHaveCount(0);
      await review.getByRole("button", { name: "编辑原派发理由" }).click();
      await expect(reason).toHaveValue(note);
    }
    expect(posts).toBe(1);
    expect(checks).toBe(mode === "auto" ? 1 : 3);
    const [delivered] = await taskAssignments(origin, request, taskId);
    expect(delivered.verdict).toMatchObject({ verdict: "accepted", note });
    await page.unrouteAll({ behavior: "wait" });
  });
}

for (const action of ["保存理由", "带意见回原会话修订"]) {
  reviewTest(`另一标签页先查回回执，提交页仍按原版本结算「${action}」`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const { taskId, original, reviewId } = await createReviewedTask(origin, request);
    const url = `${origin}/?task=${taskId}#assignment-${reviewId}`;
    await page.goto(url);
    const review = page.locator(`#assignment-${reviewId}`);
    const accept = review.getByRole("button", { name: "采纳原实现" });
    await accept.click();
    const reason = review.getByRole("textbox", { name: "裁决理由（可选）" });
    const note = "提交页的采纳理由";
    await reason.fill(note);
    const saving = action === "保存理由";
    const path = `/api/tasks/${taskId}/assignments/${saving ? original.assignmentId : reviewId}/verdict`;
    const written = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    await page.route(url => isBoundRequest(url, path), async route => {
      const response = await route.fetch();
      written.resolve(route.request().headers()["idempotency-key"]);
      await release.promise;
      await route.fulfill({ response });
    });
    const peer = await page.context().newPage();
    try {
      await review.getByRole("button", { name: action }).click();
      const key = await written.promise;
      const pending = page.getByRole("region", { name: "待核对提交" });
      await expect(pending).toBeVisible();
      const lookup = peer.waitForResponse(response => isBoundRequest(response.url(), `/api/commands/${key}`));
      await peer.goto(url);
      expect((await lookup).status()).toBe(200);
      await expect(pending).toHaveCount(0);
      await expect(reason).toHaveValue(note);
    } finally {
      release.resolve();
      await peer.close();
    }
    await expect(reason).toHaveCount(0);
    if (saving) {
      await expect(review.getByText(`原派发裁决理由 · ${note}`)).toBeVisible();
    } else {
      await expect(review.getByRole("button", { name: action })).toHaveAttribute("aria-pressed", "true");
      await accept.click();
      await expect(reason).toHaveValue(note);
    }
  });
}

reviewTest("改判回执迟到只收起旧裁决编辑，不替换当前分支的派发草稿", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, original, reviewId } = await createReviewedTask(origin, request);
  const openOther = await addOtherSession(origin, request, taskId);
  await page.goto(`${origin}/?task=${taskId}#assignment-${reviewId}`);
  const review = page.locator(`#assignment-${reviewId}`);
  const reason = review.getByRole("textbox", { name: "裁决理由（可选）" });
  await review.getByRole("button", { name: "采纳原实现" }).click();
  await reason.fill("仅适用于采纳的未保存理由");
  await input(page).fill("要保留的派发草稿");
  const responseHeld = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const path = `/api/tasks/${taskId}/assignments/${reviewId}/verdict`;
  await page.route(url => isBoundRequest(url, path), async route => {
    const response = await route.fetch();
    responseHeld.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  const settled = page.waitForResponse(response => response.request().method() === "POST" && isBoundRequest(response.url(), path));
  const dialogs: string[] = [];
  page.on("dialog", async dialog => {
    dialogs.push(dialog.message());
    await dialog.dismiss();
  });
  try {
    await review.getByRole("button", { name: "带意见回原会话修订" }).click();
    await responseHeld.promise;
    await openOther(page);
    await expect(review).toHaveCount(0);
  } finally {
    release.resolve();
  }
  expect((await settled).status()).toBe(200);
  await expect(page.getByRole("tab", { name: /^会话 2 ·/ })).toHaveAttribute("aria-selected", "true");
  await expect(input(page)).toHaveText("要保留的派发草稿");
  await page.locator(`#collaboration-node-${reviewId}`).click();
  await expect(review.getByRole("button", { name: "带意见回原会话修订" })).toHaveAttribute("aria-pressed", "true");
  await expect(reason).toHaveCount(0);
  await review.getByRole("button", { name: "采纳原实现" }).click();
  await expect(reason).toHaveValue("仅适用于采纳的未保存理由");
  expect(dialogs).toEqual([]);
});

reviewTest("审稿裁决拒绝覆盖原草稿，移除归因、真实修订失败与恢复", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, original, reviewId } = await createReviewedTask(origin, request);
  await page.goto(`${origin}/?task=${taskId}#assignment-${reviewId}`);
  const review = page.locator(`#assignment-${reviewId}`);
  const revise = review.getByRole("button", { name: "带意见回原会话修订" });
  const removeRevision = page.getByRole("button", { name: "移除审稿关联" });
  await expect(revise).toBeEnabled();
  await input(page).fill("原有草稿");
  const refused = page.waitForEvent("dialog").then(dialog => dialog.dismiss());
  await revise.click();
  await refused;
  await expect(input(page)).toHaveText("原有草稿");
  await expect(removeRevision).toHaveCount(0);
  expect((await taskAssignments(origin, request, taskId)).length).toBe(2);

  const confirmed = page.waitForEvent("dialog").then(dialog => dialog.accept());
  await revise.click();
  await confirmed;
  await expect(input(page)).toHaveText(/补充边界测试/);
  await expect(removeRevision).toBeVisible();
  await removeRevision.click();
  await expect(removeRevision).toHaveCount(0);
  await expect(input(page)).toHaveText(/补充边界测试/);

  for (const step of ["清除已有文字后起草", "清除关联文字后再次起草"]) {
    await test.step(step, async () => {
      await input(page).fill("");
      await expect(removeRevision).toHaveCount(0);
      const replaceSource = page.waitForEvent("dialog").then(dialog => dialog.accept());
      await revise.click();
      await replaceSource;
      await expect(removeRevision).toBeVisible();
    });
  }
  // A rewritten instruction is attributed but cannot claim a complete review quote.
  await input(page).fill(failedLongReplyPrompt);
  const submitted = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments`));
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const accepted = await submitted;
  expect(accepted.status()).toBe(201);
  expect(accepted.request().postDataJSON()).toMatchObject({
    revisionOfReviewId: reviewId, resumeFromAssignmentId: original.assignmentId,
    instruction: failedLongReplyPrompt,
  });
  const { assignmentId: failedId } = await accepted.json();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId)).find(item => item.assignmentId === failedId)?.state).toBe("failed");
  const failed = (await taskAssignments(origin, request, taskId)).find(item => item.assignmentId === failedId);
  expect(failed.revisionQuoteKind).toBe("source");
  const failedCard = page.locator(`#assignment-${failedId}`);
  await failedCard.getByRole("button", { name: "取回派发草稿" }).click();
  await expect(removeRevision).toBeVisible();
  await expect(input(page)).toHaveText(failedLongReplyPrompt);
});

reviewTest("保存的审稿归因随派发设置恢复，能力降级后必须明确移除才能发送", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, original, reviewId } = await createReviewedTask(origin, request);
  const bootstrap = await (await request.get(`${origin}/api/bootstrap`)).json();
  await page.goto(`${origin}/?task=${taskId}#assignment-${reviewId}`);
  const options = page.getByRole("button", { name: "派发选项" });
  await options.click();
  await page.getByRole("checkbox", { name: "保留派发设置" }).check();
  await page.keyboard.press("Escape");
  page.on("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "带意见回原会话修订" }).click();
  const removeRevision = page.getByRole("button", { name: "移除审稿关联" });
  await expect(removeRevision).toBeVisible();
  await options.click();
  const saved = page.locator(".pwa-draft-version").filter({ hasText: "请根据以下独立审稿意见" }).filter({ hasText: "含派发设置" });
  await expect(saved).toHaveCount(1);
  await page.reload();
  await options.click();
  await saved.getByRole("button", { name: "恢复", exact: true }).click();
  await expect(removeRevision).toBeVisible();
  await expect(input(page)).toHaveText(/补充边界测试/);

  // The stored provenance must remain visible when the service can no longer persist it.
  await page.route("**/api/bootstrap", route => route.fulfill({
    json: { ...bootstrap, capabilities: { ...bootstrap.capabilities, reviewRevision: false } },
  }));
  await page.reload();
  await options.click();
  await saved.getByRole("button", { name: "恢复", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByText("当前工作机无法记录审稿修订归因。请明确移除关联后发送。")).toBeVisible();
  const sendButton = page.getByRole("button", { name: "发送消息", exact: true });
  await expect(sendButton).toBeDisabled();
  await removeRevision.click();
  await expect(removeRevision).toHaveCount(0);
  await expect(sendButton).toBeEnabled();
  const accepted = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments`));
  await sendButton.click();
  const response = await accepted;
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON()).toMatchObject({ resumeFromAssignmentId: original.assignmentId });
  expect(response.request().postDataJSON()).not.toHaveProperty("revisionOfReviewId");
});

reviewTest("修订发送前降级时直接保留草稿，未投递不产生待核对命令", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, reviewId } = await createReviewedTask(origin, request);
  await page.goto(`${origin}/?task=${taskId}#assignment-${reviewId}`);
  page.on("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "带意见回原会话修订" }).click();
  const remove = page.getByRole("button", { name: "移除审稿关联" });
  await expect(remove).toBeVisible();
  const bootstrap = await (await request.get(`${origin}/api/bootstrap`)).json();
  await page.route("**/api/bootstrap", route => route.fulfill({
    json: { ...bootstrap, capabilities: { ...bootstrap.capabilities, reviewRevision: false } },
  }));
  const send = page.getByRole("button", { name: "发送消息", exact: true });
  await send.click();
  await expect(page.getByText("当前工作机无法记录审稿修订归因。请明确移除关联后发送。")).toBeVisible();
  await expect(input(page)).toHaveText(/补充边界测试/);
  await expect(page.getByRole("region", { name: "待核对提交" })).toHaveCount(0);
  expect(await taskAssignments(origin, request, taskId)).toHaveLength(2);
  await remove.click();
  await expect(send).toBeEnabled();
});

for (const handoff of [false, true]) {
  reviewTest(`降级后取回回执未知的${handoff ? "整段交接" : "续聊"}修订必须先确认`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const { taskId, original, reviewId, workstationUuid } = await createReviewedTask(origin, request);
    const [, review] = await taskAssignments(origin, request, taskId);
    const bootstrap = await (await request.get(`${origin}/api/bootstrap`)).json();
    await page.route("**/api/bootstrap", route => route.fulfill({
      json: { ...bootstrap, capabilities: { ...bootstrap.capabilities, reviewRevision: false } },
    }));
    const path = `/api/tasks/${taskId}/assignments`;
    const key = randomUUID();
    const instruction = "保留未决修订";
    await page.addInitScript(command => localStorage.setItem("windrose.pending." + command.key, JSON.stringify(command)), {
      key, path, workstationUuid, label: "修订", input: { instruction, toolId: original.toolId, revisionOfReviewId: reviewId,
        ...(handoff ? { sourceResultId: review.result.resultId } : { resumeFromAssignmentId: original.assignmentId }) },
    });
    await page.goto(`${origin}/?task=${taskId}`);
    const pending = await openPendingNotice(page, "待核对提交");
    await expect(pending).toContainText("暂未找到回执");
    const restore = pending.getByRole("button", { name: "取回派发草稿" });
    await expect(restore).toBeEnabled();
    const declined = page.waitForEvent("dialog").then(async dialog => {
      const message = dialog.message();
      await dialog.dismiss();
      return message;
    });
    await restore.click();
    expect(await declined).toContain("原派发可能已受理或执行");
    await expect(restore).toBeVisible();
    page.on("dialog", dialog => dialog.accept());
    await restore.click();
    await expect(pending).toHaveCount(0);
    await expect(input(page)).toHaveText(instruction);
    await expect(page.locator("#dispatch .send-button")).toBeDisabled();
    await page.getByRole("button", { name: "移除审稿关联" }).click();
    await expect(page.locator("#dispatch .send-button")).toBeEnabled();
    expect(await taskAssignments(origin, request, taskId)).toHaveLength(2);
  });
}

reviewTest("同一会话内后续修订成功不覆盖前一次失败", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, original, reviewId, workstationUuid } = await createReviewedTask(origin, request);
  for (const [instruction, state] of [[failedLongReplyPrompt, "failed"], ["跟进复查", "succeeded"]]) {
    const post = await request.post(origin + "/api/tasks/" + taskId + "/assignments", {
      headers: { "Idempotency-Key": randomUUID(), "x-windrose-expected-workstation": workstationUuid },
      data: { toolId: original.toolId, instruction, resumeFromAssignmentId: original.assignmentId, revisionOfReviewId: reviewId },
    });
    expect(post.status()).toBe(201);
    await expect.poll(async () => (await taskAssignments(origin, request, taskId)).at(-1).state).toBe(state);
  }
  await page.goto(origin + "/?task=" + taskId + "#assignment-" + reviewId);
  const links = page.locator("#assignment-" + reviewId + " .collaboration-branch");
  await expect(links).toHaveCount(2);
  await expect(links.first()).toHaveAttribute("data-state", "error");
  await expect(links.first()).toContainText("执行失败");
  await expect(links.first()).not.toContainText("已交付");
  await expect(links.last()).toHaveAttribute("data-state", "done");
  await expect(links.last()).toContainText("已交付");
});
