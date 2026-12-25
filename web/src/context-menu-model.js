// Menu entries are { key, label, onSelect, disabled?, danger?, items? } grouped into
// arrays; the menu draws a separator between non-empty groups. Falsy entries are
// dropped so callers can write `condition && entry`.
export function compactGroups(groups) {
  return (groups ?? []).map(group => (group || []).flatMap(entry => {
    if (!entry) return [];
    if (!entry.items) return [entry];
    const items = compactGroups(entry.items);
    return items.length ? [{ ...entry, items }] : [];
  })).filter(group => group.length);
}

const point = (x, y) => ({
  getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }),
});

// A keyboard-opened menu (the menu key, Shift+F10) sits under the focused element;
// a pointer-opened one at the pointer.
export function menuAnchor({ keyboard, clientX, clientY, element }) {
  if (!keyboard && (clientX || clientY)) return point(clientX, clientY);
  const rect = element?.getBoundingClientRect?.();
  return rect ? point(rect.left + Math.min(16, rect.width / 2), rect.bottom) : point(clientX ?? 0, clientY ?? 0);
}

export function absoluteLink(href, base = globalThis.location?.href) {
  try { return new URL(href, base).href; }
  catch { return href; }
}

export function selectionContains(range, x, y) {
  if (!range) return false;
  return Array.from(range.getClientRects?.() ?? []).some(rect =>
    x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom);
}

const titleLimit = 160;

// The server rejects control and line-separator characters, so editing starts from
// a title with them folded into spaces.
export function editableTaskTitle(title) {
  return (title ?? "").replace(/[\x00-\x1f\x7f\u0085\u2028\u2029]+/gu, " ");
}

export function taskTitleProblem(title) {
  const trimmed = title.trim();
  if (!trimmed) return "任务标题不能为空。";
  if (trimmed.length > titleLimit) return `任务标题最多 ${titleLimit} 个字符。`;
  return "";
}

export function deleteTaskPrompt(title, archived) {
  const name = title?.replace(/\s+/g, " ").trim() || "未命名任务";
  return archived ? `删除「${name}」？删除后无法在 Windrose 恢复。`
    : `删除「${name}」？\n任务会先归档再删除，删除后无法在 Windrose 恢复。`;
}

// One list of task actions for both the row's "⋯" menu and its context menu.
export function taskRowGroups({ open, openInNewTab, copyLink, pinned, onTogglePin, rename, newTask, merge, archive, remove }) {
  return compactGroups([
    [
      open && { key: "open", label: "打开", onSelect: open },
      openInNewTab && { key: "open-tab", label: "在新标签页打开", onSelect: openInNewTab },
      copyLink && { key: "copy-link", label: "复制任务链接", onSelect: copyLink },
    ],
    [
      onTogglePin && { key: "pin", label: pinned ? "取消置顶" : "置顶", onSelect: onTogglePin },
      rename && { key: "rename", label: "重命名", disabled: rename.disabled, onSelect: rename.run },
      newTask && { key: "new-task", label: newTask.label, onSelect: newTask.run },
      merge && { key: "merge", label: "并入任务…", disabled: merge.disabled, onSelect: merge.run },
    ],
    [
      archive && { key: "archive", label: archive.blocked ? "归档（有待处理项）" : "归档",
        disabled: archive.disabled, onSelect: archive.run },
      remove && { key: "delete", label: remove.blocked ? "删除（有待处理项）" : "删除…", danger: true,
        disabled: remove.disabled, onSelect: remove.run },
    ],
  ]);
}
