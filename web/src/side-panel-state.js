// State of one task's right panel:
//   open   the user's own choice; undefined follows the default
//   tab    "graph" | "changes" | "files" | "extra"
//   extra  the single temporary view, { kind: "evidence" | "document", ... }
//   back   the tab shown before the temporary view, or null when the panel was closed
//   before the value of `open` to return to when the panel was opened only for that view
export const emptyPanel = Object.freeze({});

/** The tab to show, given the ones available now. */
export function currentTab({ tab }, tabs) {
  return tabs.includes(tab) ? tab : tabs.find(item => item !== "extra") ?? tabs[0] ?? null;
}

export function openPanel(state, tab) {
  return { ...state, open: true, tab };
}

export function closePanel(state) {
  return { ...state, open: false };
}

/** `shown` is the tab on screen, or null while the panel is closed. */
export function openExtra(state, extra, shown) {
  return { ...state, open: true, tab: "extra", extra,
    ...(shown === "extra" ? {} : { back: shown, before: state.open }) };
}

/** Closes the temporary view, and the whole panel if it was opened only for that view. */
export function closeExtra(state) {
  const { extra, back, before, ...rest } = state;
  if (state.tab !== "extra") return rest;
  return back ? { ...rest, tab: back } : { ...rest, tab: undefined, open: before };
}
