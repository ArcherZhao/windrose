import React, { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Popover } from "@base-ui/react/popover";
import Send from "lucide-react/icons/send";
import { popoverSurfaceClassName } from "./components/ui/dropdown-menu.tsx";
import { ToolIcon } from "./tool-icon.jsx";
import { copyToClipboard, openContextMenu } from "./context-menu.jsx";
import { collaborationActionLabel, collaborationFeedback, groupStatus, stateText } from "./collaboration.js";

const relationLabels = { handoff: "交接自", fork: "分叉自", revision: "修订自", review: "审稿自" };
const hoverDelay = 400;
// Time to cross the gap between a tab and its detail before the detail closes.
const leaveDelay = 200;
const longPress = 500;
const tabId = key => `session-tab-${key}`;
const shortText = text => typeof text === "string" ? text.replace(/\s+/g, " ").trim().slice(0, 80) : "";

function useFeedback(projection, store, taskId) {
  const source = collaborationFeedback(projection, store, taskId);
  return useSyncExternalStore(source.subscribe, source.getSnapshot);
}

function sessionTabId(group) {
  return tabId(group.session ? `s${group.session.index}` : "pending");
}

function tabName(group) {
  return group.session ? group.session.name : `待确认 ${group.entries.length}`;
}

function Details({ projection, group, status, onMove }) {
  const { session } = group;
  const main = group.entries.filter(entry => !entry.item.review);
  const latest = status.last;
  const first = main[0] ?? group.entries[0];
  const edge = projection.scopeFor(first.item.assignmentId)?.parent;
  const sourceGroup = edge && projection.groupFor(edge.sourceId);
  const instruction = shortText(projection.bodyFor(latest.assignmentId)?.instruction ?? latest.instruction);
  const action = collaborationActionLabel(status.summary);
  return <>
    <b>{session ? `${session.name} · ${session.toolName}` : "待确认会话"}</b>
    <span className="session-tab-detail-muted">
      {session ? `${main.length} 轮` : `${group.entries.length} 次派发`} · {stateText(latest)}
    </span>
    {action && <span className="session-tab-detail-action">{action}</span>}
    {instruction && <span>最近指令：{instruction}</span>}
    {edge && relationLabels[edge.kind] && sourceGroup && sourceGroup !== group &&
      <span className="session-tab-detail-muted">{relationLabels[edge.kind]} {sourceGroup.session?.name ?? "待确认会话"}</span>}
    {!session?.resumable && <span className="session-tab-detail-muted">{session ? "此会话暂不可续聊" : "会话尚未确认，暂不可续聊"}</span>}
    {onMove && session && <button type="button" className="quiet session-tab-detail-move" onClick={() => onMove(group)}>移到任务…</button>}
  </>;
}

