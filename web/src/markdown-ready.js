import { flushSync } from "react-dom";

let component = null;
let request = null;
let failed = false;
let frame = null;
const pending = new Map();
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

function schedule() {
  if (component && pending.size && frame === null) frame = requestAnimationFrame(upgrade);
}

function pointerDown(event) {
  if (event.isPrimary && event.button === 0 && event.target instanceof Element &&
      event.target.closest(".message-markdown, .workspace-scroll")) pointers.add(event.pointerId);
}
function pointerEnd(event) {
  pointers.delete(event.pointerId);
  schedule();
}
function blur() {
  pointers.clear();
  schedule();
}

function listen() {
  document.addEventListener("selectionchange", schedule);
  document.addEventListener("focusin", schedule);
  document.addEventListener("focusout", schedule);
  document.addEventListener("pointerdown", pointerDown, true);
  document.addEventListener("pointerup", pointerEnd, true);
  document.addEventListener("pointercancel", pointerEnd, true);
  document.addEventListener("windrose:selection-release", schedule);
  window.addEventListener("blur", blur);
}
function unlisten() {
  document.removeEventListener("selectionchange", schedule);
  document.removeEventListener("focusin", schedule);
  document.removeEventListener("focusout", schedule);
  document.removeEventListener("pointerdown", pointerDown, true);
  document.removeEventListener("pointerup", pointerEnd, true);
  document.removeEventListener("pointercancel", pointerEnd, true);
  document.removeEventListener("windrose:selection-release", schedule);
  window.removeEventListener("blur", blur);
  pointers.clear();
  if (frame !== null) cancelAnimationFrame(frame);
  frame = null;
}

// A compact open usually has only a few loaded rows. A full detail may
// expose hundreds at once. Keep a single layout read phase before the swap.
const batchSize = 12;
function visibleFirst(entries) {
  const visible = [], remaining = [];
  for (const entry of entries) {
    const rect = entry[0].getBoundingClientRect();
    (rect.height && rect.bottom > 0 && rect.top < window.innerHeight ? visible : remaining).push(entry);
    if (visible.length === batchSize) return visible;
  }
  return visible.concat(remaining.slice(0, batchSize - visible.length));
}

function upgrade() {
  frame = null;
  if (pointers.size) return;
  const ready = [];
  for (const [element, receive] of pending) {
    if (!element.isConnected) pending.delete(element);
    else if (!protectedBySelection(element)) ready.push([element, receive]);
  }

  if (ready.length) {
    // Keep reading's pre-change snapshot and the visual update in the same
    // task. A pointer event cannot start a new selection between the two.
    const batch = ready.length > batchSize ? visibleFirst(ready) : ready;
    flushSync(() => {
      for (const [element, receive] of batch) {
        pending.delete(element);
        element.dispatchEvent(new CustomEvent("windrose:before-markdown", { bubbles: true }));
        receive(component);
      }
    });
    if (ready.length > batch.length) schedule();
  }
  if (!pending.size) unlisten();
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
    pending.delete(element);
    if (!pending.size) unlisten();
  };
}
