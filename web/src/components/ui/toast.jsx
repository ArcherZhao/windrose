import React, { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import ChevronDown from "lucide-react/icons/chevron-down";
import X from "lucide-react/icons/x";

let toasts = [];
const listeners = new Set();
const timers = new Map();
const pendingAnnouncements = new Set();
const ToastSurface = createContext(null);

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function update(next) {
  toasts = next;
  listeners.forEach(listener => listener());
}

export function dismissToast(id) {
  if (!toasts.some(toast => toast.id === id)) return;
  clearTimeout(timers.get(id));
  timers.delete(id);
  update(toasts.filter(toast => toast.id !== id));
}

function notify(message, tone, id = message) {
  const previous = toasts.find(toast => toast.id === id);
  if (previous?.message !== message) pendingAnnouncements.add(message);
  clearTimeout(timers.get(id));
  if (previous?.pauseReasons.size) timers.delete(id);
  else timers.set(id, setTimeout(() => dismissToast(id), 6000));
  const next = [{ id, message, tone, pauseReasons: previous?.pauseReasons ?? new Set() },
    ...toasts.filter(toast => toast.id !== id)].slice(0, 3);
  toasts.filter(toast => !next.some(item => item.id === toast.id)).forEach(toast => {
    clearTimeout(timers.get(toast.id));
    timers.delete(toast.id);
  });
  update(next);
}

export function notifyError(message) {
  notify(message, "error");
}

export function notifyStatus(message, id) {
  notify(message, "status", id);
}

function setPause(id, reason, paused) {
  const toast = toasts.find(item => item.id === id);
  if (!toast) return;
  if (paused) {
    toast.pauseReasons.add(reason);
    clearTimeout(timers.get(id));
    timers.delete(id);
  } else if (toast.pauseReasons.delete(reason) && !toast.pauseReasons.size) {
    timers.set(id, setTimeout(() => dismissToast(id), 6000));
  }
}

function openDialog() {
  const dialogs = document.querySelectorAll("dialog[open]");
  return dialogs.item(dialogs.length - 1);
}

function ToastAnnouncer({ visibleToasts }) {
  const region = useRef(null);
  const frame = useRef(null);

  useEffect(() => {
    if (frame.current !== null) return;
    if (!pendingAnnouncements.size) {
      if (!visibleToasts.length) region.current.textContent = "";
      return;
    }
    region.current.textContent = "";
    // Leave the live region mounted and empty for a frame before inserting the batch.
    frame.current = requestAnimationFrame(() => {
      frame.current = requestAnimationFrame(() => {
        frame.current = null;
        const target = region.current;
        if (!target?.isConnected) return;
        target.textContent = [...pendingAnnouncements].join(" ");
        pendingAnnouncements.clear();
      });
    });
  }, [visibleToasts]);

  useLayoutEffect(() => () => {
    if (frame.current === null) return;
    cancelAnimationFrame(frame.current);
    frame.current = null;
  }, []);

  return <div ref={region} className="sr-only" aria-live="polite" aria-atomic="true" />;
}

function Toast({ toast, dialog }) {
  const { id, message, tone } = toast;
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  useLayoutEffect(() => () => {
    // Moving between hosts can clear hover without firing a pointer event.
    setPause(id, "hover", false);
    setPause(id, "focus", false);
  }, [id, dialog]);
  useLayoutEffect(() => () => setPause(id, "expanded", false), [id]);

  return <div role={tone === "error" ? "dialog" : "status"} aria-label={message} className="toast-error" data-tone={tone}
    onPointerEnter={() => setPause(id, "hover", true)} onPointerLeave={() => setPause(id, "hover", false)}
    onFocus={() => setPause(id, "focus", true)} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setPause(id, "focus", false);
    }}>
    <div className="toast-content">
      {tone === "error" ? <button type="button" className="quiet toast-details-toggle" aria-controls={detailsId}
        aria-label={expanded ? "收起提示详情" : "查看提示详情"} aria-expanded={expanded} onClick={() => {
          setPause(id, "expanded", !expanded);
          setExpanded(!expanded);
        }}>
        <ChevronDown size={14} aria-hidden="true" />
        <span className="toast-title">{message}</span>
      </button> : <span className="toast-title">{message}</span>}
      <button type="button" className="quiet toast-close" aria-label="关闭提示" onClick={() => dismissToast(id)}>
        <X size={16} aria-hidden="true" />
      </button>
    </div>
    {tone === "error" && <p id={detailsId} className="workspace-notice-details" hidden={!expanded}>{message}</p>}
  </div>;
}

