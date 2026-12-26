import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import FileText from "lucide-react/icons/file-text";
import FolderOpen from "lucide-react/icons/folder-open";
import Image from "lucide-react/icons/image";
import Plus from "lucide-react/icons/plus";
import X from "lucide-react/icons/x";
import { projectFileReferenceLimit, projectInstruction, sameFileReferenceBinding } from "../../src/instruction-parts.ts";
import { inputImageByteLimit, readInputImage } from "../../src/server/input-image.ts";
import {
  Attachment, AttachmentAction, AttachmentActions, AttachmentContent, AttachmentDescription, AttachmentMedia, AttachmentTitle,
} from "./components/ui/attachment.tsx";
import { InputGroup, InputGroupAddon, InputGroupButton } from "./components/ui/input-group.tsx";
import { InlineNotice } from "./components/ui/inline-notice.jsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./components/ui/dropdown-menu.tsx";
import { ComposerImagePreview } from "./composer-image-preview.jsx";
import { ComposerPopover } from "./composer-popover.jsx";
import { InstructionEditor } from "./instruction-editor.jsx";
import { expectedWorkstationHeader } from "./memory-client.js";
import { resizeComposerImage, resizeSourceByteLimit } from "./composer-image.js";
import { useDraftValue } from "./use-draft.js";
import { instructionLimit, setDraft } from "./composer-draft.js";
import { matchesShortcut, shortcutAria, shortcuts } from "./keyboard-shortcuts.js";
import "./prompt-input.css";

const fileQueryLimit = 512;
const textFileByteLimit = 32 * 1024;
const screenshotMimeTypes = "image/png,image/jpeg";
const textFileExtensions = ".txt,.log,.md,.csv";
const isTextFile = name => /\.(?:txt|log|md|csv)$/iu.test(name);

