import { expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { projectId, test } from "./fixtures.ts";
import { createDeliveredTask } from "./helpers.ts";

test.use({ workstationMode: "memory" });

test("提案状态查询失败时提示重试，成功确认后才显示无提案", async ({ page, workstation }) => {
  let unavailable = true;
  await page.route(url => url.pathname === "/api/memory/inbox" && url.searchParams.has("proposalId"), route =>
    unavailable ? route.fulfill({ status: 503, json: { error: "暂时无法核对提案" } }) : route.continue());
  await page.goto(`${workstation.origin}/?memory&proposal=unavailable`);
  const inbox = page.getByRole("region", { name: "待审收件箱" });
  await expect(inbox.getByRole("alert")).toHaveText("暂时无法核对提案");
  await expect(inbox.getByText("当前工作机无此待审提案。")).toHaveCount(0);
  unavailable = false;
  await inbox.getByRole("button", { name: "重新读取" }).click();
  await expect(inbox.getByText("当前工作机无此待审提案。")).toBeVisible();
});

test("记忆中心可编辑和标记项目意图，保留文件中未登记的同名旧意图", async ({ page, request, workstation }) => {
  const { origin, memoryRoot } = workstation;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const { projectKey } = await (await request.get(`${origin}/api/memory/items?projectId=${projectId}`)).json();
  const project = join(memoryRoot, "projects", projectKey);
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "project.meta.json"), JSON.stringify({ kind: "local", projectId, workstationUuid }));
  const location = join(memoryRoot, "intentions");
  await mkdir(location);
  const file = join(location, "active.yaml");
  const previous = "- id: shared\n  scope: project:git~historical~a1a1a1a1a1a1\n  intent: 保留旧原件 # 旧注释\n  trigger: {type: project_open}\n";
  await writeFile(file, `- id: shared\n  intent: 可编辑意图\n  scope: project:${projectKey}\n  trigger: {type: project_open}\n` + previous);
  await page.goto(`${origin}/?memory`);
  await page.getByRole("combobox", { name: "记忆范围" }).selectOption(projectId);
  await page.getByRole("button", { name: "查看意图：可编辑意图" }).click();
  const editor = page.getByRole("textbox", { name: "意图正文" });
  await expect(editor).toHaveValue(/可编辑意图/u);
  const content = await editor.inputValue();
  expect(content).not.toContain("保留旧原件");
  await editor.fill(content.replace("可编辑意图", "已经编辑"));
  await page.getByRole("button", { name: "保存记忆文件" }).click();
  await expect(page.getByText("已保存记忆文件。")).toBeVisible();
  await page.getByRole("button", { name: "查看意图：已经编辑" }).click();
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "标为过时" }).click();
  await expect(page.getByText("已将意图标为过时。")).toBeVisible();
  const final = await readFile(file, "utf8");
  expect(final).toContain("status: superseded");
  expect(final.endsWith(previous)).toBe(true);
});