function ToastViewport({ dialog, visibleToasts, focusByHost, anchor, setNoticeSlot }) {
  const viewport = useRef(null);
  const rendered = Boolean(anchor || visibleToasts.length);

  function restoreFocus() {
    const lastFocus = focusByHost.current.get(dialog);
    if (!lastFocus || lastFocus.element.isConnected) return;
    focusByHost.current.delete(dialog);
    if (document.activeElement !== document.body || !document.hasFocus()) return;

    const origin = lastFocus.origin;
    if (origin?.isConnected && origin.closest("dialog") === dialog) {
      origin.focus({ preventScroll: true });
    }
    if (document.activeElement === document.body) {
      (viewport.current?.querySelector("button") ?? dialog)?.focus({ preventScroll: true });
    }
  }

  useLayoutEffect(restoreFocus, [dialog, visibleToasts, focusByHost]);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    // Business notices are portalled here but retain their React event ancestry.
    function recordFocus(event) {
      const previous = event.relatedTarget;
      const noticeSelector = ".toast-error, .workspace-notice";
      const lastFocus = focusByHost.current.get(dialog);
      const sameNotice = previous instanceof Element && element.contains(previous) &&
        previous.closest(noticeSelector) === event.target.closest(noticeSelector);
      const origin = sameNotice || lastFocus?.element === event.target ? lastFocus?.origin : previous;
      focusByHost.current.set(dialog, { element: event.target, origin });
    }
    function forgetFocus(event) {
      const target = event.relatedTarget;
      if (target instanceof Element && !element.contains(target) && target.closest("dialog") === dialog) {
        focusByHost.current.delete(dialog);
      }
    }
    const removal = new MutationObserver(restoreFocus);
    element.addEventListener("focusin", recordFocus);
    element.addEventListener("focusout", forgetFocus);
    removal.observe(element, { childList: true, subtree: true });
    return () => {
      element.removeEventListener("focusin", recordFocus);
      element.removeEventListener("focusout", forgetFocus);
      removal.disconnect();
    };
  }, [dialog, focusByHost, rendered]);

  return <>
    <ToastAnnouncer visibleToasts={visibleToasts} />
    {rendered && <div ref={viewport} className="toast-viewport" role="region" aria-label="操作提示" tabIndex={anchor ? 0 : undefined}
      data-workspace={anchor ? "" : undefined}>
      {anchor && <div className="workspace-notice-slot" ref={setNoticeSlot} />}
      {visibleToasts.map(toast => <Toast key={toast.id} toast={toast} dialog={dialog} />)}
    </div>}
  </>;
}

