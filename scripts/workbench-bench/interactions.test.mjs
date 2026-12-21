import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createContext, runInContext } from "node:vm";
import { install } from "./page.mjs";
import { interact } from "./interactions.mjs";

test("idle input leaves the poll pending and only concurrent input advances it", async () => {
  const listeners = new Map();
  const input = { value: "", checkVisibility: () => true };
  const marks = [];
  let snapshot;
  let reads = 0;
  const rows = () => [...snapshot.sections.active.items, ...snapshot.sections.delivered.items];
  const document = {
    querySelector: () => input,
    querySelectorAll: selector => rows().map(row => ({
      querySelector: selector => selector === ".overview-task-state"
        ? { dataset: { state: row.state } }
        : selector === ".task-status-dot"
          ? { classList: { contains: state => state === row.state } }
          : { textContent: row.title ?? row.objective },
    })),
  };
  const window = { setTimeout };
  const sandbox = createContext({
    window, document, URL, Response, location: { href: "https://workbench.test/" },
    Date: class extends Date { static now() { return 1000; } },
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener: (type, listener) => listeners.get(type)?.delete(listener),
    performance: { mark: name => marks.push(name) },
    MutationObserver: class { disconnect() {} },
    requestAnimationFrame: setImmediate,
    cancelAnimationFrame: clearImmediate,
  });
  runInContext(`(${install.toString()})({ count: 50, mobile: false })`, sandbox);
  async function poll() {
    reads++;
    snapshot = await (await window.fetch("/w/machine0/api/overview")).json();
    window.setTimeout(poll, 4500);
  }
  await poll();
  async function type(id) {
    input.value = "";
    window.bench.arm(id);
    for (const listener of listeners.get("keydown")) listener({ type: "keydown", isTrusted: true });
    input.value = "t";
    for (const listener of listeners.get("input")) listener();
    await window.bench.finish();
  }
  await type("inputIdle0");
  assert.equal(reads, 1);
  assert.equal(runInContext("Date.now()", sandbox), 1000);
  await type("inputPoll0");
  assert.equal(reads, 2);
  assert.equal(snapshot.sections.active.items[0].state, "running");
  assert.equal(runInContext("Date.now()", sandbox), 5500);
  await type("inputIdle1");
  assert.equal(reads, 2);
  assert.equal(runInContext("Date.now()", sandbox), 5500);
  assert.deepEqual(marks, [
    "start-inputIdle0", "ready-inputIdle0", "start-inputPoll0", "ready-inputPoll0",
    "start-inputIdle1", "ready-inputIdle1",
  ]);
});

// Model browser IO at the page/CDP boundary. The real driver and trace
// extractor still execute, so dropped samples or mixed warmups fail the test.
function fakePage() {
  const operations = [];
  let id, actionOpen = false, client, events, ts = 0;
  const inputNode = {};
  const document = { activeElement: null, querySelector: () => inputNode };
  const window = {
    bench: {
      input: "input", action: "action",
      arm(name) { id = name; operations.push(["arm", id]); },
      finish() { assert.equal(id, undefined); },
    },
  };
  const context = createContext({
    document, window,
    requestAnimationFrame(callback) { operations.push(["raf"]); callback(); },
    setTimeout(callback, delay) { operations.push(["delay", delay]); callback(); },
  });
  function dispatch(type) {
    if (id === undefined) return;
    operations.push(["dispatch", id]);
    ts += 10000;
    events?.push(
      { name: "EventTiming", ph: "b", ts, pid: 1, args: { data: { type, duration: 1 } } },
      { name: "start-" + id, ts: ts + 1, pid: 1 },
      { name: "ready-" + id, ts: ts + 2, pid: 1 },
      { name: "AnimationFrame", ph: "b", ts: ts + 3, pid: 1, id2: { local: ts }, args: { id: ts } },
      { name: "AnimationFrame", ph: "e", ts: ts + 4, pid: 1, id2: { local: ts } },
      { name: "AnimationFrame::Presentation", ts: ts + 1000, pid: 1, args: { id: ts } },
    );
    id = undefined;
  }
  function toggle() {
    actionOpen = !actionOpen;
    if (actionOpen) dispatch("pointerdown");
    else {
      operations.push(["close"]);
      events?.push({ name: "EventDispatch", ts: ts + 3000, dur: 500, pid: 1, args: { data: { type: "click" } } });
    }
  }
  const locators = {
    input: {
      async focus() { document.activeElement = inputNode; },
      async fill(value) { assert.equal(value, ""); operations.push(["clear"]); },
    },
    action: {
      first() { return this; },
      async isVisible() { return actionOpen; },
      async waitFor({ state }) { assert.equal(state, "hidden"); assert.equal(actionOpen, false); },
    },
    button: {
      first() { return this; },
      async hover() {},
      async tap() { toggle(); },
      async click() { toggle(); },
    },
  };
  return {
    operations,
    async evaluate(callback, arg) {
      context.arg = arg;
      return await runInContext(`(${callback.toString()})(arg)`, context);
    },
    locator: selector => locators[selector] ?? locators.button,
    keyboard: {
      async press(key) {
        if (key === "t") dispatch("keydown");
        else { assert.equal(key, "Escape"); toggle(); }
      },
    },
    context() {
      return {
        async newCDPSession() {
          client = new EventEmitter();
          client.send = async command => {
            if (command === "Tracing.start") events = [];
            else {
              assert.equal(command, "Tracing.end");
              client.emit("Tracing.dataCollected", { value: events });
              client.emit("Tracing.tracingComplete", { dataLossOccurred: false });
              events = undefined;
            }
          };
          client.detach = async () => {};
          return client;
        },
      };
    },
  };
}

