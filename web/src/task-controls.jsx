import React from "react";
import { statusNames } from "./task-status.js";

export function cancelPath(assignmentId) {
  return `/api/assignments/${encodeURIComponent(assignmentId)}/cancel`;
}

export function stopPath(assignmentId) {
  return `/api/assignments/${encodeURIComponent(assignmentId)}/stop`;
}

export function StatusBadge({ state }) {
  return <span className={`badge ${state}`}>{statusNames[state] ?? state}</span>;
}

export function CancelQueued({ assignmentId, taskId, onCancel, cancellingPath, disabled }) {
  return <button type="button" className="quiet" disabled={disabled}
    onClick={() => onCancel(assignmentId, taskId)}>{cancellingPath === cancelPath(assignmentId) ? "取消中…" : "取消排队"}</button>;
}
