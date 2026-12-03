import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import X from "lucide-react/icons/x";

let toasts = [];
const listeners = new Set();
const timers = new Map();
const pendingAnnouncements = new Set();

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function update(next) {
  toasts = next;
  listeners.forEach(listener => listener());
}

export function dismissError(message) {
  if (!toasts.some(toast => toast.id === message)) return;
  clearTimeout(timers.get(message));
  timers.delete(message);
  update(toasts.filter(toast => toast.id !== message));
}

export function notifyError(message) {
  const previous = toasts.find(toast => toast.id === message);
  if (!previous) pendingAnnouncements.add(message);
  clearTimeout(timers.get(message));
  if (previous?.pauseReasons.size) timers.delete(message);
  else timers.set(message, setTimeout(() => dismissError(message), 6000));
  const next = [{ id: message, message, pauseReasons: previous?.pauseReasons ?? new Set() },
    ...toasts.filter(toast => toast.id !== message)].slice(0, 3);
  toasts.filter(toast => !next.some(item => item.id === toast.id)).forEach(toast => {
    clearTimeout(timers.get(toast.id));
    timers.delete(toast.id);
  });
  update(next);
}

function setPause(message, reason, paused) {
  const toast = toasts.find(item => item.id === message);
  if (!toast) return;
  if (paused) {
    toast.pauseReasons.add(reason);
    clearTimeout(timers.get(message));
    timers.delete(message);
  } else if (toast.pauseReasons.delete(reason) && !toast.pauseReasons.size) {
    timers.set(message, setTimeout(() => dismissError(message), 6000));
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

function Toast({ toast }) {
  const { id, message } = toast;
  useLayoutEffect(() => () => {
    // Removing or moving the portal can remove a hovered or focused node without an exit event.
    setPause(id, "hover", false);
    setPause(id, "focus", false);
  }, [id]);

  return <div role="dialog" aria-label={message} className="toast-error"
    onPointerEnter={() => setPause(id, "hover", true)} onPointerLeave={() => setPause(id, "hover", false)}
    onFocus={() => setPause(id, "focus", true)} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setPause(id, "focus", false);
    }}>
    <div className="toast-content">
      <span className="toast-title">{message}</span>
      <button type="button" className="quiet toast-close" aria-label="关闭提示" onClick={() => dismissError(id)}>
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  </div>;
}

function ToastViewport({ dialog, visibleToasts, focusByHost }) {
  const viewport = useRef(null);

  useLayoutEffect(() => {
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
  }, [dialog, visibleToasts, focusByHost]);

  return <>
    <ToastAnnouncer visibleToasts={visibleToasts} />
    {visibleToasts.length > 0 && <div ref={viewport} className="toast-viewport" role="region" aria-label="操作提示"
      onFocus={event => {
        const origin = event.currentTarget.contains(event.relatedTarget)
          ? focusByHost.current.get(dialog)?.origin : event.relatedTarget;
        focusByHost.current.set(dialog, { element: event.target, origin });
      }} onBlur={event => {
        const target = event.relatedTarget;
        if (target instanceof Element && !event.currentTarget.contains(target) && target.closest("dialog") === dialog) {
          focusByHost.current.delete(dialog);
        }
      }}>
      {visibleToasts.map(toast => <Toast key={toast.id} toast={toast} />)}
    </div>}
  </>;
}

function ToastNotifications() {
  const visibleToasts = useSyncExternalStore(subscribe, () => toasts);
  const [dialog, setDialog] = useState(null);
  const focusByHost = useRef(new Map());
  const hasToasts = visibleToasts.length > 0;
  const watchDialog = hasToasts || dialog !== null;

  useLayoutEffect(() => {
    if (!watchDialog) return;
    let host = openDialog();
    setDialog(host);
    const observer = new MutationObserver(records => {
      const hostClosed = host && (!host.open || !host.isConnected);
      const presenting = toasts.length > 0 || pendingAnnouncements.size > 0;
      if (hostClosed || (presenting && records.some(record => record.type === "attributes"
        ? record.target instanceof HTMLDialogElement
        : Array.from(record.addedNodes).some(node => node instanceof Element &&
            (node.matches("dialog[open]") || node.querySelector("dialog[open]")))))) {
        host = openDialog();
        setDialog(host);
      }
    });
    observer.observe(document.body, { attributes: true, attributeFilter: ["open"], childList: true, subtree: true });
    return () => observer.disconnect();
  }, [watchDialog]);

  useLayoutEffect(() => {
    if (!hasToasts && pendingAnnouncements.size) setDialog(openDialog());
  }, [hasToasts, visibleToasts]);

  useLayoutEffect(() => {
    for (const host of focusByHost.current.keys()) {
      if (host && (!host.open || !host.isConnected)) focusByHost.current.delete(host);
    }
  }, [dialog]);

  return createPortal(
    <ToastViewport dialog={dialog} visibleToasts={visibleToasts} focusByHost={focusByHost} />,
    dialog ?? document.body,
  );
}

export function ToastProvider({ children }) {
  return <>{children}<ToastNotifications /></>;
}