for (const [round, mobile] of [[0, false], [1, true]]) {
  test(`round ${round} records independent input phases and continuous operations`, async () => {
    const page = fakePage();
    const samples = await interact(page, mobile, { size: 16, warm: 4, round });
    const modes = round === 0 ? ["inputIdle", "inputPoll"] : ["inputPoll", "inputIdle"];
    const expected = modes.flatMap(mode => Array.from({ length: 16 }, (_, i) => mode + i));
    expected.push(...Array.from({ length: 16 }, (_, i) => ["inputChain" + i, "open" + i]).flat());
    assert.deepEqual(samples.map(sample => sample.id), expected);
    for (const sample of samples) {
      if (mobile && sample.id.startsWith("inputChain")) {
        assert.equal(sample.closeDispatch, 0.5);
        assert.equal(sample.closeToKey, 7);
        assert.equal(sample.closeToPresent, 8);
      } else assert.equal(sample.closeToPresent, undefined);
    }
    for (const mode of modes) {
      const series = samples.filter(sample => sample.id.startsWith(mode));
      assert.deepEqual(series.map(sample => sample.delayMs).sort((a, b) => a - b), Array.from({ length: 16 }, (_, i) => i));
      // Every independent input is scheduled after two frames and the exact
      // requested delay, including the discarded warmup operations.
      const armed = page.operations.map((operation, index) => [operation, index])
        .filter(([operation]) => operation[0] === "arm" && operation[1].startsWith(mode));
      assert.equal(armed.length, 20);
      for (const [[, id], index] of armed) {
        const delay = (Number(id.slice(mode.length)) * 7) % 16;
        assert.deepEqual(page.operations.slice(index + 1, index + (delay ? 5 : 4)),
          [["raf"], ["raf"], ...(delay ? [["delay", delay]] : []), ["dispatch", id]]);
      }
    }
    const chainInput = page.operations.findIndex(operation => operation[1] === "inputChain1");
    assert.deepEqual(page.operations[chainInput - 1], ["close"]);
    assert.deepEqual(page.operations[chainInput + 1], ["dispatch", "inputChain1"]);
  });
}

test("input supplement omits continuous operations and preserves independent samples", async () => {
  const page = fakePage();
  const samples = await interact(page, false, { size: 16, warm: 4, round: 1, input: true });
  assert.deepEqual(samples.map(sample => sample.id), ["inputPoll", "inputIdle"].flatMap(mode =>
    Array.from({ length: 16 }, (_, i) => mode + i)));
  assert(!page.operations.some(operation => operation[0] === "close"));
  assert.equal(page.operations.filter(operation => operation[0] === "arm").length, 40);
});
