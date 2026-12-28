// Runs before the production scripts. Control just the overview's next poll,
// leaving React scheduling, browser input, rendering and performance.now intact.
export function install({ count, mobile }) {
  const perMachine = 50;
  const ids = Array.from({ length: count / perMachine }, (_, i) => "machine" + i);
  const uuid = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
  const time = n => new Date(Date.UTC(2026, 10, 1, 12, 0, n)).toISOString();
  const rows = ids.map((_, m) => Array.from({ length: perMachine }, (_, i) => ({
    taskId: uuid(100 + i), assignmentId: uuid(200 + i), taskRevision: 1,
    objective: "Task " + (m * perMachine + i + 1), updatedAt: time(-m - i * ids.length),
    projectId: "project", projectName: "Project", toolId: "agent", toolName: "Agent",
    ...(i < 30 ? { state: "starting", canArchive: false }
      : { state: "succeeded", resultId: uuid(300 + i), canArchive: true }),
  })));
  let revision = 0, contentVersion = 0;
  function snapshot(m) {
    const section = items => ({ items, nextCursor: null });
    return JSON.stringify({
      workstationUuid: uuid(m + 1), capabilities: { taskLifecycle: true },
      snapshotAt: time(revision), snapshotRevision: String(contentVersion), queuedCount: 0, needsCheckCount: 0,
      tools: [{ id: "agent", name: "Agent" }], projects: [{ id: "project", name: "Project" }],
      sections: { attention: section([]), active: section(rows[m].slice(0, 30)), delivered: section(rows[m].slice(30)) },
      tasks: rows[m].map(row => ({
        taskId: row.taskId, projectId: row.projectId, title: row.title ?? null, objective: row.objective,
        createdAt: row.updatedAt, taskRevision: row.taskRevision, canArchive: row.canArchive,
        latestAssignmentId: row.assignmentId, latestToolId: row.toolId, latestState: row.state,
        latestCancelledAt: null, latestFinishedAt: row.canArchive ? row.updatedAt : null,
      })),
    });
  }
  const bodies = ids.map((_, i) => snapshot(i));
  const reads = ids.map(() => 0);
  let offset = 0;
  const now = Date.now;
  Date.now = () => now() + offset;
  const timers = [];
  const schedule = window.setTimeout.bind(window);
  window.setTimeout = (cb, ms, ...args) => {
    if (ms !== 4500) return schedule(cb, ms, ...args);
    timers.push(cb);
    return -timers.length;
  };
  const response = text => new Response(text, { headers: { "Content-Type": "application/json" } });
  window.fetch = async input => {
    const { pathname } = new URL(input.url ?? input, location.href);
    if (pathname === "/api/instances") return response(JSON.stringify({
      instances: ids.map((id, i) => ({ id, name: "工作机 " + i })),
    }));
    const m = ids.findIndex(id => pathname === "/w/" + id + "/api/overview");
    if (m < 0) throw Error("Unexpected API " + pathname);
    reads[m]++;
    return response(bodies[m]);
  };
  const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve()));
  let next;
  function prepare(mode) {
    if (timers.length !== ids.length) throw Error("Poll not ready " + timers.length);
    // The initial requests start in directory order, 400 ms apart.
    next = timers.splice(revision ? timers.length - 1 : 0, 1)[0];
    revision++;
    offset += 4500;
    const n = { none: 0, one: 1, machine: perMachine }[mode];
    if (n) contentVersion++;
    for (const item of rows[0].slice(0, n)) {
      item.taskRevision++;
      if (item.canArchive) item.title = item.title ? undefined : item.objective + " updated";
      else item.state = item.state === "starting" ? "running" : "starting";
    }
    bodies[0] = snapshot(0);
  }
  function check() {
    if (timers.length !== ids.length || reads[0] !== revision + 1 || reads.slice(1).some(n => n !== 1))
      throw Error("Unexpected poll " + JSON.stringify({ reads, revision, timers: timers.length }));
    const cards = document.querySelectorAll(".workspace-overview li.overview-task");
    const side = document.querySelectorAll(".overview-side-tasks .task-link");
    if (cards.length !== count || side.length !== count) throw Error("Row counts " + [cards.length, side.length]);
    for (let i = 0; i < perMachine; i++) {
      const row = rows[0][i];
      const card = cards[i * ids.length];
      const title = row.title ?? row.objective;
      if (card.querySelector(".overview-task-state").dataset.state !== row.state ||
          card.querySelector(".overview-task-title").textContent !== title ||
          side[i].querySelector(".task-link-title").textContent !== title) throw Error("Stale row " + i);
      // A one-row poll changes only the state. An unchanged title cannot prove the sidebar caught up.
      if ((row.state === "starting" || row.state === "running") &&
          !side[i].querySelector(".task-status-dot")?.classList.contains(row.state)) {
        throw Error("Stale sidebar status " + i + ": expected " + row.state);
      }
    }
  }
  const input = mobile ? ".overview-search input" : 'input[placeholder="筛选最近任务"]';
  const action = mobile ? ".overview-search-filters" : '[role="menuitem"]';
  let armed, pending;
  function trigger(event) {
    if (!armed || event.type !== armed.type || !event.isTrusted) return;
    const { id, type, poll } = armed;
    armed = null;
    performance.mark("start-" + id);
    if (poll) next();
    pending = new Promise((resolve, reject) => {
      const keyboard = type === "keydown";
      const observer = new MutationObserver(inspect);
      let raf, frames = 0;
      function inspect() {
        const el = document.querySelector(keyboard ? input : action);
        if (el && (!keyboard || el.value === "t") &&
            el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
          performance.mark("ready-" + id);
          observer.disconnect();
          removeEventListener("input", inspect, true);
          cancelAnimationFrame(raf);
          resolve();
        }
      }
      function tick() {
        if (++frames > 90) return reject(Error("No feedback " + id));
        raf = requestAnimationFrame(tick);
        inspect();
      }
      raf = requestAnimationFrame(tick);
      if (keyboard) addEventListener("input", inspect, true);
      else observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["style","hidden","data-open"] });
    });
  }
  for (const type of ["keydown", "pointerdown"]) addEventListener(type, trigger, true);
  window.bench = {
    prepare, check, input, action,
    ready: () => timers.length === ids.length,
    // Current builds fold long projects; measure every sidebar row, as the archived builds do.
    showAll() {
      for (const button of document.querySelectorAll('.group-show-all[aria-expanded="false"]')) button.click();
      return document.querySelectorAll(".overview-side-tasks .task-link").length === count;
    },
    async refresh() {
      next();
      for (let i = 0; i < 5; i++) await frame();
    },
    arm(id) {
      const poll = !id.startsWith("inputIdle");
      if (poll) prepare("one");
      armed = { id, type: id.startsWith("input") ? "keydown" : "pointerdown", poll };
      pending = null;
    },
    async finish() {
      if (!pending) throw Error("No trusted input");
      await pending;
      for (let i = 0; i < 4; i++) await frame();
      check();
    },
  };
}
