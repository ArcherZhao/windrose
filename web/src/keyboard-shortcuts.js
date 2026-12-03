const modifierFlags = [
  ["Alt", "altKey"],
  ["Control", "ctrlKey"],
  ["Meta", "metaKey"],
  ["Shift", "shiftKey"],
];

const keyLabels = {
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  Control: "Ctrl",
  Escape: "Esc",
};

const appleModifierLabels = { Alt: "⌥", Control: "⌃", Meta: "⌘", Shift: "⇧" };

function defineShortcut(chords, options = {}) {
  const bindings = chords.map(chord => {
    const parts = chord.split("+");
    return { chord, key: parts.at(-1), modifiers: parts.slice(0, -1) };
  });
  return { bindings, ...options };
}

export const shortcuts = {
  commandMenu: defineShortcut(["Meta+K", "Control+K"], { showsPlatformModifier: true }),
  shortcutHelp: defineShortcut(["Meta+/", "Control+/"], { showsPlatformModifier: true, allowsShift: true }),
  newTask: defineShortcut(["Meta+Alt+N", "Control+Alt+N"], { showsPlatformModifier: true, allowsDeadKey: true }),
  dispatch: defineShortcut(["Enter"]),
  forceDispatch: defineShortcut(["Meta+Enter"], { showsPlatformModifier: true }),
  controlNewline: defineShortcut(["Control+Enter"]),
  shiftNewline: defineShortcut(["Shift+Enter"]),
  altNewline: defineShortcut(["Alt+Enter"]),
  previousOption: defineShortcut(["ArrowUp"]),
  nextOption: defineShortcut(["ArrowDown"]),
  confirmOption: defineShortcut(["Enter"]),
  close: defineShortcut(["Escape"]),
  narrowSidebar: defineShortcut(["ArrowLeft"]),
  widenSidebar: defineShortcut(["ArrowRight"]),
  minSidebar: defineShortcut(["Home"]),
  maxSidebar: defineShortcut(["End"]),
};

export const shortcutHelpRows = [
  { label: "打开命令菜单", shortcuts: [shortcuts.commandMenu] },
  { label: "查看键盘快捷键", shortcuts: [shortcuts.shortcutHelp] },
  { label: "新任务", shortcuts: [shortcuts.newTask] },
  { label: "派发指令", shortcuts: [shortcuts.dispatch, shortcuts.forceDispatch] },
  { label: "在指令框内换行", shortcuts: [shortcuts.shiftNewline, shortcuts.controlNewline, shortcuts.altNewline] },
  { label: "选择命令或文件候选", shortcuts: [shortcuts.previousOption, shortcuts.nextOption] },
  { label: "确认命令或文件候选", shortcuts: [shortcuts.confirmOption] },
  { label: "聚焦侧栏分隔条后调整宽度", shortcuts: [shortcuts.narrowSidebar, shortcuts.widenSidebar] },
  { label: "将侧栏缩到最窄或拉到最宽", shortcuts: [shortcuts.minSidebar, shortcuts.maxSidebar] },
  { label: "关闭菜单或弹层", shortcuts: [shortcuts.close] },
];

export function matchesShortcut(event, shortcut, { allowExtraModifiers = false } = {}) {
  const pressedKey = event.key.toLowerCase();
  return shortcut.bindings.some(({ key, modifiers }) => {
    const matchesKey = pressedKey === key.toLowerCase() ||
      (shortcut.allowsDeadKey && pressedKey === "dead" && event.code === `Key${key.toUpperCase()}`);
    if (!matchesKey) return false;
    return modifierFlags.every(([modifier, flag]) => {
      if (modifiers.includes(modifier)) return Boolean(event[flag]);
      return !event[flag] || allowExtraModifiers || (modifier === "Shift" && shortcut.allowsShift);
    });
  });
}

export function shortcutLabel(shortcut, platform = globalThis.navigator?.platform ?? "") {
  const applePlatform = /Mac|iPhone|iPad/.test(platform);
  const bindings = shortcut.showsPlatformModifier
    ? shortcut.bindings.filter(({ modifiers }) => !modifiers.includes(applePlatform ? "Control" : "Meta"))
    : shortcut.bindings;
  return bindings.map(({ key, modifiers }) => {
    const label = keyLabels[key] ?? key;
    if (applePlatform && modifiers.includes("Meta")) {
      return modifiers.map(modifier => appleModifierLabels[modifier]).join("") + label;
    }
    return [...modifiers.map(modifier => keyLabels[modifier] ?? modifier), label].join("+");
  }).join(" / ");
}

export function shortcutAria(...shortcuts) {
  return shortcuts.flatMap(({ bindings }) => bindings.map(({ chord }) => chord)).join(" ");
}
