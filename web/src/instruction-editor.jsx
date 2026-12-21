import React, { useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import {
  $createParagraphNode, $createRangeSelection, $createTextNode, $generateNodesFromRawText, $getRoot,
  $getSelection, $getState, $isRangeSelection, $isTextNode, $setSelection, $setState, BEFORE_INPUT_COMMAND,
  CLEAR_HISTORY_COMMAND, COMMAND_PRIORITY_HIGH, createState, HISTORY_PUSH_TAG, PASTE_COMMAND, SKIP_DOM_SELECTION_TAG,
  SKIP_SCROLL_INTO_VIEW_TAG, TextNode,
} from "lexical";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { createEmptyHistoryState, HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin";
import { sameFileReferenceBinding } from "../../src/instruction-parts.ts";
import { instructionLimit } from "./composer-draft.js";

const restoreTag = "windrose-restore-instruction";
const emptySelection = { start: 0, end: 0, direction: "none" };
const fileBindingState = createState("fileReferenceBinding", { parse: parseFileBinding, isEqual: sameFileReferenceBinding });

function parseFileBinding(value) {
  const { workstationUuid, projectId, directoryToken } = value ?? {};
  if (![workstationUuid, projectId, directoryToken].every(field => typeof field === "string" && field)) return undefined;
  return Object.freeze({ workstationUuid, projectId, directoryToken });
}

class ProjectFileNode extends TextNode {
  static getType() { return "project-file"; }

  static clone(node) { return new ProjectFileNode(node.__text, node.__key); }

  static importJSON(serialized) {
    return $createProjectFileNode(serialized.text).updateFromJSON(serialized).setMode("token");
  }

  createDOM(config) {
    const element = super.createDOM(config);
    const path = this.getTextContent();
    element.classList.add("instruction-project-file");
    element.dataset.projectFile = path;
    element.title = path;
    return element;
  }

  isTextEntity() { return true; }
  canInsertTextBefore() { return false; }
  canInsertTextAfter() { return false; }
}

function $createProjectFileNode(path, binding) {
  return $setState(new ProjectFileNode(path).setMode("token"), fileBindingState, binding);
}

function $nodes(parts, binding) {
  return parts.flatMap(part => part.type === "project_file"
    ? [$createProjectFileNode(part.path, binding)] : $generateNodesFromRawText(part.text));
}

function $writeDraft(draft) {
  const paragraph = $createParagraphNode();
  paragraph.append(...$nodes(draft?.instructionParts ?? [{ type: "text", text: draft?.instruction ?? "" }],
    parseFileBinding(draft?.fileReferenceBinding)));
  $getRoot().clear().append(paragraph);
  return paragraph;
}

// The editor uses plain-text paragraphs, where both a block boundary and a line-break node project to one LF.
function $measureDocument() {
  let offset = 0;
  const instructionParts = [];
  let hasReference = false;
  let fileReferenceBinding;
  function appendText(text) {
    if (!text) return;
    const previous = instructionParts.at(-1);
    if (previous?.type === "text") previous.text += text;
    else instructionParts.push({ type: "text", text });
  }
  const paragraphs = $getRoot().getChildren().map((paragraph, index) => {
    if (index) {
      appendText("\n");
      offset += 1;
    }
    const start = offset;
    const items = paragraph.getChildren().map(node => {
      const value = node.getTextContent();
      const isReference = node instanceof ProjectFileNode;
      const item = { node, start: offset, end: offset + value.length, isReference };
      offset = item.end;
      if (isReference) {
        const binding = $getState(node, fileBindingState);
        if (!hasReference) fileReferenceBinding = binding;
        else if (!sameFileReferenceBinding(fileReferenceBinding, binding)) fileReferenceBinding = undefined;
        hasReference = true;
        instructionParts.push({ type: "project_file", path: value });
      } else appendText(value);
      return item;
    });
    return { key: paragraph.getKey(), items, start, end: offset };
  });
  const instruction = instructionParts.map(part => part.type === "text" ? part.text : part.path).join("");
  return { paragraphs, payload: { instruction, ...(hasReference ? { instructionParts } : {}),
    ...(fileReferenceBinding ? { fileReferenceBinding } : {}) } };
}

function offsetOfPoint(paragraphs, point) {
  if (point.key === "root") return paragraphs[point.offset]?.start ?? paragraphs.at(-1)?.end ?? 0;
  for (const paragraph of paragraphs) {
    if (point.key === paragraph.key) return paragraph.items[point.offset]?.start ?? paragraph.end;
    const item = paragraph.items.find(entry => entry.node.getKey() === point.key);
    if (item) return item.start + point.offset;
  }
  return 0;
}

function $readSelection(paragraphs) {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return null;
  const anchor = offsetOfPoint(paragraphs, selection.anchor);
  const focus = offsetOfPoint(paragraphs, selection.focus);
  return { start: Math.min(anchor, focus), end: Math.max(anchor, focus),
    direction: anchor === focus ? "none" : anchor > focus ? "backward" : "forward" };
}

function setPoint(point, paragraphs, offset, snapForward) {
  const paragraph = paragraphs.find(entry => offset <= entry.end) ?? paragraphs.at(-1);
  const { key, items } = paragraph;
  const index = items.findIndex(item => offset < item.end);
  if (index === -1) return point.set(key, items.length, "element");
  const item = items[index];
  if (!item.isReference && $isTextNode(item.node)) return point.set(item.node.getKey(), offset - item.start, "text");
  point.set(key, index + (snapForward && offset > item.start ? 1 : 0), "element");
}

function $selectOffsets(paragraphs, { start, end, direction }) {
  const selection = $createRangeSelection();
  const backward = direction === "backward";
  setPoint(backward ? selection.focus : selection.anchor, paragraphs, start, start === end);
  setPoint(backward ? selection.anchor : selection.focus, paragraphs, end, true);
  $setSelection(selection);
  return selection;
}

function sameSelection(left, right) {
  return left.start === right.start && left.end === right.end && left.direction === right.direction;
}

function exceedsLimit(instruction, { start, end }, added) {
  return instruction.length - (end - start) + added > instructionLimit;
}

function textLength(text) {
  return text.replace(/\r\n?/gu, "\n").length;
}

// Lexical's external history state is an imperative history object shared with HistoryPlugin.
function resetEditorHistory(history, editor, editorState) {
  history.current = { editor, editorState };
}

function EditorSurface({ apiRef, elementRef, draftKey, placeholder, onUpdate, onLimit, ...attributes }) {
  const [editor] = useLexicalComposerContext();
  const [history] = useState(createEmptyHistoryState);
  const latestSelection = useRef(emptySelection);
  const observers = useRef({ onUpdate, onLimit });
  useLayoutEffect(() => { observers.current = { onUpdate, onLimit }; }, [onUpdate, onLimit]);

  useLayoutEffect(() => {
    let previous = editor.getEditorState();
    let previousDocument = previous.read($measureDocument);
    resetEditorHistory(history, editor, previous);
    const reject = event => {
      event.preventDefault();
      observers.current.onLimit?.();
      return true;
    };
    const removeBeforeInput = editor.registerCommand(BEFORE_INPUT_COMMAND, event => {
      if (event.inputType !== "insertText" || typeof event.data !== "string") return false;
      const root = editor.getRootElement();
      const selection = root?.ownerDocument.getSelection();
      const wholeEditor = root && selection?.anchorNode === root && selection.focusNode === root &&
        Math.abs(selection.anchorOffset - selection.focusOffset) === root.childNodes.length;
      const added = textLength(event.data);
      if (!wholeEditor && previousDocument.payload.instruction.length + added <= instructionLimit) return false;
      const { paragraphs, payload } = $measureDocument();
      const range = wholeEditor ? { start: 0, end: payload.instruction.length } : $readSelection(paragraphs);
      if (range && exceedsLimit(payload.instruction, range, added)) return reject(event);
      if (!wholeEditor) return false;
      // Programmatic whole-editor selection may use root offsets instead of points inside the paragraph.
      event.preventDefault();
      $selectOffsets(paragraphs, range).insertRawText(event.data);
      return true;
    }, COMMAND_PRIORITY_HIGH);
    const removePaste = editor.registerCommand(PASTE_COMMAND, event => {
      const clipboard = event.clipboardData;
      const text = clipboard?.getData("text/plain") || clipboard?.getData("text/uri-list");
      if (!text) return false;
      const { paragraphs, payload } = $measureDocument();
      const range = $readSelection(paragraphs);
      return range && exceedsLimit(payload.instruction, range, textLength(text)) ? reject(event) : false;
    }, COMMAND_PRIORITY_HIGH);
    const removeUpdate = editor.registerUpdateListener(({ editorState, prevEditorState, dirtyElements, dirtyLeaves, tags }) => {
      const { document, selection } = editorState.read(() => {
        const document = prevEditorState === previous && !dirtyElements.size && !dirtyLeaves.size
          ? previousDocument : $measureDocument();
        return { document, selection: $readSelection(document.paragraphs) };
      });
      const { payload } = document;
      const previousPayload = previousDocument.payload;
      if (payload.instruction.length > instructionLimit) {
        if (!editor.isComposing()) {
          editor.setEditorState(previous, { tag: restoreTag });
          observers.current.onLimit?.();
        }
        return;
      }
      const changed = payload !== previousPayload && (payload.instruction !== previousPayload.instruction ||
        !sameFileReferenceBinding(payload.fileReferenceBinding, previousPayload.fileReferenceBinding) ||
        JSON.stringify(payload.instructionParts) !== JSON.stringify(previousPayload.instructionParts));
      previous = editorState;
      previousDocument = document;
      const selectionChanged = selection && !sameSelection(selection, latestSelection.current);
      if (selectionChanged) latestSelection.current = selection;
      if (!tags.has(restoreTag) && (changed || selectionChanged)) {
        observers.current.onUpdate?.(payload, latestSelection.current, changed);
      }
    });
    return () => {
      removeBeforeInput();
      removePaste();
      removeUpdate();
    };
  }, [editor, history]);

  useImperativeHandle(apiRef, () => Object.defineProperty({
    focus(options) {
      const root = editor.getRootElement();
      if (!root || root.ownerDocument.activeElement === root) return;
      const selection = latestSelection.current;
      root.focus(options);
      editor.update(() => { $selectOffsets($measureDocument().paragraphs, selection); }, {
        discrete: true, tag: options?.preventScroll ? SKIP_SCROLL_INTO_VIEW_TAG : undefined,
      });
    },
    read() { return editor.read(() => $measureDocument().payload); },
    write(draft) {
      const root = editor.getRootElement();
      editor.update(() => { $writeDraft(draft).selectEnd(); }, {
        discrete: true, tag: root?.ownerDocument.activeElement === root
          ? [restoreTag, SKIP_SCROLL_INTO_VIEW_TAG] : [restoreTag, SKIP_DOM_SELECTION_TAG],
      });
      editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
      resetEditorHistory(history, editor, editor.getEditorState());
    },
    getSelection() {
      return editor.read(() => $readSelection($measureDocument().paragraphs) ?? latestSelection.current);
    },
    setSelection(start, end = start, direction = "none") {
      editor.update(() => { $selectOffsets($measureDocument().paragraphs, { start, end, direction }); }, { discrete: true });
    },
    replace(start, end, textOrParts, binding) {
      const parts = typeof textOrParts === "string" ? [{ type: "text", text: textOrParts }] : textOrParts;
      let applied = false;
      editor.update(() => {
        const { paragraphs, payload } = $measureDocument();
        if (start < 0 || start > end || end > payload.instruction.length) return;
        const added = parts.reduce((length, part) => length + (part.type === "text" ? textLength(part.text) : part.path.length), 0);
        if (exceedsLimit(payload.instruction, { start, end }, added)) return;
        const selection = $selectOffsets(paragraphs, { start, end });
        if (added) selection.insertNodes($nodes(parts, parseFileBinding(binding)));
        else selection.removeText();
        applied = true;
      }, { discrete: true, tag: HISTORY_PUSH_TAG });
      return applied;
    },
    convertReferences() {
      editor.update(() => {
        const { paragraphs } = $measureDocument();
        const selection = $readSelection(paragraphs) ?? latestSelection.current;
        for (const item of paragraphs.flatMap(paragraph => paragraph.items)) {
          if (item.isReference) item.node.replace($createTextNode(item.node.getTextContent()));
        }
        $selectOffsets($measureDocument().paragraphs, selection);
      }, { discrete: true, tag: [HISTORY_PUSH_TAG, SKIP_DOM_SELECTION_TAG] });
    },
  }, "element", { get: () => editor.getRootElement(), enumerable: true, configurable: true }), [editor, history]);

  return <div className="instruction-editor">
    <PlainTextPlugin ErrorBoundary={LexicalErrorBoundary} contentEditable={<ContentEditable
      ref={elementRef} className="instruction-editor-control" role="textbox" aria-label="指令" aria-multiline="true"
      aria-required="true" data-slot="input-group-control" data-draft-key={draftKey}
      aria-placeholder={placeholder} placeholder={placeholder ? <span className="instruction-editor-placeholder">{placeholder}</span> : null}
      {...attributes} />} />
    <HistoryPlugin externalHistoryState={history} />
  </div>;
}

export function InstructionEditor({ ref, initialDraft, ...props }) {
  return <LexicalComposer initialConfig={{ namespace: "WindroseInstruction", nodes: [ProjectFileNode],
    editorState: () => { $writeDraft(initialDraft); }, onError: error => { throw error; } }}>
    <EditorSurface apiRef={ref} {...props} />
  </LexicalComposer>;
}
