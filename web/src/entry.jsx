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
// Only focus navigation switches to keyboard mode; typing or pressing Enter in a field
// reached with a pointer must not light up whatever the app focuses next.
window.addEventListener("keydown", event => {
  if (event.key === "Tab") pointerInput = false;
}, true);
// Typing in a field clicked with a pointer keeps its current focus styling.
window.addEventListener("focusin", () => {
  root.toggleAttribute("data-pointer-focus", pointerInput);
}, true);

createRoot(document.getElementById("root")).render(
  <ToastProvider><Workspace /></ToastProvider>,
);
