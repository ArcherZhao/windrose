const $ = (s) => document.querySelector(s);
const byId = (id) => document.getElementById(id);
const stream = $("#stream");
const drawer = $("#drawer");
const rail = $("#rail");
const task = $("#task");

const icon = (name) => '<img alt="" src="../../web/src/assets/tools/' + name + '.png">';
const agent = (name, text) => '<span class="agent">' + icon(name) + "<b>" + text + "</b></span>";
const bend =
  '<svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" stroke-width="1.5" fill="none"><path d="M13 3v5q0 3-3 3H3m4-4-4 4 4 4"/></svg>';
const revisionLabels = {
  draft: "仅存草稿",
  unknown: "待核对",
  queued: "已排队",
  sent: "已发出 · 待加入确认",
  accepted: "已加入会话 · 执行中",
  delivered: "已发回修订",
};
const unassignedLabels = {
  queued: "排队 · 未确认会话",
  failed: "启动失败 · 未确认会话",
  confirmed: "会话 4 · 执行中",
};
let revisionState = "delivered";
let referenceState = "full";
let permissionMode = "authorized";
let unassignedState = "queued";
let view = "a",
  point = "origin",
  panelName = "map",
  panelOpen = false,
  railClosed = false;
let early = false,
  openJob = false,
  j0Open = false,
  materialOpen = false,
  materialLoaded = false;
let navDepth = 0,
  scenarioVersion = 0;
const drafts = { draft: "请按 Claude 的意见修复清空输入的情况。" };
// 模拟任务级交互状态。请求、草稿和提交阶段在正文重新挂载时保留。
const feedback = {
  approval: { phase: "ready", decision: null, key: null },
  answer: { text: "", phase: "ready" },
  steer: { text: "", phase: "ready" },
};
const delivered = () => revisionState === "delivered";
const assignedRevision = () => !["draft", "unknown"].includes(revisionState);
const authorized = () => permissionMode === "authorized";
const isSmall = () => task.clientWidth < 960;
const pendingApproval = () => feedback.approval.phase !== "accepted";
const pendingAnswer = () => feedback.answer.phase !== "accepted";
const fullReference = () => referenceState === "full";

