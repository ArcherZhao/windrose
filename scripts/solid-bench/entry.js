import { mount } from "bench-ui";
import { createReplay } from "./replay.js";

const params = new URLSearchParams(location.search);
const replay = createReplay(Number(params.get("n") ?? 100), params.get("reuse") === "1");
const root = document.querySelector("#root");
const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
let snapshot = replay.reset();
let opened;
const update = mount(root, snapshot, {
  archive(key) { update(snapshot = replay.archive(key), false); },
  pin(key) { update(snapshot = replay.pin(key), false); },
  open(key) { opened = key; },
});
const apply = (mode, sync = true) => update(snapshot = mode === "reset" ? replay.reset() : replay.next(mode), sync);
function check() {
  const rows = root.querySelectorAll("li.overview-task");
  if (rows.length !== snapshot.rows.length) throw Error("Row count mismatch: " + rows.length);
  rows.forEach((el, i) => {
    const row = snapshot.rows[i];
    const state = el.querySelector(".overview-task-state")?.dataset.state;
    if (el.dataset.key !== row.key || (!row.staleAt && state !== row.item.state)) {
      throw Error(JSON.stringify([i, el.dataset.key, row.key, state, row.item.state]));
    }
  });
  return { count: rows.length, first: rows[0]?.dataset.key, time: rows[0]?.querySelector("time")?.textContent, opened };
}

// Include replay and scheduling in a real browser event. Mark visibility as soon
// as possible, including menu changes occurring inside another rAF callback.
let armed, pending;
function trigger(event) {
  if (!armed || event.type !== armed.type) return;
  const { id, type } = armed;
  armed = null;
  performance.mark("start-" + id);
  apply("one", false);
  pending = new Promise((resolve, reject) => {
    let frames = 0;
    const observer = new MutationObserver(inspect);
    function done() {
      observer.disconnect();
      removeEventListener("input", inspect, true);
      cancelAnimationFrame(raf);
    }
    function inspect() {
      const target = document.querySelector(type === "keydown" ? "#filter" : '[role="menuitem"]');
      if (target && (type !== "keydown" || target.value === "t") &&
          target.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
        performance.mark("ready-" + id);
        done();
        resolve();
      }
    }
    function tick() {
      if (++frames > 60) {
        done();
        reject(Error("No visible change for " + id));
        return;
      }
      raf = requestAnimationFrame(tick);
      inspect();
    }
    let raf = requestAnimationFrame(tick);
    if (type === "keydown") addEventListener("input", inspect, true);
    else observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["style","hidden","data-open"] });
  });
}
for (const type of ["keydown", "pointerdown"]) addEventListener(type, trigger, true);

window.bench = {
  check, apply, frame,
  arm(id) {
    const filter = document.querySelector("#filter");
    if (id.startsWith("input")) {
      if (filter.value) throw Error("Input not cleared");
      filter.focus({ preventScroll: true });
    } else if (document.querySelector('[role="menuitem"]')) throw Error("Menu not closed");
    armed = { id, type: id.startsWith("input") ? "keydown" : "pointerdown" };
    pending = null;
  },
  async finish() {
    if (!pending) throw Error("Missing trusted input");
    await pending;
    await frame();
    await frame();
    check();
  },
  async micro(mode, warm, samples, batch) {
    apply("reset");
    const results = [];
    for (let i = -warm; i < samples; i++) {
      await frame();
      const start = performance.now();
      for (let j = 0; j < batch; j++) apply(mode);
      const ms = (performance.now() - start) / batch;
      check();
      if (i >= 0) results.push(ms);
    }
    return results;
  },
  async diagnose() {
    const records = [];
    for (const mode of ["none", "one", "all"]) {
      const observer = new MutationObserver(() => {});
      observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true });
      apply(mode);
      const changes = observer.takeRecords();
      observer.disconnect();
      const touched = new Set(changes.map(({ target }) =>
        (target.nodeType === 1 ? target : target.parentElement)?.closest("li.overview-task")?.dataset.key).filter(Boolean));
      records.push({ mode, mutations: changes.length, touched: touched.size });
      check();
      await frame();
    }
    return records;
  },
};
performance.mark("mounted");
