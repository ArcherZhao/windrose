import React, { useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { cardAtReadingTop, readingPartAt, restoredReadingRect } from "./reading-position.js";

const paragraph = "p:not(.sr-only),li,pre,h1,h2,h3,h4,blockquote,.instruction,.result";
const controls = "button,a,summary";
function expandAncestors(element, viewport) {
  for (let parent = element.parentElement; parent && parent !== viewport; parent = parent.parentElement) {
    if (parent.tagName === "DETAILS" && !parent.querySelector(":scope > summary")?.contains(element)) parent.open = true;
  }
}

function focus(element) {
  if (!element?.getClientRects().length) return false;
  if (!element.matches("button,a,input,textarea,select,summary,[tabindex]")) element.tabIndex = -1;
  element.focus({ preventScroll: true });
  return document.activeElement === element;
}

function snapshot(viewport, selectedId, rail, trigger) {
  const top = viewport.getBoundingClientRect().top;
  const card = cardAtReadingTop(viewport.querySelectorAll("article[data-assignment]"), top);
  const part = card && readingPartAt(card, top);
  const blocks = part ? [] : [...card?.querySelectorAll(paragraph) ?? []];
  const index = blocks.findIndex(element => element.getBoundingClientRect().bottom > top);
  const anchor = blocks[index] ?? card;
  const owner = trigger?.closest("article[data-assignment]");
  return {
    selectedId, id: card?.id, index, ...(part ? { part } : {}), cardOffset: card && card.getBoundingClientRect().top - top, offset: anchor && anchor.getBoundingClientRect().top - top,
    bottom: viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 4,
    railTop: rail?.scrollTop, focusId: trigger?.id || undefined, owner: owner?.id,
    railExpanded: rail && [...rail.querySelectorAll("details[open][id]")].map(element => element.id),
    control: owner && [...owner.querySelectorAll(controls)].indexOf(trigger),
    branches: [...viewport.querySelectorAll("[data-expanded-branches]")].map(element => element.dataset.expandedBranches),
    followups: [...viewport.querySelectorAll("details[id^='followup-work-']")].map(details => [details.id, details.open]),
    expanded: [...viewport.querySelectorAll("details[open]:not([id^='followup-work-'])")].flatMap(details => {
      const article = details.closest("article[data-assignment]");
      return article ? [[article.id, [...article.querySelectorAll("details")].indexOf(details)]] : [];
    }),
  };
}

function restoreDetails(viewport, saved) {
  for (const [id, index] of saved.expanded) {
    const card = document.getElementById(id);
    const details = card?.querySelectorAll("details")[index];
    if (details && viewport.contains(details)) details.open = true;
  }
}

function restoreFollowup(viewport, pending, details) {
  if (!pending.has(details?.id) || !viewport.contains(details)) return;
  details.open = pending.get(details.id);
  pending.delete(details.id);
}

function restoreAddedFollowups(viewport, pending, mutations) {
  if (!pending.size) return;
  for (const mutation of mutations) for (const node of mutation.addedNodes) {
    if (node.nodeType !== Node.ELEMENT_NODE || !viewport.contains(node)) continue;
    restoreFollowup(viewport, pending, node);
    for (const details of node.querySelectorAll("details[id^='followup-work-']")) restoreFollowup(viewport, pending, details);
    if (!pending.size) return;
  }
}

function restoreRailDetails(rail, saved) {
  if (!rail || !saved.railExpanded) return;
  const expanded = new Set(saved.railExpanded);
  for (const details of rail.querySelectorAll("details[id]")) details.open = expanded.has(details.id);
}

function restoreFocus(viewport, rail, saved, fallback) {
  const owner = document.getElementById(saved.owner);
  const element = saved.focusId ? document.getElementById(saved.focusId) : owner?.querySelectorAll(controls)[saved.control];
  if (element) {
    if (viewport.contains(element)) expandAncestors(element, viewport);
    else if (rail?.contains(element)) expandAncestors(element, rail);
    if (focus(element)) return;
  }
  if (!focus(owner)) focus(fallback);
}

// Moving focus along the session tabs or pressing one (a long press opens its
// details; a click starts its own navigation) is not taking over the reading position.
const tabKeys = new Set(["ArrowLeft", "ArrowRight", "Home", "End"]);
function movesAlongTabs(event) {
  if (!event?.target.closest?.("[role=tablist]")) return false;
  return event.type === "keydown" ? tabKeys.has(event.key) : event.type === "pointerdown" || event.type === "touchstart";
}

function focusedFeedbackTarget(viewport) {
  const focused = document.activeElement;
  const target = focused?.closest(".dispatch-approvals, [id^='elicitation-'], .subagent-branch, .dispatch-steer, [id^='assignment-check-']");
  if (!target || !viewport.contains(target)) return null;
  const rect = focused.getBoundingClientRect();
  const bounds = viewport.getBoundingClientRect();
  if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) return null;
  return { feedbackTarget: focused, offset: rect.top - bounds.top };
}