test("收件箱只发送证据引用，在点击时才读取来源正文", async ({ page, request, workstation }) => {
  const { origin, memoryRoot } = workstation;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const { projectKey } = await (await request.get(`${origin}/api/memory/items?projectId=${projectId}`)).json();
  const taskId = await createDeliveredTask(origin, request, "用于审批的证据");
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const { resultId, text } = detail.assignments[0].result;
  const ref = `wr://${workstationUuid}/result/${resultId}#chars=0-${text.length}`;
  const proposalId = "browser-evidence";
  const createdAt = "2026-11-28T10:30:00.000Z";
  const path = `projects/${projectKey}/facts/${proposalId}.md`;
  const inboxPath = join(memoryRoot, "inbox");
  await mkdir(inboxPath, { recursive: true });
  await writeFile(join(inboxPath, `${proposalId}.json`), JSON.stringify({ proposalId,
    sourceWorkstationUuid: workstationUuid, path, createdAt, expectedTargetEtag: null,
    content: `---\nid: ${proposalId}\nkind: fact\ntrust: tool_output\nevidence_refs: ["${ref}"]\n---\n# 证据核对流程\n\n待审事实。\n`,
    evidenceRefs: [ref],
  }));
  const sharedKey = "shared-project-name-" + "x".repeat(44);
  const olderTitle = "较早的提案：" + "long-proposal-title-".repeat(5);
  await writeFile(join(inboxPath, "aaa-older.json"), JSON.stringify({ proposalId: "aaa-older",
    sourceWorkstationUuid: workstationUuid, path: `projects/shared~${sharedKey}/facts/aaa-older.md`,
    createdAt: "2026-11-27T10:30:00.000Z", expectedTargetEtag: null,
    content: `---\nid: aaa-older\nkind: fact\ntrust: tool_output\nevidence_refs: ["${ref}"]\n---\n# ${olderTitle}\n`,
    evidenceRefs: [ref],
  }));
  await writeFile(join(inboxPath, "synced.json"), JSON.stringify({ proposalId: "synced",
    sourceWorkstationUuid: randomUUID(), path: `projects/shared~${sharedKey}/facts/synced.md`,
    projectName: "生成时的项目名称", createdAt: "2026-11-26T10:30:00.000Z", expectedTargetEtag: null,
    content: `---\nid: synced\nkind: fact\ntrust: tool_output\nevidence_refs: ["${ref}"]\n---\n# 同步来的提案\n`,
    evidenceRefs: [ref],
  }));
  const response = await request.get(`${origin}/api/memory/inbox`);
  expect(response.ok()).toBe(true);
  const proposal = (await response.json()).items.find(item => item.proposalId === proposalId);
  expect(proposal).toHaveProperty("evidenceRefs", [ref]);
  expect(proposal).not.toHaveProperty("evidence");
  const reads: string[] = [];
  page.on("request", event => {
    if (new URL(event.url()).pathname === "/api/memory/evidence") reads.push(event.url());
  });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(`${origin}/?memory`);
  await page.getByRole("button", { name: "待审收件箱" }).click();
  const inbox = page.getByRole("region", { name: "待审收件箱" });
  const summaries = inbox.locator(".memory-proposal > summary");
  await expect(summaries).toHaveText([/证据核对流程/, /较早的提案/, /同步来的提案/]);
  await expect(summaries.nth(1)).toContainText(sharedKey);
  expect(await summaries.nth(1).evaluate(node => node.scrollWidth)).toBeLessThanOrEqual(
    await summaries.nth(1).evaluate(node => node.clientWidth));
  await expect(summaries.last()).toContainText("生成时的项目名称");
  const summary = summaries.first();
  const row = inbox.getByRole("listitem").first();
  await expect(summary).toContainText("本地项目");
  await expect(summary).toContainText("待审");
  await expect(summary).toContainText("建议暂缓");
  await inbox.getByText("审核标准", { exact: true }).click();
  await expect(inbox.locator(".memory-review-guide dt")).toHaveText(["批准", "修订后批准", "暂缓", "驳回"]);
  await expect(summary.locator("time")).toHaveAttribute("datetime", createdAt);
  await expect(row.getByText(path, { exact: true })).toBeHidden();
  await expect(row.getByText(workstationUuid, { exact: true })).toBeHidden();
  await expect(row.getByRole("textbox", { name: "提案正文" })).toBeHidden();
  const reference = row.getByText(ref, { exact: true });
  await expect(reference).toBeHidden();
  await summary.click();
  await expect(row.getByText(path, { exact: true })).toBeVisible();
  await expect(row.getByText(workstationUuid, { exact: true })).toBeVisible();
  await expect(row.getByRole("textbox", { name: "提案正文" })).toBeVisible();
  await expect(reference).toBeVisible();
  expect(reads).toHaveLength(0);
  await reference.click();
  await expect(page.getByText(text, { exact: true })).toBeVisible();
  expect(reads).toHaveLength(1);
  await summaries.last().click();
  await expect(summaries.last()).toContainText("到来源工作机审核");
  await expect(inbox.getByRole("button", { name: "查找来源工作机" })).toBeVisible();
});

test("折叠列表区分审核状态，刷新后可看出已生成暂缓建议", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const deferred = { status: "ready", recommendation: "defer", reason: "缺少原始证据。", createdAt: "2026-11-28T10:35:00.000Z" };
  const proposals = [
    { title: "提案甲", review: undefined, status: "暂无审核建议" },
    { title: "提案乙", review: { status: "pending" }, status: "待生成审核建议" },
    { title: "提案丙", review: { status: "unavailable", reason: "审核请求超时。" }, status: "审核建议暂不可用" },
    { title: "提案丁", review: deferred, status: "审核建议已生成" },
  ];
  await page.route(url => url.pathname === "/api/memory/inbox", route => route.fulfill({ json: {
    items: proposals.map(({ title, review }, index) => ({
      proposalId: `review-status-${index}`, sourceWorkstationUuid: workstationUuid, title, etag: `version-${index}`,
      path: `projects/local-test/facts/review-status-${index}.md`, content: `# ${title}\n`, review,
    })),
  } }));

  await page.goto(`${origin}/?memory`);
  await page.getByRole("button", { name: "待审收件箱" }).click();
  const inbox = page.getByRole("region", { name: "待审收件箱" });
  for (const { title, status } of proposals) {
    const summary = inbox.locator(".memory-proposal > summary").filter({ hasText: title });
    await expect(summary.getByText(status, { exact: true })).toBeVisible();
    await expect(summary.getByText("建议暂缓", { exact: true })).toBeVisible();
  }

  proposals[1].review = deferred;
  await inbox.getByRole("button", { name: "刷新收件箱" }).click();
  const refreshed = inbox.locator(".memory-proposal > summary").filter({ hasText: "提案乙" });
  await expect(refreshed.getByText("审核建议已生成", { exact: true })).toBeVisible();
  await expect(refreshed.getByText("建议暂缓", { exact: true })).toBeVisible();
  await expect(inbox.locator(".memory-proposal[open]")).toHaveCount(0);
});

