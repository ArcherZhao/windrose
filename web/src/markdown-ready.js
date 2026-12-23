import { flushSync } from "react-dom";

let component = null;
let request = null;
let failed = false;
let frame = null;
const pending = new Map();
const visible = new Set();
const offscreen = new Set();
const protectedEntries = new Map();
let visibilityObserver;
const pointers = new Set();

// A result selection has stricter rules than native copy. Check every native
// range, even when the selection store does not expose a quote operation.
function protectedBySelection(element) {
  const result = element.dataset.renderedResult;
  const active = document.activeElement;
  const toolbar = active?.closest("[data-selection-result]");
  // The result's export trigger can temporarily retain a selection as well.
  // Only hold it if a toolbar still owns that result's actual selection.
  if (result && (toolbar?.dataset.selectionResult === result ||
      active?.dataset.quoteResult === result && document.querySelector(".result-selection-toolbar")?.dataset.selectionResult === result)) return true;
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed) return false;
  for (let i = 0; i < selection.rangeCount; i++) {
    if (selection.getRangeAt(i).intersectsNode(element)) return true;
  }
  return false;
}

const batchSize = 12;
function schedule() {
  const hasReady = visible.size || offscreen.size ||
    pending.size <= batchSize && pending.size > protectedEntries.size;
  if (component && !pointers.size && hasReady && frame === null) {
    frame = requestAnimationFrame(upgrade);
  }
}

function pointerDown(event) {
  if (event.isPrimary && event.button === 0 && event.target instanceof Element &&
      event.target.closest(".message-markdown, .workspace-scroll")) pointers.add(event.pointerId);
}
function pointerEnd(event) {
  pointers.delete(event.pointerId);
  if (!pointers.size) resumeProtected();
}
function resumeProtected() {
  for (const [element, isVisible] of protectedEntries) (isVisible ? visible : offscreen).add(element);
  protectedEntries.clear();
  schedule();
}

function blur() {
  pointers.clear();
  resumeProtected();
}

function listen() {
  visibilityObserver = new IntersectionObserver((entries, observer) => {
    if (visibilityObserver !== observer) return;
    classify(entries);
    schedule();
  });
  document.addEventListener("selectionchange", resumeProtected);
  document.addEventListener("focusin", resumeProtected);
  document.addEventListener("focusout", resumeProtected);
  document.addEventListener("pointerdown", pointerDown, true);
  document.addEventListener("pointerup", pointerEnd, true);
  document.addEventListener("pointercancel", pointerEnd, true);
  document.addEventListener("windrose:selection-release", resumeProtected);
  window.addEventListener("blur", blur);
}
function unlisten() {
  visibilityObserver?.disconnect();
  visibilityObserver = undefined;
  visible.clear();
  offscreen.clear();
  protectedEntries.clear();
  document.removeEventListener("selectionchange", resumeProtected);
  document.removeEventListener("focusin", resumeProtected);
  document.removeEventListener("focusout", resumeProtected);
  document.removeEventListener("pointerdown", pointerDown, true);
  document.removeEventListener("pointerup", pointerEnd, true);
  document.removeEventListener("pointercancel", pointerEnd, true);
  document.removeEventListener("windrose:selection-release", resumeProtected);
  window.removeEventListener("blur", blur);
  pointers.clear();
  if (frame !== null) cancelAnimationFrame(frame);
  frame = null;
}

// Keep one shared visibility observation while fallback elements are mounted.
// Each frame consumes only the ready prefix instead of scanning all remaining messages.
function classify(entries) {
  for (const entry of entries) {
    const element = entry.target;
    if (!pending.has(element)) continue;
    const isVisible = entry.isIntersecting;
    if (protectedEntries.has(element)) protectedEntries.set(element, isVisible);
    else {
      (isVisible ? offscreen : visible).delete(element);
      (isVisible ? visible : offscreen).add(element);
    }
  }
}

function remove(element) {
  pending.delete(element);
  visible.delete(element);
  offscreen.delete(element);
  protectedEntries.delete(element);
  visibilityObserver?.unobserve(element);
}

function nextBatch() {
  // A small queue fits in one frame, even before its first visibility delivery.
  if (pending.size <= batchSize) {
    for (const element of pending.keys()) {
      if (!protectedEntries.has(element) && !visible.has(element)) offscreen.add(element);
    }
  }
  const batch = [];
  for (const queue of [visible, offscreen]) {
    for (const element of queue) {
      queue.delete(element);
      if (!element.isConnected) remove(element);
      else if (protectedBySelection(element)) protectedEntries.set(element, queue === visible);
      else batch.push([element, pending.get(element)]);
      if (batch.length === batchSize) return batch;
    }
  }
  return batch;
}

function upgrade() {
  frame = null;
  if (pointers.size) return;
  // Include any intersection changes queued since the last callback.
  classify(visibilityObserver.takeRecords());
  const batch = nextBatch();
  if (batch.length) {
    // Keep reading's pre-change snapshot and the visual update in the same
    // task. A pointer event cannot start a new selection between the two.
    flushSync(() => {
      for (const [element, receive] of batch) {
        if (pending.get(element) !== receive) continue;
        remove(element);
        element.dispatchEvent(new CustomEvent("windrose:before-markdown", { bubbles: true }));
        receive(component);
      }
    });
  }
  if (pending.size) schedule();
  else unlisten();
}

export function getMarkdownComponent() {
  return component;
}

// Entries are mounted fallback elements only and are removed on unmount.
// Loading success or failure is page-wide, but no message content is cached here.
export function subscribeMarkdownReady(element, receive) {
  if (failed) return () => {};
  if (!pending.size) listen();
  pending.set(element, receive);
  visibilityObserver.observe(element);
  if (!request) {
    request = import("./dispatch-markdown.jsx").then(module => {
      component = module.default;
      schedule();
    }, () => {
      failed = true;
      pending.clear();
      unlisten();
    });
  }
  schedule();
  return () => {
    if (pending.get(element) !== receive) return;
    remove(element);
    if (!pending.size) unlisten();
  };
}
