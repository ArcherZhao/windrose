import React, { useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import X from "lucide-react/icons/x";
import { matchesShortcut, shortcuts } from "./keyboard-shortcuts.js";
import { ResizeHandle } from "./resize-handle.jsx";
import { closeExtra, closePanel, currentTab, emptyPanel, openExtra, openPanel } from "./side-panel-state.js";
import "./side-panel.css";

const minWidth = 320;
const minConversation = 480;

/**
 * Which view the right panel shows. A wide page docks the panel and keeps its state here.
 * A narrow page shows it in a drawer whose only history entry says that it is open.
 * `toggleRef` belongs to the caller: a ref in the returned object would stop React Compiler there.
 */
export function useSidePanel({ reading, scope, visible, graph, projectTabs, groupOf, group, toggleRef }) {
  const [states, setStates] = useState(() => new Map());
  const [scrolls] = useState(() => new Map());
  // Closing the graph anywhere stops it from opening by itself until it is opened again.
  const [automatic, setAutomatic] = useState(true);
  const trigger = useRef(null);
  const focusRequest = useRef(null);
  const [, requestFocus] = useState(0);
  const saved = states.get(scope) ?? emptyPanel;
  // The delivery evidence closes when another session is read. Its own group is looked up each time,
  // since it changes once a new session gets its id. Without a group the task is still loading.
  const expired = saved.extra?.kind === "evidence" && groupOf(saved.extra.id) !== group;
  const state = expired ? closeExtra(saved) : saved;
  if (expired && group) setStates(new Map(states).set(scope, state));
  const drawer = reading.layer?.kind === "panel";
  // A live reminder can disappear while its graph is in the drawer. Only the user leaves that view.
  const graphTab = graph.exists && (graph.visible || drawer && state.tab === "graph");
  const tabs = visible ? [...(graphTab ? ["graph"] : []), ...projectTabs, ...(state.extra ? ["extra"] : [])] : [];
  const docked = !drawer && reading.wide && (state.open ?? (automatic && graph.visible));
  const tab = drawer || docked ? currentTab(state, tabs) : null;

  function update(next) {
    setStates(current => new Map(current).set(scope, next));
  }
  function focus(target) {
    focusRequest.current = target;
    requestFocus(value => value + 1);
  }
  function show(next, element) {
    if (!tab) trigger.current = element ?? null;
    if (next.tab === "graph") setAutomatic(true);
    // A drawer that opens on a narrow page must not leave a docked panel behind.
    update(reading.wide ? next : { ...next, open: state.open });
    if (!reading.wide && !drawer) reading.showLayer("panel", element);
    focus("tab");
  }
  function hide(next) {
    update(drawer ? { ...next, open: state.open } : next);
    if (drawer) return history.back();
    if (tab === "graph") setAutomatic(false);
    focus("trigger");
  }

  useLayoutEffect(() => {
    const target = focusRequest.current;
    focusRequest.current = null;
    if (target === "tab") document.querySelector(".side-panel [role=tab][aria-selected=true]")?.focus({ preventScroll: true });
    if (target === "trigger") {
      const element = trigger.current?.getClientRects().length ? trigger.current : toggleRef.current;
      element?.focus({ preventScroll: true });
    }
  });

  return {
    tab, tabs, drawer, scrollKey: name => `${scope}\n${name}`, scrolls,
    extra: state.extra ?? null,
    toggle: element => tab ? hide(closePanel(state)) : show(openPanel(state, currentTab(state, tabs)), element),
    select(name) {
      // Choosing a tab keeps a docked panel open after the graph that opened it is gone.
      update(drawer ? { ...state, tab: name } : openPanel(state, name));
      focus("tab");
    },
    openExtra: (extra, element) => show(openExtra(state, extra, tab), element),
    closeExtra() {
      const next = closeExtra(state);
      if (tab === "extra" && !state.back) hide(next);
      else { update(next); focus("tab"); }
    },
    // Follows links inside the temporary view; the tab to return to stays the same.
    replaceExtra: extra => update({ ...state, extra }),
    close: () => hide(closePanel(state)),
  };
}

function PanelResize({ mainRef }) {
  const [area, setArea] = useState(960);
  useLayoutEffect(() => {
    const main = mainRef.current;
    const shell = main?.parentElement;
    if (!shell) return;
    const measure = () => setArea(shell.getBoundingClientRect().right - main.getBoundingClientRect().left);
    const observer = new ResizeObserver(measure);
    observer.observe(shell);
    observer.observe(main);
    measure();
    return () => observer.disconnect();
  }, []);
  return <ResizeHandle className="side-panel-resize" storageKey="windrose.panel.width" defaultWidth={420}
    min={minWidth} max={2000} limit={Math.max(minWidth, Math.floor(Math.min(area * .55, area - minConversation)))}
    edge="left" label="调整右侧栏宽度" controls="side-panel"
    onWidth={width => mainRef.current?.parentElement.style.setProperty("--panel-width", `${width}px`)} />;
}

// Views load and lay out their content after mounting. The saved position is applied once they are tall enough, unless the user scrolls first.
function PanelBody({ scrolls, scrollKey, bodyRef, children }) {
  const element = useRef(null);
  useLayoutEffect(() => {
    const body = element.current;
    const target = scrolls.get(scrollKey) ?? 0;
    let restoring = target > 0;
    const restore = () => {
      if (!restoring) return;
      body.scrollTop = target;
      restoring = Math.abs(body.scrollTop - target) >= 1;
    };
    const stop = () => { restoring = false; };
    const observer = new ResizeObserver(restore);
    observer.observe(body.firstElementChild);
    const events = ["wheel", "pointerdown", "touchstart", "keydown"];
    events.forEach(name => body.addEventListener(name, stop, { passive: true }));
    restore();
    return () => {
      observer.disconnect();
      events.forEach(name => body.removeEventListener(name, stop));
      if (!restoring) scrolls.set(scrollKey, body.scrollTop);
    };
  }, []);
  return <div id="side-panel-body" className="side-panel-body" role="tabpanel" aria-labelledby="side-panel-tab-current"
    ref={node => { element.current = node; if (bodyRef) bodyRef.current = node; }}>
    <div>{children}</div>
  </div>;
}

export function SidePanel({ panel, labels, viewKey, bodyRef, mainRef, children }) {
  const { tab, tabs, drawer } = panel;
  const closeByKey = useEffectEvent(event => {
    if (event.defaultPrevented || event.isComposing || event.target.closest("input,textarea,select,[contenteditable=true]") ||
      !matchesShortcut(event, shortcuts.close, { allowExtraModifiers: true })) return;
    event.preventDefault();
    event.stopPropagation();
    panel.close();
  });
  function moveTab(event) {
    if (event.key === "Delete" && tab === "extra") {
      event.preventDefault();
      return panel.closeExtra();
    }
    const index = tabs.indexOf(tab);
    const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    panel.select(tabs[(next + tabs.length) % tabs.length]);
  }
  return <aside id="side-panel" className="side-panel" aria-label={labels[tab]} onKeyDown={event => closeByKey(event.nativeEvent)}>
    {!drawer && <PanelResize mainRef={mainRef} />}
    <header className="side-panel-header">
      <div className="side-panel-tabs" role="tablist" aria-label="右侧栏内容">
        {tabs.map(name => <span key={name} role="presentation" className="side-panel-tab" data-selected={name === tab || undefined}>
          <button type="button" role="tab" id={name === tab ? "side-panel-tab-current" : undefined} aria-selected={name === tab}
            aria-controls={name === tab ? "side-panel-body" : undefined} tabIndex={name === tab ? 0 : -1} title={labels[name]}
            onClick={() => panel.select(name)} onKeyDown={moveTab}>{labels[name]}</button>
          {name === "extra" && <button type="button" className="side-panel-tab-close" aria-label={`关闭${labels.extra}`}
            onClick={() => panel.closeExtra()}><X size={13} aria-hidden="true" /></button>}
        </span>)}
      </div>
      <button type="button" className="quiet side-panel-close" aria-label="关闭右侧栏" onClick={() => panel.close()}>
        <X size={16} aria-hidden="true" /></button>
    </header>
    <PanelBody key={viewKey} scrolls={panel.scrolls} scrollKey={panel.scrollKey(viewKey)} bodyRef={bodyRef}>{children}</PanelBody>
  </aside>;
}