test("收件箱刷新审核建议，采用建议稿时只填入编辑框", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const proposalId = "browser-review";
  const ref = `wr://${workstationUuid}/result/result-id#chars=0-16`;
  const original = "---\nid: browser-review\n---\n# 隔离测试适用范围\n\n原稿把隔离测试写成生产结论。";
  const suggestedContent = "隔离测试的结论只适用于该轮测试条件。";
  const ready = {
    status: "ready", recommendation: "revise", reason: "补充测试范围。", createdAt: "2026-11-28T10:35:00.000Z",
    citations: [{ claim: "结果来自隔离测试。", ref }],
    related: [],
    compared: [{
      id: "previous-baseline", title: "前次隔离验收", path: "projects/local-test/facts/previous-baseline.md",
      etag: "comparison-version",
    }],
    suggestedContent,
  };
  let review: object = { status: "pending" };
  let decisions = 0;
  const dialogs: string[] = [];
  page.on("dialog", dialog => {
    dialogs.push(dialog.message());
    return dialog.dismiss();
  });
  await page.route(url => url.pathname === "/api/memory/inbox", route => route.fulfill({ json: { items: [{
    proposalId, sourceWorkstationUuid: workstationUuid, path: "projects/local-test/facts/browser-review.md",
    etag: "proposal-version", expectedTargetEtag: null, content: original, evidenceRefs: [ref], review,
  }] } }));
  await page.route("**/api/memory/evidence?*", route => route.fulfill({ json: { ref, text: "隔离测试的来源原文" } }));
  await page.route("**/api/memory/inbox/*/decide", route => {
    decisions++;
    return route.fulfill({ json: {} });
  });

  await page.goto(`${origin}/?memory&proposal=${proposalId}`);
  const inbox = page.getByRole("region", { name: "待审收件箱" });
  const refresh = inbox.getByRole("button", { name: "刷新收件箱" });
  const editor = inbox.getByRole("textbox", { name: "提案正文" });
  const summary = inbox.locator(".memory-proposal > summary");
  const recommended = inbox.locator("button[data-recommended]");
  await expect(summary).toContainText("隔离测试适用范围");
  await expect(summary).toContainText("建议暂缓");
  await expect(inbox.getByText("待生成审核建议。", { exact: true })).toBeVisible();
  await expect(editor).toHaveValue(original);
  await expect(recommended).toHaveText("暂缓处理");
  await recommended.click();
  await expect(editor).toBeHidden();
  await expect(summary).toBeFocused();
  expect(decisions).toBe(0);
  await summary.click();

  review = { status: "unavailable", reason: "审核请求超时。" };
  await refresh.click();
  await expect(inbox.getByText("审核请求超时。")).toBeVisible();
  await expect(inbox.getByRole("button", { name: "批准提案" })).toBeEnabled();
  await expect(recommended).toHaveText("暂缓处理");

  review = { ...ready, recommendation: "approve", reason: "证据支持提案。", suggestedContent: undefined };
  await refresh.click();
  await expect(summary).toContainText("建议批准");
  await expect(recommended).toHaveText("批准提案");
  await editor.fill(`${original}\n\n已编辑`);
  await expect(recommended).toHaveCount(0);
  await editor.fill(original);
  await expect(recommended).toHaveText("批准提案");

  review = { ...ready, suggestedContent: undefined };
  await refresh.click();
  await expect(recommended).toHaveText("修改正文");
  await recommended.click();
  await expect(editor).toBeFocused();

  await test.step("与原提案相同的建议稿仍提供手动修订", async () => {
    review = { ...ready, reason: "建议稿与原文相同。", suggestedContent: original };
    await refresh.click();
    const advice = inbox.getByRole("region", { name: "审核建议" });
    await expect(advice.getByText("建议稿与原文相同。", { exact: true })).toBeVisible();
    await expect(advice).toContainText("建议修订");
    await expect(recommended).toBeVisible();
    await expect(recommended).toHaveText("修改正文");
    await recommended.click();
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue(original);
  });

  review = ready;
  await refresh.click();
  const advice = inbox.getByRole("region", { name: "审核建议" });
  await expect(advice.getByText("建议修订", { exact: true })).toBeVisible();
  await expect(advice.locator("time")).toHaveAttribute("datetime", ready.createdAt);
  await expect(advice.getByRole("heading", { name: "对照条目" })).toBeVisible();
  await expect(advice.getByText("前次隔离验收")).toBeVisible();
  await advice.getByText(ref, { exact: true }).click();
  await expect(advice.getByText("隔离测试的来源原文")).toBeVisible();
  const preview = advice.getByText("查看建议稿", { exact: true });
  await expect(recommended).toBeVisible();
  await expect(recommended).toHaveText("采用建议稿");
  await preview.click();
  await expect(advice.getByText(suggestedContent, { exact: true })).toBeVisible();
  await preview.click();
  await recommended.click();
  await expect(editor).toHaveValue(suggestedContent);
  await expect(inbox.getByRole("button", { name: "编辑后批准" })).toBeEnabled();
  await inbox.getByText("查看原提案", { exact: true }).click();
  await expect(inbox.locator("pre").getByText(original, { exact: true })).toBeVisible();

  await test.step("手工草稿仅按明确操作替换，恢复时保留当前草稿", async () => {
    const manualDraft = `${suggestedContent}\n手工补充。`;
    await editor.fill(manualDraft);
    const replace = advice.getByRole("button", { name: "用建议稿替换当前草稿" });
    const restore = inbox.getByRole("button", { name: "恢复上一稿" });
    await expect(recommended).toHaveCount(0);
    await expect(replace).toBeHidden();
    await preview.click();
    await expect(editor).toHaveValue(manualDraft);
    await expect(replace).toBeVisible();
    await replace.click();
    await expect(editor).toHaveValue(suggestedContent);

    const newDraft = `${suggestedContent}\n替换后的手工补充。`;
    await editor.fill(newDraft);
    await restore.click();
    await expect(editor).toHaveValue(manualDraft);
    await restore.click();
    await expect(editor).toHaveValue(newDraft);
  });

  expect(decisions).toBe(0);
  expect(dialogs).toHaveLength(0);
});