function graph() {
  const rows = [
    ["origin", "codex", "定位并修复", "会话 1 · 第 2 轮交付", "a"],
    ["branch", "hermes", "交接给 Hermes", "会话 2 · 复现与验证 · 2 轮", "b"],
    ["review", "claude", "请 Claude 审稿", "发现清空输入的遗漏", "c"],
    [
      "revision",
      "codex",
      assignedRevision() ? "带意见修订" : revisionState === "draft" ? "意见留在草稿中" : "修订提交待核对",
      assignedRevision() ? "第 3 轮 · " + revisionLabels[revisionState] : "暂无目标派发记录",
      "a",
    ],
  ];
  if (delivered()) {
    rows.push(
      ["test", "codex", "运行回归测试", "会话 1 · 第 4 轮", "a"],
      [
        "jobs",
        null,
        "2 个子 Agent",
        pendingApproval() || pendingAnswer() ? "有待处理事项" : "审批与提问已受理",
        "a",
      ],
    );
  }
  const node = (x, y, color, fill = "var(--bg)") =>
    '<circle cx="' +
    x +
    '" cy="' +
    y +
    '" r="4.5" fill="' +
    fill +
    '" stroke="' +
    color +
    '" stroke-width="2"/>';
  const path = (d, c = "var(--wire)", dash = "") =>
    '<path d="' + d + '" stroke="' + c + '" stroke-dasharray="' + dash + '" fill="none" stroke-width="1.7"/>';
  const p = "var(--purple)",
    g = "var(--green)",
    w = "var(--orange)";
  $("#graph").innerHTML =
    '<svg width="66" height="' +
    rows.length * 64 +
    '" aria-hidden="true">' +
    path("M21 32 V" + (delivered() ? 288 : assignedRevision() ? 224 : 116), p) +
    path("M21 52 Q21 65 35 65 Q49 65 49 78 V96", g) +
    path("M21 116 Q21 129 35 129 Q49 129 49 142 V160", p) +
    (assignedRevision()
      ? path("M49 160 V182 Q49 196 35 196 Q21 196 21 208 V224", p) +
        (["accepted", "delivered"].includes(revisionState)
          ? '<path d="M15 213 L21 220 L27 213 Z" fill="var(--purple)"/>'
          : "")
      : revisionState === "draft"
        ? path("M49 160 V182 Q49 196 35 196 Q21 196 21 208 V224", w, "4 4")
        : "") +
    (delivered()
      ? path("M21 288 V304 Q21 316 35 316 Q49 316 49 328 V352", w, "3 3") +
        node(21, 288, p) +
        node(49, 352, w)
      : "") +
    node(21, 32, p, p) +
    node(49, 96, g) +
    node(49, 160, p) +
    node(21, 224, assignedRevision() ? p : w) +
    "</svg>" +
    rows
      .map(
        ([id, tool, title, caption, v], i) =>
          '<button id="node-' +
          id +
          '" class="' +
          ([1, 2, 5].includes(i) ? "side " : "") +
          (point === id ? "current" : "") +
          '" onclick="go(\'' +
          v +
          "','" +
          id +
          "')\"><b>" +
          (tool ? icon(tool) : "") +
          title +
          "</b><small>" +
          caption +
          "</small></button>",
      )
      .join("");
  $("#di").innerHTML = icon("hermes");
  $("#independentEntry").setAttribute("aria-current", view === "d" ? "true" : "false");
  $("#unassignedTitle").textContent = unassignedState === "confirmed" ? "其他独立会话" : "尚未归属会话的派发";
  $("#unassignedEntry").innerHTML =
    icon("claude") + "检查搜索空态<small>" + unassignedLabels[unassignedState] + "</small>";
  $("#unassignedEntry").setAttribute("aria-current", view === "e" ? "true" : "false");
  const active = $("#graph .current");
  if (active) active.setAttribute("aria-current", "true");
}
function msg(q, a, meta, id) {
  return (
    '<article id="' +
    id +
    '" data-read-anchor><div class="bubble">' +
    q +
    '</div><p class="reply">' +
    a +
    '</p><div class="meta">' +
    meta +
    "</div></article>"
  );
}
function revision() {
  if (!assignedRevision()) {
    return revisionState === "draft"
      ? '<div class="ribbon" id="revision" data-read-anchor><b>修订草稿尚未发送</b><p>已记录 Claude 的审稿来源。此时会话 1 仍只有两轮。</p></div>'
      : '<div class="ribbon" id="revision" data-read-anchor><b class="warn">修订提交待核对</b><p>尚未查到目标派发。继续核对原回执，避免重复发送。</p><button id="checkRevision" class="primary" onclick="simulateReceipt()">核对原回执（示意）</button></div>';
  }
  const refLabel = fullReference() ? "引用 Claude 的完整审稿意见" : "从 Claude 的审稿发起";
  const result = delivered()
    ? '<p class="reply">清空输入时也递增请求序号，并立即恢复默认列表。旧请求迟到时不会再覆盖它。</p>'
    : '<p class="reply mini">' +
      {
        queued: "工作机已受理，等待本会话可用。",
        sent: "指令已发给工具，尚未确认加入会话。",
        accepted: "工具已确认指令加入会话，等待执行结果。",
      }[revisionState] +
      "</p>";
  return (
    '<article id="revision" data-read-anchor><div class="bubble">按审稿意见修复清空输入的情况。</div><button id="revisionSource" class="link" onclick="go(\'c\',\'review\')">' +
    bend +
    refLabel +
    "　·　查看原文</button>" +
    result +
    '<div class="meta">10:14 · 第 3 轮　<span class="status ' +
    (delivered() ? "" : "warn") +
    '">' +
    (delivered() ? "已交付" : revisionLabels[revisionState]) +
    "</span></div></article>"
  );
}
function approvalContent() {
  if (!authorized()) {
    return (
      '<div class="quote" id="localApproval" data-read-anchor tabindex="-1" role="region" aria-label="审批汇总"><b class="warn">' +
      (pendingApproval() ? "1 项待审批" : "审批已受理") +
      "</b><p>本机仅显示审批汇总。" +
      (pendingApproval() ? "最近截止 10:30。" : "") +
      "</p>" +
      (pendingApproval()
        ? '<button id="trustedApproval" class="approval-action" onclick="openAuthorized()">前往授权入口（示意）</button>'
        : "") +
      "</div>"
    );
  }
  const approval = feedback.approval;
  let controls = "";
  if (approval.phase === "ready") {
    controls =
      '<div class="action-row"><button id="approvalAllow" class="approval-action" onclick="submitApproval(\'allow\')">允许（模拟回执未知）</button><button id="approvalCancel" class="secondary-action" onclick="submitApproval(\'cancel\')">拒绝</button></div>';
  } else if (approval.phase === "unknown") {
    controls =
      '<p class="warn">回执未知 · 原决定：' +
      (approval.decision === "allow" ? "允许" : "拒绝") +
      "</p><small>原幂等键 " +
      approval.key +
      '</small><div class="action-row"><button id="approvalRetry" class="approval-action" onclick="retryApproval()">重试原决定（示意）</button></div>';
  } else {
    controls = '<p class="status">原决定已受理（示意）</p>';
  }
  return (
    '<button id="job-1" class="job" aria-expanded="' +
    openJob +
    '" onclick="toggleJob(1)"><i class="ring ' +
    (pendingApproval() ? "warn" : "") +
    '"></i>浏览器回归<span class="status push ' +
    (pendingApproval() ? "warn" : "") +
    '">' +
    (approval.phase === "unknown" ? "回执待核对" : pendingApproval() ? "待审批" : "审批已受理") +
    '　›</span></button><div class="quote" id="j1" tabindex="-1" role="region" aria-label="浏览器回归审批" ' +
    (openJob ? "" : "hidden") +
    "><b>允许在本机启动测试浏览器？</b><p>子 Agent 将模拟连续输入和清空操作。</p>" +
    controls +
    "<small>仅演示交互，不执行命令。</small></div>"
  );
}
function actionForm(kind) {
  const isAnswer = kind === "answer";
  const operation = feedback[kind],
    id = isAnswer ? "childAnswer" : "steerDraft";
  const title = isAnswer ? "子 Agent 提问" : "本轮中途纠偏";
  const label = isAnswer ? "希望测试覆盖哪些输入场景？" : "需要调整本轮执行内容？";
  const disabled = operation.phase !== "ready";
  return (
    '<div class="interaction-form" data-read-anchor id="' +
    kind +
    '-interaction" tabindex="-1" role="region" aria-label="' +
    title +
    '"><label for="' +
    id +
    '"><b>' +
    title +
    "</b><small> · " +
    label +
    '</small></label><textarea id="' +
    id +
    '" ' +
    (disabled ? "readonly" : "") +
    " oninput=\"updateOperation('" +
    kind +
    '\',this.value)" placeholder="填写内容（切换会话后保留）"></textarea><div class="action-row">' +
    (operation.phase === "ready"
      ? '<button id="' +
        kind +
        'Submit" class="secondary-action" onclick="submitOperation(\'' +
        kind +
        "')\">发送（示意）</button>"
      : operation.phase === "unknown"
        ? '<span class="warn">结果待核对 · 原内容已保留</span>' +
          (isAnswer
            ? '<button id="answerRetry" class="secondary-action" onclick="retryOperation(\'answer\')">重试原回复</button>'
            : '<span class="mini">请观察执行结果</span>')
        : '<span class="status">已受理（示意）</span>') +
    "</div></div>"
  );
}
function jobs() {
  return (
    msg(
      "把单元测试和浏览器回归分给两个子 Agent。",
      "两个子 Agent 分别验证请求顺序和真实输入操作。",
      '10:16 · 第 4 轮　<span class="warn">' +
        (pendingApproval() || pendingAnswer() ? "需要你处理" : "处理中") +
        "</span>",
      "test",
    ) +
    '<section id="jobs" data-read-anchor><h3>Codex 的子 Agent <small>　属于第 4 轮</small></h3><div class="jobs"><button id="job-0" class="job" aria-expanded="' +
    j0Open +
    '" onclick="toggleJob(0)"><i class="dot"></i>请求顺序单测<span class="status push">3 项通过　›</span></button><div class="quote" id="j0" ' +
    (j0Open ? "" : "hidden") +
    ">已覆盖后发先到、清空后返回和旧请求报错。</div>" +
    (authorized()
      ? ""
      : '<div class="job"><i class="ring"></i>浏览器回归<span class="mini push">等待操作</span></div>') +
    approvalContent() +
    actionForm("answer") +
    "</div>" +
    actionForm("steer") +
    "</section>"
  );
}
function origin() {
  return (
    '<button id="earlier" class="earlier" aria-expanded="' +
    early +
    '" onclick="expandEarly()">' +
    (early ? "⌃ 收起前一轮" : "⌄ 查看前一轮　·　定位请求乱序") +
    '</button><div id="prior" ' +
    (early ? "" : "hidden") +
    ">" +
    msg(
      "搜索为什么偶尔跳回旧结果？",
      "先搜「日志」，再搜「日志导出」。第一个请求返回更晚，覆盖了新列表。",
      "10:02 · 第 1 轮",
      "first",
    ) +
    "</div>" +
    msg(
      "先修复旧请求覆盖，再分别验证和审稿。",
      "<strong>已给每次搜索加上请求序号。</strong> 只有最新请求可以写入结果。修改在搜索面板，附上了改动和复现步骤。",
      '10:06 · 第 2 轮　<span class="status">已交付</span><button id="evidenceEntry" onclick="panel(\'evidence\')">交付证据</button>',
      "origin",
    ) +
    '<section id="rel" data-read-anchor><h3>这份结果交给了两方 <small>　并行处理</small></h3>' +
    '<button id="branch-hermes" class="branch" onclick="go(\'b\',\'branch\')">' +
    icon("hermes") +
    '<span class="desc"><b>Hermes · 验证复现步骤</b><small>收到选段和测试记录，已验证连续输入 · 2 轮</small></span><span class="status">已交付</span><span class="chev">›</span></button>' +
    '<button id="branch-claude" class="branch" onclick="go(\'c\',\'review\')">' +
    icon("claude") +
    '<span class="desc"><b>Claude · 独立审稿</b><small>审查了本轮改动 · 清空后旧结果仍会出现</small></span><span class="status ' +
    (delivered() ? "" : "warn") +
    '">' +
    (revisionState === "sent"
      ? "已发出"
      : revisionState === "accepted"
        ? "执行中"
        : revisionLabels[revisionState]) +
    '</span><span class="chev">›</span></button></section>' +
    revision() +
    (delivered() ? jobs() : "")
  );
}
function branch() {
  return (
    '<div class="ribbon" id="branch" data-read-anchor><b>由 Codex 交接给 Hermes</b>　<button id="handoffSource" class="primary" onclick="go(\'a\',\'origin\')">查看会话 1 第 2 轮</button>' +
    '<details id="sourceMaterial" ' +
    (materialOpen ? "open" : "") +
    '><summary id="materialToggle">查看交接的选段与测试记录</summary><div id="sourceBody">' +
    (materialLoaded
      ? '<p class="quote">“只有最新请求可以写入结果。”</p><p>测试记录　先搜「日志」，再输入「导出」。模拟首个请求晚返回 600 ms。</p>'
      : '<p class="mini">展开后按需读取来源原文（模拟）。</p>') +
    "</div></details></div>" +
    msg(
      "按复现步骤验证请求乱序。",
      "连续输入两次并延迟第一次响应，页面最终保留「日志导出」。",
      "10:07 — 10:09 · 第 1 轮",
      "branch-first",
    ) +
    msg(
      "再用慢网络复测三次。",
      "三次结果一致。<strong>验证范围仅含连续输入</strong>，未测试清空输入。",
      '10:09 — 10:12 · 第 2 轮　<span class="status">已交付</span>',
      "branch-second",
    ) +
    '<div class="ribbon" id="branch-backlink" data-read-anchor>本分支未记录结果回传。<button class="primary" id="siblingReview" onclick="go(\'c\',\'review\')">查看同一来源的独立审稿</button></div>'
  );
}
function review() {
  const copy = {
    draft: "意见已写入草稿，尚未派发。",
    unknown: "提交回执未知，尚未确认目标派发。",
    queued: "关联修订派发已受理，仍在排队。",
    sent: "关联指令已发出，尚未确认加入会话。",
    accepted: "关联指令已加入会话，等待执行结果。",
    delivered: "关联修订派发已交付。",
  }[revisionState];
  return (
    '<div class="ribbon" id="review" data-read-anchor><b>审稿对象</b>　<button id="reviewSource" class="primary" onclick="go(\'a\',\'origin\')">Codex · 会话 1 第 2 轮</button><p>原交付与本轮改动 · 10:08 — 10:11</p></div>' +
    '<section class="paper" id="review-body" data-read-anchor><h2 class="warn">CONCERNS　清空输入时仍可能出现旧结果</h2><p>搜索「日志」后立刻清空。清空分支会提前返回，不会产生新序号。先前的响应仍能覆盖默认列表。</p><div class="quote">建议在清空时一并递增序号，并补充清空后旧请求才返回的测试。</div></section><div class="ribbon" id="review-outcome" data-read-anchor>' +
    copy +
    (assignedRevision() ? " " + (fullReference() ? "已携带审稿原文。" : "从该审稿发起。") : "") +
    '<button class="primary" id="reviewRevision" onclick="go(\'a\',\'revision\')">' +
    (revisionState === "draft" ? "查看草稿" : "查看修订状态") +
    "</button></div>"
  );
}
function separate() {
  return (
    '<div class="ribbon" id="independent" data-read-anchor>同一任务下独立新开的会话，未记录与其他会话的交接。</div>' +
    msg(
      "整理帮助文档中的搜索快捷键。",
      "已整理打开搜索、切换结果和退出搜索三个快捷键。",
      '10:05 · 第 1 轮　<span class="status">已交付</span>',
      "independent-turn",
    )
  );
}
function unassigned() {
  const info = {
    queued: ["工作机已受理，尚未确认会话身份。", "取消排队（示意）"],
    failed: ["启动工具失败，未取得会话身份。", "取回指令重试（示意）"],
    confirmed: ["已获得会话身份，正在检查搜索空态。", "停止执行（示意）"],
  }[unassignedState];
  return (
    msg(
      "检查搜索空态与无权限提示。",
      info[0],
      '10:18 · 派发 9　<span class="warn">' + unassignedLabels[unassignedState] + "</span>",
      "unassigned-turn",
    ) +
    '<div class="ribbon" id="unassigned-actions" data-read-anchor><button id="unassignedAction" class="primary" onclick="showUnassignedAction()">' +
    info[1] +
    '</button><p id="unassignedNotice" class="mini" hidden>派发操作入口可用，离线设计稿仅演示。</p></div>'
  );
}
function showUnassignedAction() {
  $("#unassignedNotice").hidden = false;
}
function draw() {
  graph();
  $("#heading").innerHTML =
    (navDepth
      ? '<button id="backEntry" class="back" onclick="back()">‹ 返回<span class="narrowHide">原位置</span></button>'
      : "") +
    {
      a:
        agent("codex", "Codex · 修复搜索") +
        '<small class="push">会话 1 · ' +
        (delivered() ? 4 : assignedRevision() ? 3 : 2) +
        " 轮</small>",
      b: agent("hermes", "Hermes · 验证") + '<small class="push">会话 2 · 2 轮</small>',
      c: agent("claude", "Claude · 独立审稿") + '<small class="push wide">关联原交付</small>',
      d: agent("hermes", "Hermes · 帮助文档") + '<small class="push wide">会话 3</small>',
      e:
        agent("claude", "Claude · 检查空态") +
        '<small class="push">' +
        (unassignedState === "confirmed" ? "会话 4" : "派发 9") +
        "</small>",
    }[view];
  $("#body").innerHTML = { a: origin, b: branch, c: review, d: separate, e: unassigned }[view]();
  if ($("#childAnswer")) $("#childAnswer").value = feedback.answer.text;
  if ($("#steerDraft")) $("#steerDraft").value = feedback.steer.text;
  $("#sourceMaterial")?.addEventListener("toggle", (e) => {
    const element = e.target;
    if (!element.isConnected) return;
    materialOpen = element.open;
    if (materialOpen && !materialLoaded) {
      materialLoaded = true;
      $("#sourceBody").innerHTML =
        '<p class="quote">“只有最新请求可以写入结果。”</p><p>测试记录　先搜「日志」，再输入「导出」。模拟首个请求晚返回 600 ms。</p>';
    }
    saveNavigation();
  });
  $("#to").innerHTML =
    "发给 " +
    agent("codex", "会话 1 · Codex") +
    '<small class="push">' +
    (view === "a" ? (revisionState === "draft" ? "修订草稿" : "草稿不发送") : "保留原草稿") +
    "</small>";
  $("#pending").textContent = delivered()
    ? pendingApproval()
      ? "◇ 1 审批" + (pendingAnswer() ? " · 1 提问" : "")
      : pendingAnswer()
        ? "◇ 1 项提问"
        : "待办已受理"
    : revisionLabels[revisionState] === "仅存草稿"
      ? "修订草稿"
      : revisionLabels[revisionState];
  if (delivered() && pendingApproval() && !pendingAnswer()) $("#pending").textContent = "◇ 1 项待审批";
  closePendingMenu();
  $("#pending").onclick = () => {
    if (delivered() && pendingApproval() && pendingAnswer()) {
      const menu = $("#pendingMenu");
      menu.hidden = !menu.hidden;
      $("#pending").setAttribute("aria-expanded", !menu.hidden);
      menu.innerHTML =
        '<button id="pendingApprovalEntry" onclick="locatePending(true)">' +
        (authorized() ? "浏览器回归 · 待审批" : "1 项待审批 · 最近截止 10:30") +
        '</button><button id="pendingAnswerEntry" onclick="locatePending(false)">子 Agent 提问 · 待回复</button>';
      if (!menu.hidden) $("#pendingApprovalEntry").focus();
    } else locatePending(pendingApproval());
  };
  $("#before").setAttribute("aria-pressed", revisionState === "draft");
  $("#after").setAttribute("aria-pressed", delivered());
}
function closePendingMenu() {
  $("#pendingMenu").hidden = true;
  $("#pending").setAttribute("aria-expanded", "false");
}
function locatePending(approval) {
  closePendingMenu();
  $("#pending").focus({ preventScroll: true });
  go("a", delivered() ? (approval ? "jobs" : "answer-interaction") : "revision");
  if (!delivered()) return;
  if (approval && authorized() && $("#j1").hidden) toggleJob(1);
  focusRequest(approval ? (authorized() ? "j1" : "localApproval") : "answer-interaction");
}
function focusRequest(id) {
  const target = byId(id);
  if (!visibleElement(target)) return;
  target.scrollIntoView({ block: "center" });
  target.focus({ preventScroll: true });
  saveNavigation();
}
function updateOperation(kind, value) {
  feedback[kind].text = value;
}
function redrawAt(focusId) {
  const anchor = readAnchor();
  draw();
  restoreAnchor(anchor);
  restoreFocus(focusId);
  saveNavigation();
}
function submitApproval(decision) {
  if (!authorized() || feedback.approval.phase !== "ready") return;
  feedback.approval = { phase: "unknown", decision, key: "demo-approval-1" };
  redrawAt("approvalRetry");
}
function retryApproval() {
  if (!authorized() || feedback.approval.phase !== "unknown") return;
  feedback.approval.phase = "accepted";
  redrawAt("job-1");
}
function submitOperation(kind) {
  const operation = feedback[kind];
  if (operation.phase !== "ready" || !operation.text.trim()) return;
  operation.phase = "unknown";
  redrawAt(kind === "answer" ? "answerRetry" : "steerDraft");
}
function retryOperation(kind) {
  if (feedback[kind].phase !== "unknown" || kind !== "answer") return;
  feedback[kind].phase = "accepted";
  redrawAt("childAnswer");
}
function openAuthorized() {
  $("#permissionMode").value = "authorized";
  permissionMode = "authorized";
  openJob = true;
  redrawAt("j1");
  focusRequest("j1");
}

