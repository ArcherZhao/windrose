import React, { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import Search from "lucide-react/icons/search";
import X from "lucide-react/icons/x";
import { matchesShortcut, shortcutAria, shortcutHelpRows, shortcutLabel, shortcuts } from "./keyboard-shortcuts.js";
import "./command-menu.css";

export function CommandMenuButton({ onClick }) {
  return <button type="button" className="quiet workspace-command-trigger" aria-haspopup="dialog"
    aria-keyshortcuts={shortcutAria(shortcuts.commandMenu)} onClick={onClick}>
    <Search size={16} aria-hidden="true" />搜索与命令<kbd aria-hidden="true">{shortcutLabel(shortcuts.commandMenu)}</kbd>
  </button>;
}

function CommandSearch({ commands, searchInput, onRun }) {
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const listId = useId();
  const activeOption = useRef(null);
  const terms = query.trim().toLocaleLowerCase().split(/\s+/);
  const matches = commands.filter(({ label, keywords }) => {
    const text = `${label} ${keywords ?? ""}`.toLocaleLowerCase();
    return terms.every(term => text.includes(term));
  });
  const activeIndex = Math.min(selectedIndex, matches.length - 1);

  useLayoutEffect(() => {
    activeOption.current?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  function onKeyDown(event) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (matchesShortcut(event, shortcuts.confirmOption)) {
      event.preventDefault();
      if (activeIndex >= 0 && !event.repeat) onRun(matches[activeIndex]);
      return;
    }
    const previous = matchesShortcut(event, shortcuts.previousOption);
    if (!matches.length || (!previous && !matchesShortcut(event, shortcuts.nextOption))) return;
    event.preventDefault();
    const direction = previous ? -1 : 1;
    setSelectedIndex((activeIndex + direction + matches.length) % matches.length);
  }

  return <>
    <div className="workspace-command-input">
      <Search size={16} aria-hidden="true" />
      <input ref={searchInput} role="combobox" aria-label="搜索命令" autoComplete="off" type="text"
        aria-autocomplete="list" aria-expanded="true" aria-controls={listId}
        aria-activedescendant={activeIndex < 0 ? undefined : `${listId}-${activeIndex}`}
        value={query} placeholder="搜索命令" onChange={event => {
          setQuery(event.target.value);
          setSelectedIndex(0);
        }} onKeyDown={onKeyDown} />
    </div>
    <ul id={listId} className="workspace-command-list" role="listbox" aria-label="可用命令">
      {matches.map((command, index) => <li key={command.id} id={`${listId}-${index}`} role="option"
        aria-selected={index === activeIndex} ref={index === activeIndex ? activeOption : undefined}
        onMouseDown={event => event.preventDefault()} onClick={() => onRun(command)}>
        <span>{command.label}</span>
        {command.shortcut && <kbd aria-hidden="true">{command.shortcut}</kbd>}
      </li>)}
    </ul>
    {!matches.length && <p className="workspace-command-empty muted" role="status">没有匹配的命令</p>}
  </>;
}

export function CommandMenu({ mode, onModeChange, commands, onNewTask }) {
  const dialog = useRef(null);
  const searchInput = useRef(null);
  const shortcutList = useRef(null);
  const titleId = useId();
  const showShortcuts = mode === "shortcuts";

  function close() {
    dialog.current.close();
    onModeChange(null);
  }

  function run(command) {
    if (command.id === "shortcuts") {
      onModeChange("shortcuts");
    } else {
      close();
      command.run();
    }
  }

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!mode) {
      if (element.open) element.close();
      return;
    }
    if (!element.open) element.showModal();
    (searchInput.current ?? shortcutList.current).focus({ preventScroll: true });
  }, [mode]);

  const handleGlobalShortcut = useEffectEvent(event => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.getModifierState("AltGraph")) return;
    const menuKey = matchesShortcut(event, shortcuts.commandMenu);
    const helpKey = matchesShortcut(event, shortcuts.shortcutHelp);
    const newTaskKey = matchesShortcut(event, shortcuts.newTask);
    if (!menuKey && !helpKey && !newTaskKey) return;
    if ([...document.querySelectorAll("dialog[open]")].some(element => element !== dialog.current)) return;

    event.preventDefault();
    if (event.repeat) return;
    if (newTaskKey) {
      if (mode) close();
      onNewTask();
    } else if (menuKey && mode === "commands") {
      searchInput.current.focus({ preventScroll: true });
    } else {
      onModeChange(helpKey ? "shortcuts" : "commands");
    }
  });

  useEffect(() => {
    const onKeyDown = event => handleGlobalShortcut(event);
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return <dialog className="workspace-command-dialog" ref={dialog} aria-labelledby={titleId}
    onKeyDown={event => {
      if (event.defaultPrevented) return;
      const closeKey = !event.nativeEvent.isComposing && event.keyCode !== 229 &&
        !event.getModifierState("AltGraph") && matchesShortcut(event, shortcuts.close, { allowExtraModifiers: true });
      // Suppress Escape's built-in key binding while keeping non-keyboard close requests available.
      if (closeKey || event.key === "Escape") event.preventDefault();
      if (!closeKey) return;
      event.stopPropagation();
      if (!event.repeat) close();
    }} onCancel={event => {
      event.preventDefault();
      close();
    }}>
    <header className="workspace-command-header">
      <h2 id={titleId}>{showShortcuts ? "键盘快捷键" : "命令菜单"}</h2>
      <button type="button" className="quiet" aria-label="关闭" onClick={close}>
        <X size={16} aria-hidden="true" />
      </button>
    </header>
    {mode === "commands" && <CommandSearch searchInput={searchInput} onRun={run} commands={[
      ...commands, { id: "shortcuts", label: "键盘快捷键", keywords: "帮助 按键 shortcuts help",
        shortcut: shortcutLabel(shortcuts.shortcutHelp) },
    ]} />}
    {showShortcuts && <dl className="workspace-shortcut-list" ref={shortcutList} tabIndex={0}>
      {shortcutHelpRows.map(({ label, shortcuts: bindings }) => <div key={label}>
        <dt>{label}</dt><dd><kbd>{bindings.map(binding => shortcutLabel(binding)).filter(Boolean).join(" / ")}</kbd></dd>
      </div>)}
    </dl>}
  </dialog>;
}