function compensate(viewport, saved, restore = false) {
  if (saved.feedbackTarget) {
    const { feedbackTarget, offset } = saved;
    if (!viewport.contains(feedbackTarget) || document.activeElement !== feedbackTarget) return false;
    viewport.scrollTop += feedbackTarget.getBoundingClientRect().top - viewport.getBoundingClientRect().top - offset;
    return true;
  }
  if (saved.bottom) {
    viewport.scrollTop = viewport.scrollHeight;
    return;
  }
  const card = document.getElementById(saved.id);
  if (!card || !viewport.contains(card)) return;
  if (saved.part) {
    const part = saved.part;
    const rect = restoredReadingRect(card, part, { requireExact: Boolean(part.plain) });
    // The renderer can legitimately omit source text, e.g. a long HTML
    // comment. Keep the exact raw line readable instead of jumping to a
    // different paragraph. Never replay a snapshot from a different version.
    if (!rect && part.plain) {
      const fragment = [...card.querySelectorAll(".message-markdown[data-message-part]")].find(node =>
        node.dataset.messagePart === part.partId && node.dataset.readingVersion === part.version &&
        (node.dataset.renderedResult ?? null) === part.resultId);
      if (fragment && !fragment.querySelector(".message-markdown-fallback")) {
        fragment.dispatchEvent(new Event("windrose:retain-source"));
        return true;
      }
    }
    // A disappeared source coordinate falls back to the same dispatch. A
    // coordinate from a different content version is never used as an offset.
    const top = viewport.getBoundingClientRect().top;
    if (rect) viewport.scrollTop += rect.top - top - saved.part.offset;
    else if (restore) viewport.scrollTop += card.getBoundingClientRect().top - top - Math.max(0, saved.cardOffset ?? 0);
    // A changed live part invalidates the previous coordinate. An ongoing
    // layout compensation must not move the reader to an old card top.
    return Boolean(rect || restore);
  }
  const block = card.querySelectorAll(paragraph)[saved.index];
  const offset = block ? saved.offset : saved.cardOffset ?? saved.offset;
  viewport.scrollTop += (block ?? card).getBoundingClientRect().top - viewport.getBoundingClientRect().top - offset;
}

// Only a URL without an explicit anchor reads the fallback position.
// Recording a successful jump must not re-render the whole task after layout.
function createReadingMemory() {
  const positions = new Map();
  const listeners = new Set();
  return {
    get: scope => positions.get(scope),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    save(scope, position) {
      positions.set(scope, position);
      for (const listener of listeners) listener();
    },
  };
}

function readingTarget(visit, scope, anchor, results, task, assignments, remembered) {
  const local = visit.scope === scope && visit.anchor === anchor;
  const saved = local ? visit.saved : null;
  const layer = local ? visit.layer : null;
  const explicit = anchor.startsWith("result-") ? results.get(anchor.slice(7))?.assignmentId :
    anchor.startsWith("assignment-") ? anchor.slice(11) : null;
  const missing = Boolean(task && (/^(result|assignment)-/.test(anchor) && !assignments.has(explicit)
    || saved?.selectedId && !assignments.has(saved.selectedId)));
  const selectedId = [saved?.selectedId, explicit, remembered?.selectedId].find(id => assignments.has(id)) ??
    (task?.assignments.findLast(item => !item.review) ?? task?.assignments.at(-1))?.assignmentId;
  return { saved, layer, missing, remembered, selectedId };
}