function formatTextFile({ name, text }) {
  const backticks = Math.max(2, ...(text.match(/`+/gu) ?? []).map(run => run.length));
  const tildes = Math.max(2, ...(text.match(/~+/gu) ?? []).map(run => run.length));
  const fence = backticks <= tildes ? "`".repeat(backticks + 1) : "~".repeat(tildes + 1);
  return `引用文件 ${JSON.stringify(name)}\n${fence}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
}

export function imageSize(byteLength) {
  return byteLength < 1024 ? `${byteLength} B` : `${Math.ceil(byteLength / 1024)} KiB`;
}

function mentionAtCaret({ instruction: value, instructionParts }, { start: end, end: selectionEnd }) {
  if (end !== selectionEnd) return null;
  let from = Math.max(0, end - fileQueryLimit - 1);
  let position = 0;
  for (const part of instructionParts ?? []) {
    if (position >= end) break;
    if (part.type === "project_file") {
      position += part.path.length;
      if (position > end) return null;
      from = Math.max(from, position);
    } else position += part.text.length;
  }
  const tail = value.slice(from, end);
  const lineBreak = Math.max(tail.lastIndexOf("\n"), tail.lastIndexOf("\r"));
  for (let offset = tail.lastIndexOf("@"); offset > lineBreak; offset = offset ? tail.lastIndexOf("@", offset - 1) : -1) {
    const start = from + offset;
    if (start === 0 || /[\s(（\[「“：:，,、。]/u.test(value[start - 1])) return { start, end, query: tail.slice(offset + 1) };
  }
  return null;
}

function useFileSuggestions(api, scope, projectId, workstationUuid, query) {
  const [response, setResponse] = useState(null);
  useEffect(() => {
    if (!projectId || query == null) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const search = new URLSearchParams({ q: query });
      api(`/api/projects/${encodeURIComponent(projectId)}/files?${search}`, {
        ...(workstationUuid ? { headers: { [expectedWorkstationHeader]: workstationUuid } } : {}),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
      }).then(data => {
        if (controller.signal.aborted) return;
        if (!Array.isArray(data.entries)) throw new Error("工作机未返回文件候选。");
        const binding = data.fileReferenceBinding;
        const fileReferenceBinding = binding?.workstationUuid === workstationUuid && binding?.projectId === projectId &&
          /^[a-f0-9]{64}$/u.test(binding.directoryToken) ? binding : undefined;
        setResponse({ scope, projectId, query, entries: data.entries, truncated: data.truncated, fileReferenceBinding });
      }).catch(error => {
        if (!controller.signal.aborted) setResponse({ scope, projectId, query, error: error.message });
      });
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, scope, projectId, workstationUuid, query]);
  return response?.scope === scope && response?.projectId === projectId && response.query === query ? response : null;
}

function drawThumbnail(bitmap, context, element, disposed) {
  try {
    if (!disposed) context.drawImage(bitmap, (element.width - bitmap.width) / 2, (element.height - bitmap.height) / 2);
  } finally {
    bitmap.close();
  }
}

function ImageThumbnail({ image }) {
  const canvas = useRef(null);

  useEffect(() => {
    const element = canvas.current;
    const context = element.getContext("2d");
    if (!context || !globalThis.createImageBitmap) return;
    const scale = Math.min(element.width / image.width, element.height / image.height, 1);
    const resizeWidth = Math.max(1, Math.round(image.width * scale));
    const resizeHeight = Math.max(1, Math.round(image.height * scale));
    let disposed = false;
    context.clearRect(0, 0, element.width, element.height);
    createImageBitmap(image.file, { resizeWidth, resizeHeight }).then(bitmap => {
      drawThumbnail(bitmap, context, element, disposed);
    }).catch(() => { /* A filename remains available if preview cannot be rendered. */ });
    return () => { disposed = true; };
  }, [image]);

  return <canvas ref={canvas} width="96" height="64" className="composer-thumbnail" aria-label="截图预览" role="img" />;
}

async function readTextPreview(file) {
  const bytes = await file.arrayBuffer();
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    .replace(/\r\n?/gu, "\n").replace(/\u001b\[[0-9:;]*m/gu, "");
  return text;
}

async function prepareResizedImage(file, mimeType, isCurrent) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!isCurrent()) return;
  if (!readInputImage(bytes, mimeType, resizeSourceByteLimit)) {
    throw new Error("原图格式或尺寸无效，截图限 1200 万像素。");
  }
  const resized = await resizeComposerImage(file, isCurrent);
  if (!isCurrent()) return;
  const output = new Uint8Array(await resized.arrayBuffer());
  if (!isCurrent()) return;
  const dimensions = readInputImage(output, resized.type);
  if (!dimensions) throw new Error("无法生成可用的截图副本，请裁剪后重试。");
  return { file: resized, mimeType: resized.type, ...dimensions, isResized: true };
}

function DraftInstructionEditor({ drafts, draftKey, ...props }) {
  // Lexical consumes the draft only on mount. Subsequent edits are delivered
  // by the editor itself, and restores explicitly write the selected revision.
  const [initialDraft] = useState(() => {
    const draft = drafts.get(draftKey);
    return { instruction: draft?.instruction, instructionParts: draft?.instructionParts, fileReferenceBinding: draft?.fileReferenceBinding };
  });
  return <InstructionEditor {...props} draftKey={draftKey} initialDraft={initialDraft} />;
}

export function ComposerInput({ api, draftKey, draftRestoreGenerations, drafts, hasDraftImageRoom, inputRef, editorAnchor, projectId, placeholder, busy, imageCapability, imageConnection, textOnly = false,
  uploadingImage, checkingImage, setImageCheck, setTextCheck, contextControls, footer, onDraftPresenceChange, onTextDraftChange,
  activeOverlay, setOverlay, overlayScope, workstationUuid, canReferenceProjectFiles, instructionInvalid }) {
  const [fileQuery, setFileQuery] = useState(null);
  const mention = activeOverlay === "files" ? fileQuery : null;
  const [selectedIndex, setSelectedIndex] = useState(0);
  const menuOpen = activeOverlay === "menu";
  const [error, setError] = useState("");
  const [textPreview, setTextPreview] = useState(null);
  const [readingText, setReadingText] = useState(false);
  const [candidate, setCandidate] = useState(null);
  const [largePreview, setLargePreview] = useState(null);
  const [resizing, setResizing] = useState(false);
  const filePicker = useRef(null);
  const searchInput = useRef(null);
  const movingToFileSearch = useRef(false);
  const selectedOption = useRef(null);
  const imageAttempt = useRef(0);
  const textAttempt = useRef(0);
  const listId = useId();
  const filePanelId = useId();
  const previewTitleId = useId();
  const composing = useRef(false);
  const image = useDraftValue(drafts, draftKey, draft => draft?.image);
  const uploadError = useDraftValue(drafts, draftKey, draft => draft?.uploadError);
  const restoreGeneration = useDraftValue(draftRestoreGenerations, draftKey);
  const sameRestoredDraft = () => draftRestoreGenerations.current.get(draftKey) === restoreGeneration;
  const response = useFileSuggestions(api, overlayScope, projectId, workstationUuid, mention?.query);
  const entries = response?.entries ?? [];
  const selected = entries[selectedIndex];

  useLayoutEffect(() => {
    setError("");
    setTextPreview(null);
    setReadingText(false);
    setCandidate(null);
    setLargePreview(null);
    setResizing(false);
    composing.current = false;
    return () => {
      imageAttempt.current += 1;
      textAttempt.current += 1;
      setImageCheck(key => key === draftKey ? null : key);
      setTextCheck(key => key === draftKey ? null : key);
    };
  }, [draftKey, restoreGeneration, setImageCheck, setTextCheck]);
  useEffect(() => {
    const option = selectedOption.current;
    const list = option?.parentElement;
    if (!list) return;
    const bounds = list.getBoundingClientRect();
    const row = option.getBoundingClientRect();
    if (row.top < bounds.top) list.scrollTop -= bounds.top - row.top;
    else if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
  }, [selected]);

  function updateMention(next) {
    const sameStart = next?.start === mention?.start;
    const sameEnd = next?.end === mention?.end;
    const sameQuery = next?.query === mention?.query;
    if (sameStart && sameEnd && sameQuery && !mention?.picker) return;
    setFileQuery(next);
    if (next) setOverlay("files");
    else if (mention) setOverlay(null);
    setSelectedIndex(0);
  }

  function closeFileSearch(restoreFocus) {
    setFileQuery(null);
    setOverlay(null);
    const input = inputRef.current;
    if (restoreFocus && input) {
      input.focus({ preventScroll: true });
      if (mention?.picker) input.setSelection(mention.start, mention.end, mention.direction);
    }
  }

  function editDraft(changes) {
    const previous = drafts.current.get(draftKey);
    const next = setDraft(drafts.current, draftKey, changes);
    const hasDraft = Boolean(next.instruction || next.image || next.dispatch);
    if (Boolean(previous) !== hasDraft) onDraftPresenceChange(hasDraft);
  }

  function updateInstruction({ instruction, instructionParts, fileReferenceBinding }) {
    editDraft({ instruction, instructionParts, fileReferenceBinding });
    setError("");
    onTextDraftChange(drafts.current.get(draftKey));
  }

  function replaceText(input, value, start, end, binding) {
    const text = typeof value === "string" ? value : projectInstruction(value);
    if (input.read().instruction.length + text.length - (end - start) > instructionLimit) {
      setError(`指令不能超过 ${instructionLimit.toLocaleString("zh-CN")} 个字符。`);
      return false;
    }
    input.focus({ preventScroll: true });
    return input.replace(start, end, value, binding);
  }

  function insertFile(input, path, start, end, prefix = "", suffix = "") {
    // Quoting keeps spaces readable and a leading path from being taken for a slash command.
    if (path.startsWith("/")) {
      return replaceText(input, prefix + (path.includes("`") ? JSON.stringify(path) : `\`${path}\``) + suffix, start, end);
    }
    if (!canReferenceProjectFiles) return replaceText(input, prefix + path + suffix, start, end);
    const binding = response?.fileReferenceBinding;
    if (!binding) {
      setError("无法核实文件候选所属的项目，请刷新工作机后重新选择。");
      return false;
    }
    const current = input.read();
    if (current.instructionParts && !sameFileReferenceBinding(current.fileReferenceBinding, binding)) {
      setError("当前指令已有来自其他目标的文件引用。请移除或转为路径文字后再选择。");
      return false;
    }
    const files = new Set([path]);
    let offset = 0;
    for (const part of current.instructionParts ?? []) {
      const next = offset + (part.type === "project_file" ? part.path.length : part.text.length);
      // Replacing a selection removes any file token it overlaps in full.
      if (part.type === "project_file" && (start === end || next <= start || offset >= end)) files.add(part.path);
      offset = next;
    }
    if (files.size > projectFileReferenceLimit) {
      setError(`每条指令最多引用 ${projectFileReferenceLimit} 个不同的项目文件。`);
      return false;
    }
    const parts = [
      ...(prefix ? [{ type: "text", text: prefix }] : []),
      { type: "project_file", path },
      ...(suffix ? [{ type: "text", text: suffix }] : []),
    ];
    return replaceText(input, parts, start, end, binding);
  }

  function pickEntry(entry) {
    const input = inputRef.current;
    if (!input || !mention) return;
    const { start, end } = mention;
    const { instruction } = input.read();
    if (mention.picker) {
      if (entry.kind === "directory") {
        setFileQuery({ ...mention, query: `${entry.path.replace(/\/$/u, "")}/` });
        setSelectedIndex(0);
        return;
      }
      if (drafts.current.get(draftKey)?.revision !== mention.revision) return closeFileSearch(false);
      const prefix = instruction[start - 1] && !/[\s(（\[「“：:，,、。]/u.test(instruction[start - 1]) ? " " : "";
      const suffix = instruction[end] && !/[\s)）\]」”：:，,、。]/u.test(instruction[end]) ? " " : "";
      if (insertFile(input, entry.path, start, end, prefix, suffix)) closeFileSearch(false);
      return;
    }
    if (instruction.slice(start, end) !== `@${mention.query}`) return;
    if (entry.kind === "directory") replaceText(input, `@${entry.path.replace(/\/$/u, "")}/`, start, end);
    else if (insertFile(input, entry.path, start, end)) updateMention(null);
  }

  function startFileSearch() {
    const input = inputRef.current;
    if (!input) return;
    const { start, end, direction } = input.getSelection();
    setSelectedIndex(0);
    setFileQuery({ start, end, direction, revision: drafts.current.get(draftKey)?.revision, query: "", picker: true });
    setOverlay("files");
  }

  function openFilePicker(accept) {
    setOverlay(null);
    const picker = filePicker.current;
    picker.accept = accept;
    picker.click();
  }

  function previewTextFile(file) {
    const attempt = ++textAttempt.current;
    const isCurrent = () => attempt === textAttempt.current && sameRestoredDraft();
    setTextPreview(null);
    setReadingText(false);
    setTextCheck(null);
    if (!isTextFile(file.name)) {
      setError("请选择 .txt、.log、.md 或 .csv 文件。");
      return;
    }
    if (file.size > textFileByteLimit) {
      setError("文本文件不能超过 32 KiB。可以粘贴所需片段。工作机上的文件可用 @ 引用，项目外的从 @/ 或 @~/ 开始。");
      return;
    }
    setError("");
    setReadingText(true);
    setTextCheck(draftKey);
    let ready = false;
    void readTextPreview(file).then(text => {
      if (!isCurrent()) return;
      if (!text.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) {
        setError("文件为空或包含二进制内容。请选择 UTF-8 文本文件。");
        return;
      }
      setTextPreview({ name: file.name, text });
      ready = true;
    }).catch(() => {
      if (isCurrent()) setError("无法读取文件，请确认文件使用 UTF-8 编码。");
    }).finally(() => {
      if (isCurrent()) {
        setReadingText(false);
        if (!ready) setTextCheck(null);
      }
    });
  }

  function insertTextFile() {
    const input = inputRef.current;
    if (!input || !textPreview) return;
    const { end: position } = input.getSelection();
    const { instruction } = input.read();
    const prefix = position && !instruction.slice(Math.max(0, position - 2), position).endsWith("\n\n") ? "\n\n" : "";
    if (replaceText(input, `${prefix}${formatTextFile(textPreview)}\n\n`, position, position)) {
      setTextPreview(null);
      setTextCheck(null);
      updateMention(null);
    }
  }

  function cancelCandidate() {
    imageAttempt.current += 1;
    setCandidate(null);
    setResizing(false);
    setImageCheck(null);
  }

  function addImage(nextImage) {
    if (!hasDraftImageRoom(draftKey)) {
      setError("本页最多保留 4 张待提交截图。请先提交或移除一张。");
      return false;
    }
    editDraft({ image: nextImage });
    onTextDraftChange(drafts.current.get(draftKey));
    setError("");
    return true;
  }

  function attachImage(file) {
    if (textOnly) { setError("跨机交接仅支持文字材料。"); return; }
    cancelCandidate();
    const attempt = imageAttempt.current;
    const isCurrent = () => attempt === imageAttempt.current && sameRestoredDraft();
    if (!projectId) {
      setError("请先选择项目，再添加截图。");
      return;
    }
    const mimeType = file.type || (/\.png$/iu.test(file.name) ? "image/png"
      : /\.jpe?g$/iu.test(file.name) ? "image/jpeg" : "");
    if (mimeType !== "image/png" && mimeType !== "image/jpeg") {
      setError("支持 PNG/JPEG 截图和 TXT/LOG/MD/CSV 文本文件。工作机上的其他文件可用 @ 引用，项目外的从 @/ 或 @~/ 开始。");
      return;
    }
    if (file.size > inputImageByteLimit) {
      if (file.size > resizeSourceByteLimit) setError("原图不能超过 8 MiB。请裁剪后重试。");
      else {
        setCandidate({ file, mimeType, needsResize: true });
        setImageCheck(draftKey);
        setError("");
      }
      return;
    }
    setError("");
    setImageCheck(draftKey);
    let awaitingConfirmation = false;
    void file.arrayBuffer().then(buffer => {
      if (!isCurrent()) return;
      const dimensions = readInputImage(new Uint8Array(buffer), mimeType);
      if (!dimensions) {
        setError("图片格式或尺寸无效，截图限 1200 万像素。");
        return;
      }
      const prepared = { file, mimeType, ...dimensions };
      if (drafts.current.get(draftKey)?.image) {
        awaitingConfirmation = true;
        setCandidate(prepared);
      } else addImage(prepared);
    }).catch(() => {
      if (isCurrent()) setError("无法读取截图，请重新选择。");
    }).finally(() => {
      if (isCurrent() && !awaitingConfirmation) setImageCheck(null);
    });
  }

  function resizeImage() {
    if (!candidate?.needsResize || resizing) return;
    const attempt = ++imageAttempt.current;
    const isCurrent = () => attempt === imageAttempt.current && sameRestoredDraft();
    setResizing(true);
    setImageCheck(draftKey);
    setError("");
    void prepareResizedImage(candidate.file, candidate.mimeType, isCurrent).then(prepared => {
      if (isCurrent() && prepared && addImage(prepared)) cancelCandidate();
    }).catch(error => {
      if (isCurrent()) setError(error instanceof Error && error.name === "Error"
        ? error.message : "无法缩小截图，请裁剪后重试。");
    }).finally(() => {
      if (isCurrent()) setResizing(false);
    });
  }

  function acceptFiles(files, accept) {
    if (busy || largePreview || !files.length) return;
    if (files.length > 1) {
      setError("一次请选择一个文件。");
      return;
    }
    const file = files[0];
    if (accept === textFileExtensions || (!accept && isTextFile(file.name))) void previewTextFile(file);
    else void attachImage(file);
  }

  function handleKeyDown(event) {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (mention && moveSelection(event)) {
      event.stopPropagation();
      return;
    }
    const input = inputRef.current;
    if (!input) return;
    if ([shortcuts.shiftNewline, shortcuts.controlNewline, shortcuts.altNewline]
      .some(shortcut => matchesShortcut(event, shortcut))) {
      event.preventDefault();
      event.stopPropagation();
      const { start, end } = input.getSelection();
      replaceText(input, "\n", start, end);
      return;
    }
    const forceDispatch = matchesShortcut(event, shortcuts.forceDispatch);
    const confirmMention = mention && matchesShortcut(event, shortcuts.confirmOption);
    if (!forceDispatch && !confirmMention && !matchesShortcut(event, shortcuts.dispatch)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (confirmMention && !forceDispatch) {
      if (selected) pickEntry(selected);
      return;
    }
    input.element?.closest("form")?.querySelector('button[type="submit"]')?.click();
  }

  function moveSelection(event) {
    if (!entries.length) return false;
    const previous = matchesShortcut(event, shortcuts.previousOption, { allowExtraModifiers: true });
    if (!previous && !matchesShortcut(event, shortcuts.nextOption, { allowExtraModifiers: true })) return false;
    event.preventDefault();
    const direction = previous ? -1 : 1;
    setSelectedIndex(index => (index + direction + entries.length) % entries.length);
    return true;
  }

  function handleSearchKey(event) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || moveSelection(event)) return;
    if (matchesShortcut(event, shortcuts.confirmOption, { allowExtraModifiers: true })) {
      event.preventDefault();
      if (selected) pickEntry(selected);
    }
  }

  return <InputGroup className="composer-editor windrose-prompt" aria-label="消息输入" onDragOver={event => {
    if (event.dataTransfer.types.includes("Files")) {
      event.preventDefault();
      event.dataTransfer.dropEffect = largePreview ? "none" : "copy";
    }
  }} onDrop={event => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    if (largePreview) {
      event.stopPropagation();
      return;
    }
    acceptFiles(event.dataTransfer.files);
  }}>
    {image && <InputGroupAddon align="block-start" className="composer-attachments" aria-label="附件">
      <Attachment className="composer-attachment" size="sm" state={uploadingImage ? "uploading" : uploadError ? "error" : "done"}>
        <AttachmentMedia variant="image"><ImageThumbnail image={image} /></AttachmentMedia>
        <AttachmentContent>
          <AttachmentTitle title={image.file.name}>{image.file.name}</AttachmentTitle>
          <AttachmentDescription>{imageSize(image.file.size)} · {image.width}×{image.height}
            {image.isResized && " · 已缩小"}</AttachmentDescription>
        </AttachmentContent>
        <AttachmentActions>
          <AttachmentAction type="button" aria-label="预览截图" title="预览截图" onClick={() => {
            setLargePreview(image);
            setImageCheck(draftKey);
          }} disabled={busy || checkingImage || readingText || Boolean(textPreview)}><Image aria-hidden="true" /></AttachmentAction>
          <AttachmentAction type="button" aria-label="替换截图" title="替换截图"
            disabled={busy} onClick={() => openFilePicker(screenshotMimeTypes)}><FolderOpen aria-hidden="true" /></AttachmentAction>
          <AttachmentAction type="button" aria-label="移除截图" title="移除截图" disabled={busy} onClick={() => {
            cancelCandidate();
            editDraft({ image: undefined });
            onTextDraftChange(drafts.current.get(draftKey));
            setError("");
          }}><X aria-hidden="true" /></AttachmentAction>
        </AttachmentActions>
      </Attachment>
      {imageConnection}
    </InputGroupAddon>}
    <div className="composer-input">
      <DraftInstructionEditor key={draftKey} ref={inputRef} elementRef={editorAnchor} drafts={drafts} draftKey={draftKey}
        aria-autocomplete="list" aria-keyshortcuts={shortcutAria(shortcuts.controlNewline)} aria-invalid={instructionInvalid || undefined}
        aria-controls={mention && !mention.picker ? listId : undefined}
        aria-activedescendant={mention && !mention.picker && selected ? `${listId}-${selectedIndex}` : undefined}
        onUpdate={(content, selection, changed) => {
          if (changed) updateInstruction(content);
          if (!composing.current && (changed || (mention && !mention.picker))) {
            updateMention(mentionAtCaret(content, selection));
          }
        }} onKeyDownCapture={handleKeyDown}
        onLimit={() => setError(`指令不能超过 ${instructionLimit.toLocaleString("zh-CN")} 个字符。`)}
        onBlur={() => {
          if (mention && !mention.picker) updateMention(null);
        }}
        onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => {
          composing.current = false;
          const input = inputRef.current;
          if (input) updateMention(mentionAtCaret(input.read(), input.getSelection()));
        }} onPasteCapture={event => {
          const { files } = event.clipboardData;
          if (!files.length || event.clipboardData.getData("text/plain")) return;
          event.preventDefault();
          event.stopPropagation();
          acceptFiles(files);
        }} placeholder={placeholder} />
    </div>
    {mention && <ComposerPopover anchor={editorAnchor} id={filePanelId} kind="files" label="引用文件"
      className="composer-file-picker" initialFocus={mention.picker ? searchInput : undefined} onClose={closeFileSearch}>
      {mention.picker && <div className="composer-file-search"><input ref={searchInput} type="text" role="combobox" aria-label="搜索文件"
        placeholder="搜索项目文件，或输入 / 或 ~/"
        aria-expanded="true" aria-autocomplete="list" aria-controls={listId}
        aria-activedescendant={selected ? `${listId}-${selectedIndex}` : undefined}
        autoComplete="off" maxLength={fileQueryLimit} value={mention.query} onChange={event => {
          setFileQuery({ ...mention, query: event.currentTarget.value });
          setSelectedIndex(0);
        }} onKeyDown={handleSearchKey} />
        <button type="button" className="quiet" onClick={() => closeFileSearch(true)}>关闭</button>
      </div>}
      <ul id={listId} role="listbox" aria-label="文件候选">
        {entries.map((entry, index) => <li key={entry.path} id={`${listId}-${index}`} role="option"
          aria-selected={index === selectedIndex} ref={index === selectedIndex ? selectedOption : undefined}
          onMouseDown={event => event.preventDefault()} onClick={() => pickEntry(entry)}>
          {entry.path}{entry.kind === "directory" && !entry.path.endsWith("/") ? "/" : ""}
        </li>)}
      </ul>
      {!projectId ? <p role="status">请先选择项目。</p>
        : !response ? <p role="status">正在读取文件…</p>
          : response.error ? <p role="alert">{response.error}</p>
            : !entries.length && <p role="status">没有匹配的路径。</p>}
      {entries.length > 0 && !canReferenceProjectFiles && <p>当前工作机仅支持插入路径文字。</p>}
      {response?.truncated && <p role="status">候选已截断。可指定子目录或输入精确路径。</p>}
    </ComposerPopover>}
    {image && <ComposerImagePreview key={draftKey} image={image} open={largePreview?.file === image.file} onClose={() => {
      setLargePreview(null);
      setImageCheck(null);
    }} />}
    {candidate && <section className="composer-file-picker" aria-label={candidate.needsResize ? "缩小截图" : "替换截图"}>
      <div className="composer-preview-header">
        <strong>{candidate.file.name} · {imageSize(candidate.file.size)}</strong>
        <button type="button" className="quiet" onClick={() => { cancelCandidate(); setError(""); }}>
          {candidate.needsResize && !image ? "取消缩小" : "保留原图"}
        </button>
        {candidate.needsResize
          ? <button type="button" className="quiet" disabled={busy || resizing} onClick={resizeImage}>
            {image ? "缩小并替换" : "缩小并添加"}
          </button>
          : <button type="button" className="quiet" disabled={busy} onClick={() => {
            if (addImage(candidate)) cancelCandidate();
          }}>确认替换</button>}
      </div>
      <p role="status">{resizing ? "正在缩小截图…" : candidate.needsResize
        ? `截图超过 ${inputImageByteLimit / 1024} KiB，可生成 JPEG 副本。` : "确认后，本轮将使用这张截图。"}</p>
    </section>}
    {readingText && <p className="composer-input-note" role="status">正在读取文本文件…</p>}
    {textPreview && <section className="composer-text-preview composer-file-picker" aria-labelledby={previewTitleId}>
      <div className="composer-preview-header">
        <strong id={previewTitleId}>预览 · {textPreview.name}</strong>
        <button type="button" className="quiet" onClick={() => {
          setTextPreview(null);
          setTextCheck(null);
          setError("");
          inputRef.current?.focus({ preventScroll: true });
        }}>取消预览</button>
        <button type="button" className="quiet" onClick={insertTextFile}>插入指令</button>
      </div>
      <p className="composer-input-note">插入后随指令发送</p>
      <pre tabIndex={0}>{textPreview.text}</pre>
    </section>}
    {error && <InlineNotice>{error}</InlineNotice>}
    {image && uploadError &&
      <InlineNotice>{uploadError}</InlineNotice>}
    {checkingImage && !candidate && !largePreview && <p className="composer-input-note" role="status">正在检查截图…</p>}
    {uploadingImage && <p className="composer-input-note" role="status">正在上传截图…</p>}
    <InputGroupAddon align="block-end" className="composer-toolbar" onClick={event => {
      if (event.target === event.currentTarget) inputRef.current?.focus({ preventScroll: true });
    }}>
      <DropdownMenu modal={false} open={menuOpen} onOpenChange={open => {
        if (open) {
          movingToFileSearch.current = false;
          setOverlay("menu");
        } else setOverlay(null);
      }}>
        <DropdownMenuTrigger render={<InputGroupButton size="icon-sm" variant="outline" className="composer-icon-button prompt-add" />}
          aria-label="添加输入" title="添加输入"><Plus size={18} aria-hidden="true" /></DropdownMenuTrigger>
        <DropdownMenuContent side="top" sideOffset={8} finalFocus={() => !movingToFileSearch.current}
          aria-label="添加输入" className="windrose-prompt-menu w-max">
          {!textOnly && <DropdownMenuItem closeOnClick={false} onClick={() => {
            movingToFileSearch.current = true;
            startFileSearch();
          }}><FolderOpen aria-hidden="true" />引用文件</DropdownMenuItem>}
          {!textOnly && <DropdownMenuItem closeOnClick={false} onClick={() => openFilePicker(screenshotMimeTypes)}><Image aria-hidden="true" />附加截图</DropdownMenuItem>}
          <DropdownMenuItem closeOnClick={false} onClick={() => openFilePicker(textFileExtensions)}><FileText aria-hidden="true" />导入文本到指令</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <input ref={filePicker} type="file" hidden onChange={event => {
        const input = event.currentTarget;
        const files = [...input.files];
        input.value = "";
        acceptFiles(files, input.accept);
      }} />
      {contextControls && <div className="composer-settings" role="group" aria-label="派发设置">
        {contextControls}
      </div>}
      {footer(checkingImage || readingText || Boolean(textPreview || (image && imageCapability === false)), Boolean(image))}
    </InputGroupAddon>
  </InputGroup>;
}
