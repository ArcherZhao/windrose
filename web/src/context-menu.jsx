import React, { useRef, useSyncExternalStore } from "react";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "./components/ui/dropdown-menu.tsx";
import { compactGroups, menuAnchor, selectionContains } from "./context-menu-model.js";
import { notifyError, notifyStatus } from "./components/ui/toast.jsx";

const longPressDelay = 500;
const moveTolerance = 10;
const closed = { open: false, groups: [], anchor: undefined, restore: null, label: "", container: undefined };
let state = closed;
const listeners = new Set();
// The last input decides whether a contextmenu event came from touch or the keyboard.
let lastInput = { kind: "mouse", at: 0 };
let longPressOpenedAt = 0;

function publish(next) {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

if (typeof document !== "undefined") {
  document.addEventListener("pointerdown", event => {
    lastInput = { kind: event.pointerType || "mouse", at: Date.now() };
  }, true);
  document.addEventListener("keydown", event => {
    if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) lastInput = { kind: "keyboard", at: Date.now() };
  }, true);
}

function show(groups, anchor, label, target) {
  const active = document.activeElement;
  // A modal dialog sits in the top layer; the menu has to render inside it to be seen.
  const container = target instanceof Element ? target.closest("dialog[open]") ?? undefined : undefined;
  publish({ open: true, groups, anchor, label, container,
    restore: active instanceof HTMLElement && active !== document.body ? active : null });
}

export function resetContextMenu() {
  if (state !== closed) publish(closed);
}

export function closeContextMenu() {
  if (state.open) publish({ ...state, open: false });
}

// Opens the app menu for a contextmenu event. Shift+right-click keeps the browser
// menu; so does a touch long-press where `touch` is false (text selection needs it).
// Returns whether the app menu took the event.
export function openContextMenu(event, groups, { touch = true, label = "" } = {}) {
  const keyboard = lastInput.kind === "keyboard" && Date.now() - lastInput.at < 1000;
  if (event.shiftKey && !keyboard) return false;
  if (lastInput.kind === "touch" && !touch) return false;
  const entries = compactGroups(typeof groups === "function" ? groups() : groups);
  if (!entries.length) return false;
  event.preventDefault();
  event.stopPropagation();
  // Android also fires contextmenu after our own long-press opened the menu.
  if (Date.now() - longPressOpenedAt < 1000) return true;
  show(entries, menuAnchor({ keyboard, clientX: event.clientX, clientY: event.clientY, element: event.currentTarget }), label, event.currentTarget);
  return true;
}

// Right-clicks on these keep the browser menu even inside an area with an app menu.
export const nativeMenuTargets = "input, textarea, select, [contenteditable]:not([contenteditable='false']), a[href]";

// macOS selects the word under a right-click. In text areas with an app menu, keep
// an existing selection only when the click lands on it, so the menu matches what
// the user meant: the selection, or the whole message.
export function keepSelectionForMenu(event) {
  if (event.button !== 2 || event.shiftKey || event.target.closest?.(nativeMenuTargets)) return;
  const selection = document.getSelection();
  const selected = selection && !selection.isCollapsed && selection.rangeCount === 1;
  if (selected && selectionContains(selection.getRangeAt(0), event.clientX, event.clientY)) return;
  event.preventDefault();
  if (selected && event.currentTarget.contains(selection.anchorNode)) selection.removeAllRanges();
}

// Touch long-press for targets that browsers (iOS Safari) never send contextmenu for.
// Spread the pointer and touch handlers on the target; `consumeClick` swallows a click
// that still follows the press.
export function useLongPressMenu(getGroups, { label = "" } = {}) {
  const press = useRef(null);
  const fired = useRef(false);
  function cancel() {
    if (press.current) clearTimeout(press.current.timer);
    press.current = null;
  }
  return {
    onPointerDown(event) {
      fired.current = false;
      cancel();
      if (event.pointerType !== "touch" || !event.isPrimary) return;
      const { clientX: x, clientY: y, currentTarget: target } = event;
      press.current = { x, y, timer: setTimeout(() => {
        press.current = null;
        if (!target.isConnected || !target.getClientRects().length) return;
        const entries = compactGroups(getGroups());
        if (!entries.length) return;
        fired.current = true;
        longPressOpenedAt = Date.now();
        show(entries, menuAnchor({ clientX: x, clientY: y }), label, target);
      }, longPressDelay) };
    },
    onPointerMove(event) {
      const current = press.current;
      if (current && Math.hypot(event.clientX - current.x, event.clientY - current.y) > moveTolerance) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    // Without this the click that ends the press lands outside the menu and closes it.
    onTouchEnd(event) {
      if (fired.current && event.cancelable) event.preventDefault();
    },
    consumeClick(event) {
      if (!fired.current || event.detail === 0) return false;
      fired.current = false;
      event.preventDefault();
      event.stopPropagation();
      return true;
    },
  };
}

export function MenuEntries({ groups, onSelect }) {
  return compactGroups(groups).map((group, index) => <React.Fragment key={group[0].key}>
    {index > 0 && <DropdownMenuSeparator />}
    {group.map(entry => entry.items ? <DropdownMenuSub key={entry.key}>
      <DropdownMenuSubTrigger disabled={entry.disabled}>{entry.label}</DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-max max-w-80">
        <MenuEntries groups={entry.items} onSelect={onSelect} />
      </DropdownMenuSubContent>
    </DropdownMenuSub> : <DropdownMenuItem key={entry.key} disabled={entry.disabled}
      variant={entry.danger ? "destructive" : "default"} onClick={event => {
        onSelect?.(entry);
        entry.onSelect(event);
      }}>{entry.label}</DropdownMenuItem>)}
  </React.Fragment>);
}

// Mounted once. Every context menu in the app renders here.
export function ContextMenuHost() {
  const current = useSyncExternalStore(subscribe, () => state, () => closed);
  const chosen = useRef(false);
  return <DropdownMenu modal={false} open={current.open} onOpenChange={open => {
    if (!open) closeContextMenu();
  }} onOpenChangeComplete={open => {
    if (open) chosen.current = false;
    else if (!state.open) resetContextMenu();
  }}>
    <DropdownMenuContent anchor={current.anchor} container={current.container} positionMethod="fixed" side="bottom" align="start"
      sideOffset={2} alignOffset={2} className="app-context-menu w-max min-w-44 max-w-80"
      aria-label={current.label || "操作"} data-context-menu=""
      // An action that moved focus (an inline editor, the composer) keeps it.
      finalFocus={() => {
        if (chosen.current) return false;
        const target = current.restore;
        return target?.isConnected ? target : false;
      }}>
      <MenuEntries groups={current.groups} onSelect={() => { chosen.current = true; }} />
    </DropdownMenuContent>
  </DropdownMenu>;
}

export async function copyToClipboard(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    notifyStatus(message, "context-menu-copy");
  } catch {
    notifyError("剪贴板不可用，请手动复制。");
  }
}
