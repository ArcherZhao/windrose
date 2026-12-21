import React, { useEffect, useState, useSyncExternalStore } from "react";
import Monitor from "lucide-react/icons/monitor";
import PanelLeftClose from "lucide-react/icons/panel-left-close";
import Moon from "lucide-react/icons/moon";
import Sun from "lucide-react/icons/sun";
import { applyTheme, nextTheme, saveTheme, storedTheme, themeFromStorageEvent } from "./theme.js";

export function BrandMark() {
  return <svg className="brand-mark" viewBox="0 0 100 100" aria-hidden="true">
    <path fill="var(--logo-base)" d="M1 25 24 34 31 55 50 13 69 55 78 30 99 6 79 78 60 86 50 61 40 86 21 78Z" />
    <path fill="var(--logo-highlight)" d="M1 25 31 55 21 78Z M69 55 99 6 79 78Z" />
    <path fill="var(--logo-fold)" d="M50 13 69 55 60 86 50 61Z" />
    <path fill="var(--logo-shadow)" d="M1 25 24 34 31 55Z M69 55 78 30 99 6Z" />
  </svg>;
}

const themeNames = { system: "跟随系统", light: "浅色", dark: "深色" };
const themeIcons = { system: Monitor, light: Sun, dark: Moon };

export function ThemeToggle() {
  const [mode, setMode] = useState(storedTheme);
  useEffect(() => {
    // Our own event carries the chosen mode, so a failed storage write does not undo it;
    // storage events for other keys leave the theme alone.
    const sync = event => {
      const current = event.type === "windrose-theme" ? event.detail : themeFromStorageEvent(event);
      if (!current) return;
      applyTheme(current);
      setMode(current);
    };
    window.addEventListener("windrose-theme", sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("windrose-theme", sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  const Icon = themeIcons[mode];
  const label = `外观：${themeNames[mode]}，切换为${themeNames[nextTheme(mode)]}`;
  // A native title keeps the tooltip library out of the first-load bundle.
  return <button type="button" className="quiet sidebar-icon-button theme-toggle" aria-label={label} title={label}
    onClick={() => saveTheme(nextTheme(mode))}>
    <Icon size={15} aria-hidden="true" />
  </button>;
}

// Secondary destinations sit below the task list so the list starts on the
// first screen. Short visible labels keep their full names as accessible names.
export function SidebarManageNav({ items }) {
  const visible = items.filter(Boolean);
  if (!visible.length) return null;
  return <nav className="sidebar-manage" aria-label="管理">
    {visible.map(({ key, label, name, icon: Icon, badge, current, href, onClick, buttonRef, disabled, dialog }) => {
      const content = <>
        <Icon size={16} aria-hidden="true" />
        <span className="sidebar-manage-label">{label}</span>
        {badge}
      </>;
      return href
        ? <a key={key} href={href} className="sidebar-manage-item" aria-label={name} aria-current={current ? "page" : undefined}
            onClick={onClick}>{content}</a>
        : <button key={key} ref={buttonRef} type="button" className="sidebar-manage-item" aria-label={name}
            aria-haspopup={dialog ? "dialog" : undefined} disabled={disabled} onClick={onClick}>{content}</button>;
    })}
  </nav>;
}

// Desktop sidebar collapse, kept on <html data-sidebar-collapsed> and in localStorage.
// Phones keep the drawer, so the attribute only matters at desktop widths.
const collapseKey = "windrose.sidebar-collapsed";
const wideLayout = window.matchMedia("(min-width: 761px)");

export function restoreSidebarCollapsed() {
  try {
    document.documentElement.toggleAttribute("data-sidebar-collapsed", localStorage.getItem(collapseKey) === "1");
  } catch {
    // Storage may be unavailable; the sidebar then starts expanded.
  }
}

const collapseListeners = new Set();

function setSidebarCollapsed(collapsed) {
  document.documentElement.toggleAttribute("data-sidebar-collapsed", collapsed);
  for (const listener of collapseListeners) listener();
  try {
    if (collapsed) localStorage.setItem(collapseKey, "1");
    else localStorage.removeItem(collapseKey);
  } catch {
    // Keep the choice for this page only.
  }
}

function subscribeSidebarLayout(listener) {
  collapseListeners.add(listener);
  wideLayout.addEventListener("change", listener);
  return () => {
    collapseListeners.delete(listener);
    wideLayout.removeEventListener("change", listener);
  };
}

// null on phones (the drawer decides); otherwise whether the desktop sidebar is collapsed.
function desktopCollapsed() {
  return wideLayout.matches ? document.documentElement.hasAttribute("data-sidebar-collapsed") : null;
}

// Whether the sidebar is on screen: the desktop column unless collapsed, the phone drawer only while open.
// Hidden panels use it to stop polling.
export function useSidebarVisible(drawerOpen) {
  const collapsed = useSyncExternalStore(subscribeSidebarLayout, desktopCollapsed);
  return collapsed === null ? Boolean(drawerOpen) : !collapsed;
}

// The top-bar menu buttons expand a collapsed desktop sidebar, or open the phone drawer.
export function toggleSidebar(setOpen) {
  if (wideLayout.matches && document.documentElement.hasAttribute("data-sidebar-collapsed")) {
    setSidebarCollapsed(false);
    document.querySelector("#task-sidebar .sidebar-collapse")?.focus();
  } else setOpen(open => !open);
}

export function SidebarCollapseButton() {
  return <button type="button" className="quiet sidebar-icon-button sidebar-collapse" aria-label="收起侧栏" title="收起侧栏"
    onClick={() => {
      setSidebarCollapsed(true);
      const toggle = [...document.querySelectorAll(".sidebar-toggle")].find(button => button.offsetParent);
      toggle?.focus();
    }}>
    <PanelLeftClose size={15} aria-hidden="true" />
  </button>;
}
