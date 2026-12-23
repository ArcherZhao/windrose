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
function markPointerFocus(element) {
  if (element && element !== root && element !== document.body) {
    element.toggleAttribute("data-pointer-focus", pointerInput);
  }
}
window.addEventListener("pointerdown", () => {
  pointerInput = true;
  // The pointer may land on an already focused field without a new focusin.
  markPointerFocus(document.activeElement);
}, true);
// Only focus navigation switches to keyboard mode; typing or pressing Enter in a field
// reached with a pointer must not light up whatever the app focuses next.
window.addEventListener("keydown", event => {
  if (event.key === "Tab") {
    pointerInput = false;
    markPointerFocus(document.activeElement);
  }
}, true);
// Mark just the focused element so changing input mode cannot invalidate the entire document.
window.addEventListener("focusin", event => {
  markPointerFocus(event.target);
}, true);
window.addEventListener("focusout", event => {
  event.target.removeAttribute("data-pointer-focus");
}, true);

createRoot(document.getElementById("root")).render(
  <ToastProvider><Workspace /></ToastProvider>,
);