// History stores only locators. Drafts, command payloads and rendered text never leave their owners.
export function useTaskReading({ scope, taskId, task, assignmentsById, results, selectedAnchor, visible,
  workspaceScroll, taskHeading, pushUrl, onRouteChange, onTakeOver, client, workstationContent }) {
  const takeOver = useEffectEvent(onTakeOver);
  const [visit, setVisit] = useState(() => history.state?.taskReading ?? {});
  const [followingVisit, setFollowingVisit] = useState(null);
  const [takenOverVisit, setTakenOverVisit] = useState(null);
  const navigationSerial = useRef(0);
  function visitNumber() { return navigationSerial.current; }
  function changeVisit(next) {
    navigationSerial.current += 1;
    setVisit(next);
  }
  const [memory] = useState(createReadingMemory);
  const fallback = useSyncExternalStore(memory.subscribe, () => !selectedAnchor && memory.get(scope));
  const scrolledTaskId = useRef(null);
  const readingAnchor = useRef(null);
  const applied = useRef(null);
  const pendingFollowups = useRef(new Map());
  function remember(position) {
    memory.save(scope, position);
  }
  function preserve() {
    const viewport = workspaceScroll.current;
    if (!viewport || applied.current?.visit !== visit || scrolledTaskId.current !== taskId) return;
    const feedback = focusedFeedbackTarget(viewport);
    if (!feedback && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 48) return;
    // A short live placeholder may be at the tail while a request holds focus.
    // Keep the focused target in view when the instruction and result grow.
    if (feedback) setFollowingVisit(null);
    readingAnchor.current = { ...(feedback ?? snapshot(viewport)), taskId, visit };
  }
  const [collapsed, setCollapsed] = useState(false);
  const [wide, setWide] = useState(false);
  const main = useRef(null);
  const rail = useRef(null);
  const current = useRef(null);
  // Records inline review heights as already accounted for by an anchor correction.
  const rebaselineReviews = useRef(null);
  const route = useRef(location.href);
  const { saved, layer, missing, remembered, selectedId } =
    readingTarget(visit, scope, selectedAnchor, results, task, assignmentsById, fallback);

  const position = saved || (remembered && remembered.id ? remembered : null);

  useLayoutEffect(() => {
    if (!visible || !main.current) return;
    const element = main.current;
    const shell = element.parentElement;
    const measure = () => setWide(shell.getBoundingClientRect().right - element.getBoundingClientRect().left >= 960);
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(shell);
    measure();
    return () => observer.disconnect();
  }, [visible]);

  function capture(trigger = document.activeElement) {
    const viewport = workspaceScroll.current;
    if (!viewport || !selectedId || !visible) return;
    const position = snapshot(viewport, selectedId, rail.current, trigger);
    remember(position);
    const previous = { scope, anchor: selectedAnchor, back: visit.scope === scope && visit.back, saved: position };
    history.replaceState({ ...history.state, taskReading: previous }, "");
    return position;
  }

  function enter(href, anchor, options = {}) {
    const position = layer ? saved : capture(options.trigger);
    const next = { scope, anchor, back: Boolean(selectedId), target: options.target, layer: options.layer,
      saved: options.layer ? position : undefined };
    if (layer) {
      history.replaceState({ ...history.state, taskReading: next }, "", href);
      client.setLastUrl(href);
      onRouteChange();
    } else {
      if (options.layer) history.pushState(history.state, "", href);
      else pushUrl(href);
      history.replaceState({ ...history.state, taskReading: next }, "");
    }
    route.current = location.href;
    changeVisit(next);
  }

  function sync(event) {
    if (event.type === "hashchange" && route.current === location.href) return false;
    route.current = location.href;
    changeVisit(history.state?.taskReading ?? {});
    return true;
  }

  function showLayer(kind, trigger, id) {
    enter(location.pathname + location.search + location.hash, selectedAnchor, { layer: { kind, id }, trigger });
  }

  useLayoutEffect(() => {
    if (!visible || !taskId) return;
    const previous = history.scrollRestoration;
    history.scrollRestoration = "manual";
    return () => { history.scrollRestoration = previous; };
  }, [visible, taskId]);

  useLayoutEffect(() => {
    const viewport = workspaceScroll.current;
    if (!viewport || !visible) return;
    if (!task) {
      scrolledTaskId.current = null;
      applied.current = null;
      viewport.scrollTo({ top: 0 });
      return;
    }
    const fresh = scrolledTaskId.current !== taskId || applied.current?.visit !== visit || applied.current?.selectedId !== selectedId;
    scrolledTaskId.current = taskId;
    const reading = readingAnchor.current;
    readingAnchor.current = null;
    if (!fresh) {
      if (reading?.taskId === taskId && reading.visit === visit) {
        compensate(viewport, reading);
        rebaselineReviews.current?.();
      }
      return;
    }
    current.current = null;
    pendingFollowups.current.clear();
    const serial = navigationSerial.current;
    const observer = new MutationObserver(locate);
    function locate() {
      if (serial !== navigationSerial.current) return;
      const card = document.getElementById("assignment-" + selectedId);
      if (!card && selectedId) return;
      const target = document.getElementById(selectedAnchor);
      const control = visit.scope === scope && visit.target && document.getElementById(visit.target);
      const anchor = position?.id && document.getElementById(position.id);
      const owner = position?.owner && document.getElementById(position.owner);
      // A body commit does not replace the routing index. Watch only the active
      // visit until its requested content (or an actionable error) is mounted.
      const waiting = node => node?.hasAttribute("data-body-pending");
      const waitingResult = selectedAnchor.startsWith("result-") && card?.querySelector("[data-result-pending]");
      if (!layer && !missing && !control &&
          (position ? waiting(anchor || card) || waiting(owner) : waiting(card) || waitingResult)) return;
      observer.disconnect();
      applied.current = { visit, selectedId };
      if (position && !missing) {
        restoreDetails(viewport, position);
        pendingFollowups.current = new Map(position.followups);
        for (const id of pendingFollowups.current.keys()) {
          restoreFollowup(viewport, pendingFollowups.current, document.getElementById(id));
        }
        restoreRailDetails(rail.current, position);
        if (!layer) restoreFocus(viewport, rail.current, position, card ?? taskHeading.current);
        compensate(viewport, position, true);
        current.current = position;
        // History traversal can issue a native fragment jump after React commits.
        requestAnimationFrame(() => {
          if (current.current !== position) return;
          compensate(viewport, position);
          rebaselineReviews.current?.();
        });
        if (rail.current) rail.current.scrollTop = position.railTop ?? 0;
      } else if (selectedAnchor && card && !missing) {
        const destination = control && card.contains(control) ? control : target && card.contains(target) ? target : card;
        expandAncestors(destination, viewport);
        destination.scrollIntoView({ block: "start" });
        focus(destination);
      } else viewport.scrollTo({ top: viewport.scrollHeight });
      rebaselineReviews.current?.();
      if (selectedId) remember({ selectedId });
      setFollowingVisit(viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 8 ? visit : null);
    }
    function stopWaiting(event) {
      if (movesAlongTabs(event)) return;
      if (serial !== navigationSerial.current || applied.current?.visit === visit) return;
      observer.disconnect();
      applied.current = { visit, selectedId };
      setTakenOverVisit(visit);
    }
    observer.observe(viewport, { subtree: true, childList: true, attributes: true,
      attributeFilter: ["data-body-pending", "data-result-pending"] });
    locate();
    if (applied.current?.visit === visit && applied.current?.selectedId === selectedId) return;
    // The composer is a sibling of the scroller. Typing there also supersedes
    // the pending navigation, even when the click did not move the viewport.
    const events = ["touchstart", "pointerdown", "keydown", "beforeinput"];
    const workspace = main.current ?? viewport;
    events.forEach(name => workspace.addEventListener(name, stopWaiting, { capture: true, passive: true }));
    viewport.addEventListener("wheel", stopWaiting, { passive: true });
    return () => {
      observer.disconnect();
      events.forEach(name => workspace.removeEventListener(name, stopWaiting, true));
      viewport.removeEventListener("wheel", stopWaiting);
    };
  }, [task, selectedId, visit, visible, workstationContent, assignmentsById]);

  useLayoutEffect(() => {
    const viewport = workspaceScroll.current;
    if (!viewport || !visible || !taskId) return;
    function trackBottom() {
      if (applied.current?.visit !== visit) return;
      const atBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 8;
      setFollowingVisit(atBottom ? visit : null);
    }
    viewport.addEventListener("scroll", trackBottom, { passive: true });
    return () => viewport.removeEventListener("scroll", trackBottom);
  }, [visible, taskId, visit, workstationContent]);

  useLayoutEffect(() => {
    const viewport = workspaceScroll.current;
    if (!viewport || !visible || !taskId) return;
    const clearAnchor = () => { current.current = null; readingAnchor.current = null; };
    const cancel = event => {
      if (movesAlongTabs(event)) return;
      clearAnchor();
      // Approval details can arrive after the card itself was located.
      takeOver();
    };
    // Markdown swaps can affect the anchor even when only an earlier card
    // changes height. All fragments in the same commit share one snapshot.
    function beforeMarkdown() {
      if (applied.current?.visit !== visit || readingAnchor.current) return;
      const feedback = focusedFeedbackTarget(viewport);
      if (feedback) setFollowingVisit(null);
      readingAnchor.current = { ...(feedback ?? snapshot(viewport)), taskId, visit };
    }
    viewport.addEventListener("windrose:before-markdown", beforeMarkdown);
    // An inline review can stream above the reading position of the session it
    // belongs to. Shift by its growth only while it lies wholly above the viewport.
    // Created before the anchor observer, so that one then measures no offset; a
    // correction of the anchor (here or on navigation) re-baselines the heights it already accounted for.
    const reviewHeights = new Map();
    const reviews = new ResizeObserver(entries => {
      const top = viewport.getBoundingClientRect().top;
      let shift = 0;
      for (const { target } of entries) {
        const rect = target.getBoundingClientRect();
        const before = reviewHeights.get(target);
        reviewHeights.set(target, rect.height);
        if (before === undefined) continue;
        if (rect.bottom - (rect.height - before) <= top) shift += rect.height - before;
      }
      if (shift && applied.current?.visit === visit) viewport.scrollTop += shift;
    });
    const watch = element => {
      if (reviewHeights.has(element)) return;
      reviewHeights.set(element, undefined);
      reviews.observe(element);
    };
    const reviewsIn = node => node.nodeType !== Node.ELEMENT_NODE ? [] :
      node.matches("article[data-inline-review]") ? [node] : node.querySelectorAll("article[data-inline-review]");
    // Streamed text adds text nodes and inline elements; only scan what was added.
    const watchReviews = mutations => {
      let removed = false;
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) for (const element of reviewsIn(node)) watch(element);
        if (!removed) for (const node of mutation.removedNodes) if (node.nodeType === Node.ELEMENT_NODE) { removed = true; break; }
      }
      if (removed) for (const element of reviewHeights.keys()) if (!element.isConnected) {
        reviews.unobserve(element);
        reviewHeights.delete(element);
      }
    };
    for (const element of viewport.querySelectorAll("article[data-inline-review]")) watch(element);
    rebaselineReviews.current = () => {
      for (const element of reviewHeights.keys()) reviewHeights.set(element, element.getBoundingClientRect().height);
    };
    // Local body subscriptions can commit without re-rendering the page.
    const bodyChanges = new MutationObserver(mutations => {
      watchReviews(mutations);
      if (applied.current?.visit === visit) restoreAddedFollowups(viewport, pendingFollowups.current, mutations);
      const anchor = readingAnchor.current;
      if (!anchor || anchor.taskId !== taskId || anchor.visit !== visit) return;
      readingAnchor.current = null;
      if (applied.current?.visit === visit) {
        compensate(viewport, anchor);
        rebaselineReviews.current();
        // Continue to compensate the new anchor for late code/image layout
        // only when the user has not moved the reading position.
        if (anchor.part || anchor.feedbackTarget) current.current = anchor;
      }
    });
    bodyChanges.observe(viewport, { subtree: true, childList: true });
    const observer = new ResizeObserver(() => {
      if (current.current && compensate(viewport, current.current) === false) current.current = null;
    });
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild);
    observer.observe(viewport);
    const events = ["touchstart", "pointerdown", "keydown", "beforeinput"];
    const workspace = main.current ?? viewport;
    events.forEach(name => workspace.addEventListener(name, cancel, { capture: true, passive: true }));
    viewport.addEventListener("wheel", cancel, { passive: true });
    return () => {
      observer.disconnect();
      reviews.disconnect();
      rebaselineReviews.current = null;
      bodyChanges.disconnect();
      viewport.removeEventListener("windrose:before-markdown", beforeMarkdown);
      events.forEach(name => workspace.removeEventListener(name, cancel, true));
      viewport.removeEventListener("wheel", cancel);
      clearAnchor();
    };
  }, [visible, taskId, workstationContent, visit]);

  return { selectedId, position, missing, preserve, wide, main, rail, layer, collapsed, setCollapsed, capture, enter, sync, showLayer,
    restoring: Boolean(saved && !missing),
    follow: followingVisit === visit, takenOver: takenOverVisit === visit, visitNumber, expandedBranches: saved?.branches ?? remembered?.branches,
    reset: () => changeVisit({}), back: visit.scope === scope && visit.back, visit };
}

export function TaskDrawer({ label, children, onClose }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="task-drawer" aria-label={label} onCancel={event => {
    event.preventDefault();
    if (!event.nativeEvent.isComposing) onClose();
  }} onClick={event => {
    if (event.target === ref.current) onClose();
  }}>{children}</dialog>;
}
