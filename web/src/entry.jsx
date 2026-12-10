import React from "react";
import { createRoot } from "react-dom/client";
import { Workspace } from "./main.jsx";
import { ToastProvider } from "./components/ui/toast.jsx";
import { applyTheme, storedTheme } from "./theme.js";
import { restoreSidebarCollapsed } from "./sidebar-chrome.jsx";

applyTheme(storedTheme());
restoreSidebarCollapsed();

const root = document.documentElement;
if (navigator.standalone === true) root.classList.add("ios-standalone");

let pointerInput = false;
window.addEventListener("pointerdown", () => {
  pointerInput = true;
  root.setAttribute("data-pointer-focus", "");
}, true);
window.addEventListener("keydown", event => {
  if (!event.isComposing && !["Alt", "Control", "Meta", "Shift"].includes(event.key)) pointerInput = false;
}, true);
// Typing in a field clicked with a pointer keeps its current focus styling.
window.addEventListener("focusin", () => {
  root.toggleAttribute("data-pointer-focus", pointerInput);
}, true);

createRoot(document.getElementById("root")).render(
  <ToastProvider><Workspace /></ToastProvider>,
);
