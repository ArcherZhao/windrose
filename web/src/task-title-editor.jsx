import React, { useId, useLayoutEffect, useRef, useState } from "react";
import "./task-title-editor.css";

const titleLimit = 160;

async function saveTaskTitle({ cancelled, pending, edit, finish, attemptedTitle, setError, setSaving, onSave, input }, restoreFocus) {
  if (cancelled.current || pending.current || !edit) return;
  const nextTitle = edit.draft.trim();
  if (nextTitle === edit.initial.trim()) {
    finish(restoreFocus);
    return;
  }
  if (!nextTitle || nextTitle.length > titleLimit) {
    setError(nextTitle ? `任务标题最多 ${titleLimit} 个字符。` : "任务标题不能为空。");
    return;
  }
  pending.current = true;
  attemptedTitle.current = nextTitle;
  setSaving(true);
  setError("");
  try {
    await onSave(nextTitle, edit.expectedTitle);
    finish(restoreFocus && document.activeElement === input.current);
  } catch (failure) {
    setError(failure?.message || "标题保存失败，请重试。");
  } finally {
    pending.current = false;
    setSaving(false);
  }
}

export function TaskTitleEditor({ headingRef, title, savedTitle, editable, onSave }) {
  const [edit, setEdit] = useState(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const input = useRef(null);
  const button = useRef(null);
  const pending = useRef(false);
  const attemptedTitle = useRef(null);
  const cancelled = useRef(false);
  const focusButton = useRef(false);
  const errorId = useId();
  const editing = edit !== null;

  useLayoutEffect(() => {
    if (editing) {
      input.current?.focus({ preventScroll: true });
      input.current?.select();
    } else if (focusButton.current) {
      focusButton.current = false;
      button.current?.focus({ preventScroll: true });
    }
  }, [editing]);

  useLayoutEffect(() => {
    if (!edit || saving || attemptedTitle.current === null || attemptedTitle.current !== savedTitle) return;
    attemptedTitle.current = null;
    setError("");
    setEdit(edit.draft.trim() === savedTitle ? null : { ...edit, initial: savedTitle, expectedTitle: savedTitle });
  }, [edit, savedTitle, saving]);

  function startEditing() {
    // The server rejects every control and line-separator character, not only CR/LF.
    const initial = title.replace(/[\x00-\x1f\x7f\u0085\u2028\u2029]+/gu, " ");
    cancelled.current = false;
    attemptedTitle.current = null;
    setEdit({ initial, draft: initial, expectedTitle: savedTitle ?? null });
  }

  function finish(restoreFocus) {
    focusButton.current = restoreFocus;
    setError("");
    setEdit(null);
  }

  function save(restoreFocus) {
    return saveTaskTitle({ cancelled, pending, edit, finish, attemptedTitle, setError, setSaving, onSave, input }, restoreFocus);
  }

  return <h1 ref={headingRef} className={`workspace-title task-title${editing ? " task-title-editing" : ""}`}
    tabIndex={-1} title={editing ? undefined : title}>
    {editing ? <>
      <input className="task-title-input" ref={input} type="text" aria-label="任务标题"
        aria-invalid={Boolean(error)} aria-describedby={error ? errorId : undefined} aria-busy={saving || undefined}
        readOnly={saving} value={edit.draft} onChange={event => {
          setEdit({ ...edit, draft: event.currentTarget.value });
          setError("");
        }} onBlur={() => void save(false)} onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter") {
            event.preventDefault();
            void save(true);
          } else if (event.key === "Escape" && !pending.current) {
            event.preventDefault();
            event.stopPropagation();
            cancelled.current = true;
            finish(true);
          }
        }} />
      {error && <span className="task-title-error" id={errorId} role="alert">{error}</span>}
    </> : editable ? <button ref={button} type="button" className="task-title-button" onClick={startEditing}>
      <span>{title}</span>
    </button> : title}
  </h1>;
}
