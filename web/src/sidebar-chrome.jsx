import React, { useEffect, useState } from "react";
import Monitor from "lucide-react/icons/monitor";
import Moon from "lucide-react/icons/moon";
import Sun from "lucide-react/icons/sun";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./components/ui/tooltip";
import { applyTheme, nextTheme, saveTheme, storedTheme } from "./theme.js";

export function BrandMark() {
  return <svg className="brand-mark" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M12 1.5 14.2 9.8 22.5 12 14.2 14.2 12 22.5 9.8 14.2 1.5 12 9.8 9.8z" />
    <circle cx="12" cy="12" r="2" />
  </svg>;
}

const themeNames = { system: "跟随系统", light: "浅色", dark: "深色" };
const themeIcons = { system: Monitor, light: Sun, dark: Moon };

export function ThemeToggle() {
  const [mode, setMode] = useState(storedTheme);
  useEffect(() => {
    const sync = () => {
      const current = storedTheme();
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
  return <TooltipProvider delay={450}><Tooltip>
    <TooltipTrigger render={<button type="button" className="quiet sidebar-icon-button theme-toggle" aria-label={label}
      onClick={() => saveTheme(nextTheme(mode))} />}>
      <Icon size={15} aria-hidden="true" />
    </TooltipTrigger>
    <TooltipContent>{label}</TooltipContent>
  </Tooltip></TooltipProvider>;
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