function readAnchor() {
  const top = stream.getBoundingClientRect().top;
  const element = [...stream.querySelectorAll("[data-read-anchor]")].find(
    (el) => el.getClientRects().length && el.getBoundingClientRect().bottom > top,
  );
  return {
    id: element?.id,
    offset: element ? element.getBoundingClientRect().top - top : 0,
    top: stream.scrollTop,
  };
}
function restoreAnchor(anchor) {
  if (!anchor) return;
  const target = byId(anchor.id);
  stream.scrollTop = anchor.top;
  if (target?.getClientRects().length) {
    stream.scrollTop +=
      target.getBoundingClientRect().top - stream.getBoundingClientRect().top - anchor.offset;
  }
}
function visibleElement(element) {
  return element && element.getClientRects().length > 0 && (!drawer.open || drawer.contains(element));
}
function restoreFocus(id) {
  const original = byId(id);
  const target = visibleElement(original)
    ? original
    : drawer.open
      ? $("#mapClose")
      : (id?.startsWith("node-") ||
            id === "independentEntry" ||
            id === "unassignedEntry" ||
            id === "mapClose") &&
          visibleElement($("#mapOpen"))
        ? $("#mapOpen")
        : $("#heading");
  target.focus({ preventScroll: true });
}
function snapshot(focus = document.activeElement?.id) {
  return {
    collaboration: true,
    scenarioVersion,
    depth: navDepth,
    view,
    point,
    panelName,
    panelOpen,
    railClosed,
    early,
    openJob,
    j0Open,
    materialOpen,
    anchor: readAnchor(),
    focus,
    railTop: drawer.open ? drawer.scrollTop : $("#side").scrollTop,
  };
}
function saveNavigation(focus) {
  history.replaceState(snapshot(focus), "");
}
function commitNavigation(replace = false) {
  const state = snapshot();
  if (replace) history.replaceState(state, "");
  else history.pushState(state, "");
}
function applyPanel() {
  const map = panelName === "map";
  $("#panelTitle").textContent = map ? "任务协作" : "交付证据";
  $("#map").hidden = !map;
  $("#evidence").hidden = map;
  task.classList.toggle("closed", railClosed);
  if (isSmall() && panelOpen) {
    drawer.append(rail);
    if (!drawer.open) drawer.showModal();
  } else {
    if (drawer.open) drawer.close();
    $("#side").append(rail);
  }
  $("#mapClose").textContent = isSmall() || !map ? "关闭" : "收起";
}
function go(v, id = "independent") {
  const fromDrawer = panelOpen && panelName === "map";
  saveNavigation(fromDrawer ? "mapOpen" : undefined);
  if (!fromDrawer) navDepth++;
  panelName = "map";
  panelOpen = false;
  applyPanel();
  view = v;
  point = id;
  draw();
  stream.scrollTop = 0;
  const target = byId(id);
  if (target && (v !== "a" || id !== "origin" || early)) target.scrollIntoView({ block: "center" });
  $("#heading").focus({ preventScroll: true });
  commitNavigation(fromDrawer);
}
function restoreNavigation(state) {
  if (!state?.collaboration) return;
  if (state.scenarioVersion !== scenarioVersion) {
    navDepth = 0;
    saveNavigation();
    return;
  }
  ({
    depth: navDepth,
    view,
    point,
    panelName,
    panelOpen,
    railClosed,
    early,
    openJob,
    j0Open,
    materialOpen,
  } = state);
  draw();
  applyPanel();
  restoreAnchor(state.anchor);
  (drawer.open ? drawer : $("#side")).scrollTop = state.railTop ?? 0;
  restoreFocus(state.focus);
}
function back() {
  if (navDepth > 0) history.back();
}
window.addEventListener("popstate", (e) => restoreNavigation(e.state));
window.addEventListener("pagehide", () => saveNavigation());
let scrollFrame;
stream.addEventListener("scroll", () => {
  cancelAnimationFrame(scrollFrame);
  scrollFrame = requestAnimationFrame(() => saveNavigation());
});
function panel(name) {
  const same = panelName === name && panelOpen;
  if (same) return;
  saveNavigation();
  // 宽屏常驻面板展开/收起只改变外观。证据和窄屏抽屉与分支进入共用历史记录。
  if (name === "evidence" || isSmall()) navDepth++;
  panelName = name;
  panelOpen = name === "evidence" || isSmall();
  railClosed = false;
  applyPanel();
  if (name === "evidence" || isSmall()) commitNavigation();
  else saveNavigation();
  restoreFocus("mapClose");
}
function hidePanel() {
  if (panelOpen || panelName === "evidence") {
    back();
  } else {
    railClosed = true;
    panelOpen = false;
    applyPanel();
    restoreFocus("mapOpen");
    saveNavigation();
  }
}
drawer.addEventListener("cancel", (e) => {
  e.preventDefault();
  back();
});
drawer.addEventListener("click", (e) => {
  if (e.clientX < drawer.getBoundingClientRect().left) back();
});
$("#toggleNav").onclick = () => {
  const folded = $("#shell").classList.toggle("fold");
  $("#toggleNav").setAttribute("aria-expanded", !folded);
  $("#toggleNav").setAttribute("aria-label", folded ? "展开任务栏" : "收起任务栏");
};
new ResizeObserver(() => {
  if (!isSmall() && drawer.open) applyPanel();
  if (isSmall() && panelName === "evidence" && !drawer.open) applyPanel();
}).observe(task);
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.isComposing) return;
  if (!$("#pendingMenu").hidden) {
    closePendingMenu();
    $("#pending").focus();
    return;
  }
  if ($("#scenarios").open) {
    $("#scenarios").open = false;
    return;
  }
  if (drawer.open || ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) return;
  if (navDepth) back();
});
function toggleJob(i) {
  const el = byId("j" + i);
  if (!el) return;
  el.hidden = !el.hidden;
  el.previousElementSibling.setAttribute("aria-expanded", !el.hidden);
  if (i === 1) openJob = !el.hidden;
  else j0Open = !el.hidden;
  if (!el.hidden) el.scrollIntoView({ block: "nearest" });
  saveNavigation();
}
function expandEarly() {
  early = !early;
  $("#prior").hidden = !early;
  const b = $("#earlier");
  b.setAttribute("aria-expanded", early);
  b.textContent = early ? "⌃ 收起前一轮" : "⌄ 查看前一轮　·　定位请求乱序";
  saveNavigation();
}
function phase(next) {
  const value = typeof next === "boolean" ? (next ? "delivered" : "draft") : next;
  if (value === revisionState) return;
  drafts[revisionState] = $("#box textarea").value;
  revisionState = value;
  $("#revisionState").value = value;
  $("#box textarea").value = drafts[value] ?? "";
  scenarioVersion++;
  navDepth = 0;
  panelName = "map";
  panelOpen = false;
  view = "a";
  point = delivered() ? "origin" : "revision";
  applyPanel();
  draw();
  stream.scrollTop = delivered() ? 0 : stream.scrollHeight;
  saveNavigation();
}
function simulateReceipt() {
  phase("queued");
  restoreFocus("heading");
}
$("#revisionState").onchange = (e) => phase(e.target.value);
$("#referenceState").onchange = (e) => {
  referenceState = e.target.value;
  redrawAt("referenceState");
};
$("#permissionMode").onchange = (e) => {
  permissionMode = e.target.value;
  redrawAt("permissionMode");
};
$("#unassignedState").onchange = (e) => {
  unassignedState = e.target.value;
  redrawAt("unassignedState");
};

draw();
applyPanel();
saveNavigation();