test("刷新后短期差异消失，仍可用原引用重试并按原机拒绝回执结清", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "短期差异引用");
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const { resultId } = detail.assignments[0].result;
  const candidateId = "expired-candidate";
  const privateText = "差异正文不随待办保存";
  const keys: string[] = [];
  await page.route(`**/api/tasks/${taskId}/results/${resultId}/material-candidates`, route => route.fulfill({
    json: { candidates: [{ id: candidateId, path: "temporary.md", text: privateText }] },
  }));
  await page.route("**/api/memory/evidence/clip", async route => {
    keys.push(route.request().headers()["idempotency-key"]);
    if (keys.length === 1) return route.abort("connectionreset");
    expect(route.request().postDataJSON()).toEqual({ taskId, resultId, candidateId });
    await route.continue();
  });

  await page.goto(`${origin}/?memory`);
  await page.getByRole("button", { name: "显式摘录", exact: true }).click();
  await page.getByRole("combobox", { name: "摘录来源" }).selectOption("candidate");
  await page.getByRole("combobox", { name: "任务", exact: true }).selectOption(taskId);
  await page.getByRole("combobox", { name: "结果", exact: true }).selectOption(resultId);
  await page.getByRole("combobox", { name: "差异候选" }).selectOption(candidateId);
  await expect(page.getByText(privateText)).toBeVisible();
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "保存摘录" }).click();
  const pending = page.getByRole("region", { name: "待核对记忆写入" });
  await expect(pending.getByRole("button", { name: "用原引用重试摘录" })).toBeVisible();
  const stored = await page.evaluate(() => JSON.stringify(Object.entries(localStorage)));
  expect(stored).toContain(candidateId);
  expect(stored).not.toContain(privateText);

  await page.unroute(`**/api/tasks/${taskId}/results/${resultId}/material-candidates`);
  await page.reload();
  await pending.getByRole("button", { name: "用原引用重试摘录" }).click();
  await expect(pending.getByRole("alert")).toHaveText("工具差异片段已失效");
  await expect(pending.getByRole("button", { name: "用原引用重试摘录" })).toHaveCount(0);
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
});