function ToastNotifications({ anchor, setNoticeSlot, hasWorkspaceNotices }) {
  const visibleToasts = useSyncExternalStore(subscribe, () => toasts);
  const [dialog, setDialog] = useState(null);
  const focusByHost = useRef(new Map());
  const previousDialog = useRef(null);
  const workspaceScrollTop = useRef(0);
  const [container] = useState(() => {
    const element = document.createElement("div");
    element.className = "toast-host";
    return element;
  });
  const watchDialog = Boolean(anchor && hasWorkspaceNotices) || visibleToasts.length > 0;

  useLayoutEffect(() => {
    if (!watchDialog) {
      setDialog(null);
      return;
    }
    let host = openDialog();
    setDialog(host);
    const observer = new MutationObserver(records => {
      const hostClosed = host && (!host.open || !host.isConnected);
      if (hostClosed || records.some(record => record.type === "attributes"
        ? record.target instanceof HTMLDialogElement
        : Array.from(record.addedNodes).some(node => node instanceof Element &&
            (node.matches("dialog[open]") || node.querySelector("dialog[open]"))))) {
        host = openDialog();
        setDialog(host);
      }
    });
    observer.observe(document.body, { attributes: true, attributeFilter: ["open"], childList: true, subtree: true });
    return () => observer.disconnect();
  }, [watchDialog]);

  useLayoutEffect(() => {
    const host = dialog ?? anchor ?? document.body;
    if (container.parentNode === host) return;
    const viewport = container.querySelector(".toast-viewport");
    const oldDialog = previousDialog.current;
    const scrollTop = viewport?.scrollTop ?? 0;
    if (!oldDialog && dialog) workspaceScrollTop.current = scrollTop;
    const lastWorkspaceFocus = focusByHost.current.get(null);
    const wasFocused = container.contains(document.activeElement) ? document.activeElement : null;
    // Keep the portal target stable so reparenting preserves expanded details and controls.
    host.append(container);
    previousDialog.current = dialog;
    const returning = !dialog && oldDialog;
    let target = wasFocused;
    if (returning && oldDialog.open) {
      const origin = focusByHost.current.get(oldDialog)?.origin;
      target = origin?.isConnected && oldDialog.contains(origin) ? origin : oldDialog;
    } else if (returning && lastWorkspaceFocus) {
      target = lastWorkspaceFocus.element.closest(".workspace-notice") ? lastWorkspaceFocus.element : lastWorkspaceFocus.origin;
    }
    if (target?.isConnected && document.activeElement === document.body && document.hasFocus()) {
      target.focus({ preventScroll: true });
    }
    if (viewport) viewport.scrollTop = returning ? workspaceScrollTop.current : scrollTop;
  }, [anchor, container, dialog]);

  useLayoutEffect(() => () => container.remove(), [container]);

  useLayoutEffect(() => {
    for (const host of focusByHost.current.keys()) {
      if (host && (!host.open || !host.isConnected)) focusByHost.current.delete(host);
    }
  }, [dialog]);

  return createPortal(
    <ToastViewport dialog={dialog} visibleToasts={visibleToasts} focusByHost={focusByHost} anchor={anchor} setNoticeSlot={setNoticeSlot} />,
    container,
  );
}

export function ToastProvider({ children }) {
  const [anchor, setAnchor] = useState(null);
  const [noticeSlot, setNoticeSlot] = useState(null);
  const [hasWorkspaceNotices, setHasWorkspaceNotices] = useState(false);
  return <ToastSurface.Provider value={{ setAnchor, noticeSlot, setHasWorkspaceNotices }}>
    {children}<ToastNotifications anchor={anchor} setNoticeSlot={setNoticeSlot} hasWorkspaceNotices={hasWorkspaceNotices} />
  </ToastSurface.Provider>;
}

export function WorkspaceToastAnchor({ visible, hasNotices, children }) {
  const { setAnchor, noticeSlot, setHasWorkspaceNotices } = useContext(ToastSurface);
  const host = useRef(null);
  useLayoutEffect(() => {
    if (!visible) return;
    const target = host.current;
    function syncAnchor() {
      // The evidence view hides the chat header on narrow screens.
      setAnchor(target.offsetWidth > 0 ? target : null);
    }
    syncAnchor();
    const observer = new ResizeObserver(syncAnchor);
    observer.observe(target);
    return () => {
      observer.disconnect();
      setAnchor(null);
    };
  }, [visible, setAnchor]);
  useLayoutEffect(() => {
    if (!visible) return;
    setHasWorkspaceNotices(Boolean(hasNotices));
    return () => setHasWorkspaceNotices(false);
  }, [visible, hasNotices, setHasWorkspaceNotices]);
  if (!visible) return null;
  return <>
    <div className="workspace-toast-anchor" ref={host} />
    {noticeSlot && createPortal(children, noticeSlot)}
  </>;
}