// A row of the task's sessions above the conversation. Tool and status are icons;
// the rest is in a hover (pointer) or long-press (touch) detail.
export function SessionTabs({ projection, feedbackStore, taskId, selectedId, targetSession, onSelect, onView, onContinue, onMove }) {
  const feedback = useFeedback(projection, feedbackStore, taskId);
  const { groups } = projection;
  const current = projection.groupFor(selectedId) ?? groups.at(-1);
  const [focusKey, setFocusKey] = useState(null);
  const [detail, setDetail] = useState(null);
  // Which sides of the tab row overflow, and whether a hidden tab there needs the user.
  const [edges, setEdges] = useState({ left: false, right: false, pendingLeft: false, pendingRight: false });
  const scroller = useRef(null);
  const timer = useRef(0);
  const pressed = useRef(false);
  const revealed = useRef(null);
  const statuses = useMemo(() => new Map(groups.map(group => [group.key, groupStatus(group, feedback.countsById)])),
    [groups, feedback.countsById]);
  const pending = status => Boolean(status.count || status.summary.childWaiting);
  const pendingKeys = groups.filter(group => pending(statuses.get(group.key))).map(group => group.key).join();
  const rovingKey = groups.some(group => group.key === focusKey) ? focusKey : current.key;

  function updateEdges() {
    const element = scroller.current;
    if (!element) return;
    const left = element.scrollLeft, right = left + element.clientWidth;
    const next = { left: left > 1, right: right < element.scrollWidth - 1, pendingLeft: false, pendingRight: false };
    for (const tab of element.querySelectorAll("[role=tab][data-pending]")) {
      if (tab.offsetLeft < left) next.pendingLeft = true;
      else if (tab.offsetLeft + tab.offsetWidth > right) next.pendingRight = true;
    }
    setEdges(previous => Object.keys(next).every(key => previous[key] === next[key]) ? previous : next);
  }

  // When the reading tab changes, bring it into view by moving only the tab row,
  // never the page. Later renders keep where the user scrolled the row; resizes
  // and scrolling update the edges through their own listeners.
  useLayoutEffect(() => {
    const element = scroller.current;
    const tab = element && document.getElementById(sessionTabId(current));
    if (!tab) return;
    if (revealed.current === current.key) return updateEdges();
    revealed.current = current.key;
    if (tab.offsetLeft < element.scrollLeft) element.scrollLeft = tab.offsetLeft;
    else if (tab.offsetLeft + tab.offsetWidth > element.scrollLeft + element.clientWidth) {
      element.scrollLeft = tab.offsetLeft + tab.offsetWidth - element.clientWidth;
    }
    updateEdges();
  }, [current.key, groups.length, pendingKeys]);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    // The list widens when a tab gains a symbol, without the scroller resizing.
    const observer = new ResizeObserver(() => updateEdges());
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => () => clearTimeout(timer.current), []);

  function open(group, anchor, delay) {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setDetail({ key: group.key, anchor, hover: true }), delay);
  }

  // Also cancels a detail that has not opened yet. One opened by long press or from
  // the menu stays until it is dismissed.
  function leave() {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setDetail(current => current?.hover ? null : current), leaveDelay);
  }

  function close() {
    clearTimeout(timer.current);
    setDetail(null);
  }

  function move(event) {
    const index = groups.findIndex(group => group.key === rovingKey);
    const next = event.key === "ArrowRight" ? Math.min(groups.length - 1, index + 1)
      : event.key === "ArrowLeft" ? Math.max(0, index - 1)
        : event.key === "Home" ? 0 : event.key === "End" ? groups.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    setFocusKey(groups[next].key);
    document.getElementById(sessionTabId(groups[next]))?.focus();
  }

  function tabMenu(group, tab) {
    const { session } = group;
    return [
      [
        { key: "select", label: session ? "切换到此会话" : "查看待确认派发", onSelect: () => onSelect(group, tab.id) },
        session && onView && { key: "view", label: "仅查看，不切换发送目标", onSelect: () => onView(group, tab.id) },
        session?.resumable && onContinue && session !== targetSession &&
          { key: "continue", label: `继续${session.name}`, onSelect: () => onContinue(session) },
      ],
      [
        session?.sessionId && { key: "copy-id", label: "复制会话 ID",
          onSelect: () => void copyToClipboard(session.sessionId, "已复制会话 ID。") },
        { key: "details", label: "查看会话详情", onSelect: () => setDetail({ key: group.key, anchor: tab }) },
      ],
      [session && onMove && { key: "move", label: "移到任务…", onSelect: () => onMove(group) }],
    ];
  }

  const detailGroup = detail && groups.find(group => group.key === detail.key);
  const readingSession = current.session;
  const canContinue = onContinue && readingSession?.resumable && readingSession !== targetSession;
  const flag = value => value ? "" : undefined;
  return <div className="session-tabs">
    <div className="session-tabs-strip" data-overflow-left={flag(edges.left)} data-overflow-right={flag(edges.right)}
      data-pending-left={flag(edges.pendingLeft)} data-pending-right={flag(edges.pendingRight)}>
    <div className="session-tabs-scroller" ref={scroller} onScroll={updateEdges}>
      <div role="tablist" aria-label="任务会话" className="session-tabs-list" onKeyDown={move} onBlur={event => {
        // Coming back with Tab lands on the reading tab, not where arrows last stopped.
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusKey(null);
      }}>
        {groups.map(group => {
          const status = statuses.get(group.key);
          const selected = group === current;
          const target = Boolean(group.session && group.session === targetSession);
          const action = collaborationActionLabel(status.summary);
          const description = [group.session?.toolName, status.active && "执行中", action, status.error && "最近一轮失败",
            target && "当前发送目标", group.session?.resumable ? "" : "暂不可续聊"].filter(Boolean).join(" · ");
          return <button key={group.key} type="button" role="tab" id={sessionTabId(group)} className="session-tab"
            data-tone={group.session?.tone} data-pending={flag(pending(status))}
            data-kind={group.session ? "session" : "pending"}
            aria-selected={selected} tabIndex={group.key === rovingKey ? 0 : -1}
            aria-label={group.session ? `${group.session.name} · ${group.session.toolName}` : tabName(group)}
            aria-description={description || undefined}
            onFocus={() => setFocusKey(group.key)}
            onPointerEnter={event => event.pointerType === "mouse" && open(group, event.currentTarget, hoverDelay)}
            onPointerLeave={event => event.pointerType === "mouse" && leave()}
            onPointerDown={event => {
              pressed.current = false;
              if (event.pointerType !== "touch") return;
              const anchor = event.currentTarget;
              clearTimeout(timer.current);
              timer.current = setTimeout(() => {
                pressed.current = true;
                setDetail({ key: group.key, anchor });
              }, longPress);
            }}
            onPointerUp={event => event.pointerType === "touch" && clearTimeout(timer.current)}
            onPointerCancel={() => clearTimeout(timer.current)}
            onContextMenu={event => {
              if (event.shiftKey) return;
              const tab = event.currentTarget;
              // Touch keeps the long-press detail and the system menu stays suppressed.
              if (openContextMenu(event, () => tabMenu(group, tab), { touch: false, label: "会话操作" })) close();
              else event.preventDefault();
            }}
            onClick={event => {
              const afterLongPress = pressed.current;
              pressed.current = false;
              // A keyboard click (detail 0) is never the tail of a long press.
              if (afterLongPress && event.detail !== 0) {
                event.preventDefault();
                return;
              }
              close();
              onSelect(group, event.currentTarget.id);
            }}>
            {group.session ? <span className="session-tab-icon" aria-hidden="true">
              <ToolIcon tool={{ id: group.session.toolId, name: group.session.toolName }} />
            </span> : <span className="session-tab-unknown" aria-hidden="true">?</span>}
            <span className="session-tab-name">{tabName(group)}</span>
            {target && <Send className="session-tab-target" size={13} aria-hidden="true" />}
            {status.active && <span className="session-tab-spinner" aria-hidden="true" />}
            {status.count > 0 ? <span className="session-tab-count" aria-hidden="true">{status.count}</span>
              : status.summary.childWaiting && <span className="session-tab-dot" aria-hidden="true" />}
            {status.error && <span className="session-tab-error" aria-hidden="true">!</span>}
          </button>;
        })}
      </div>
    </div>
    </div>
    {canContinue && <button type="button" className="quiet session-tabs-continue" onClick={() => onContinue(readingSession)}>
      继续{readingSession.name}
    </button>}
    <Popover.Root open={Boolean(detailGroup)} onOpenChange={next => { if (!next) close(); }}>
      <Popover.Portal>
        <Popover.Positioner className="session-tab-detail-positioner" anchor={detail?.anchor} side="bottom" align="start" sideOffset={6}>
          <Popover.Popup className={`session-tab-detail ${popoverSurfaceClassName}`} initialFocus={false} finalFocus={false}
            onPointerEnter={event => event.pointerType === "mouse" && clearTimeout(timer.current)}
            onPointerLeave={event => event.pointerType === "mouse" && leave()}>
            {detailGroup && <Details projection={projection} group={detailGroup} status={statuses.get(detailGroup.key)}
              onMove={onMove && (group => { close(); onMove(group); })} />}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  </div>;
}
