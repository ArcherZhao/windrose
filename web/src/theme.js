// Appearance preference: "system" follows prefers-color-scheme, "light" and
// "dark" pin one theme through <html data-theme>. Tokens live in style.css.
const storageKey = "windrose.theme";
export const themeModes = ["system", "light", "dark"];
const themeColors = { light: "#ffffff", dark: "#111113" };

export function storedTheme() {
  try {
    const value = localStorage.getItem(storageKey);
    return themeModes.includes(value) ? value : "system";
  } catch {
    return "system";
  }
}

export function applyTheme(mode) {
  const root = document.documentElement;
  if (mode === "light" || mode === "dark") root.dataset.theme = mode;
  else delete root.dataset.theme;
  // The two theme-color tags carry media queries; a pinned theme overrides both.
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
    const scheme = meta.media.includes("light") ? "light" : "dark";
    meta.content = themeColors[mode === "system" ? scheme : mode];
  }
}

export function saveTheme(mode) {
  try {
    if (mode === "system") localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, mode);
  } catch {
    // Private mode or a full quota keeps the choice for this page only.
  }
  applyTheme(mode);
  window.dispatchEvent(new CustomEvent("windrose-theme", { detail: mode }));
}

export function nextTheme(mode) {
  return themeModes[(themeModes.indexOf(mode) + 1) % themeModes.length];
}
