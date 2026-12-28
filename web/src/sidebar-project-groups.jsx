import React, { useState, useSyncExternalStore } from "react";
import { notifyError } from "./components/ui/toast.jsx";
import { moveProject, orderProjects } from "./sidebar-project-order.js";

// Like task pins, the project order belongs to this browser. One record per workstation.
const orderPrefix = "windrose.sidebar-project-order.v1.";
const dragType = "application/x-windrose-project";
const listeners = new Set();
// Orders this browser could not store. They stay in effect on this page.
const unsaved = new Map();
let savedOrders = readOrders();

function readOrders() {
  const orders = new Map();
  try {
    const storage = window.localStorage;
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (!key?.startsWith(orderPrefix)) continue;
      try {
        const ids = JSON.parse(storage.getItem(key));
        if (Array.isArray(ids)) orders.set(key.slice(orderPrefix.length), [...new Set(ids.filter(id => typeof id === "string"))]);
      } catch {}
    }
  } catch {}
  for (const [scope, ids] of unsaved) orders.set(scope, ids);
  return orders;
}

function publish(orders) {
  savedOrders = orders;
  for (const listener of listeners) listener();
}

function sync() {
  publish(readOrders());
}

function onStorage(event) {
  if (event.key === null || event.key.startsWith(orderPrefix)) sync();
}

function subscribe(listener) {
  if (!listeners.size) {
    // Another tab may have changed the order while nothing here was listening.
    savedOrders = readOrders();
    window.addEventListener("storage", onStorage);
    window.addEventListener("pageshow", sync);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("pageshow", sync);
  };
}

function saveOrder(scope, ids) {
  publish(new Map(savedOrders).set(scope, ids));
  try {
    localStorage.setItem(orderPrefix + scope, JSON.stringify(ids));
    unsaved.delete(scope);
  } catch {
    unsaved.set(scope, ids);
    notifyError("项目顺序暂存在此页面，刷新后可能丢失。");
  }
}

// Renders a workstation's project groups in the user's fixed order. `projectIds` lists every
// project in registration order, so a move also keeps the place of projects without tasks.
// `children(id, group, reorder)` renders one group; the heading takes `reorder`.
export function SidebarProjectGroups({ scope, projectIds, groups, children }) {
  const saved = useSyncExternalStore(subscribe, () => savedOrders).get(scope);
  const [drag, setDrag] = useState(null);
  const order = orderProjects([...new Set([...projectIds, ...groups.keys()])], saved);
  const visible = order.filter(id => groups.has(id));
  const move = (id, targetId) => saveOrder(scope, moveProject(order, id, targetId));
  const from = drag ? visible.indexOf(drag.id) : -1;
  return visible.map((id, index) => {
    const reorder = visible.length > 1 ? {
      up: index > 0 ? () => move(id, visible[index - 1]) : undefined,
      down: index < visible.length - 1 ? () => move(id, visible[index + 1]) : undefined,
      onDragStart(event) {
        event.dataTransfer.setData(dragType, id);
        event.dataTransfer.effectAllowed = "move";
        setDrag({ id, over: null });
      },
      onDragEnd: () => setDrag(null),
    } : undefined;
    const target = from >= 0 && from !== index;
    return <section className="task-group" key={id} data-dragging={drag?.id === id || undefined}
      data-drop={target && drag.over === id ? (from < index ? "after" : "before") : undefined}
      onDragOver={event => {
        if (from < 0) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        if (drag.over !== id) setDrag({ ...drag, over: id });
      }}
      onDrop={event => {
        if (from < 0) return;
        event.preventDefault();
        setDrag(null);
        if (target) move(drag.id, id);
      }}>{children(id, groups.get(id), reorder)}</section>;
  });
}
