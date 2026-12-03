import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import FileText from "lucide-react/icons/file-text";
import FolderOpen from "lucide-react/icons/folder-open";
import Image from "lucide-react/icons/image";
import Plus from "lucide-react/icons/plus";
import X from "lucide-react/icons/x";
import { inputImageByteLimit, readInputImage } from "../../src/server/input-image.ts";
import {
  Attachment, AttachmentAction, AttachmentActions, AttachmentContent, AttachmentDescription, AttachmentMedia, AttachmentTitle,
} from "./components/ui/attachment.tsx";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from "./components/ui/input-group.tsx";
import { InlineNotice } from "./components/ui/inline-notice.jsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./components/ui/dropdown-menu.tsx";
import { ComposerImagePreview } from "./composer-image-preview.jsx";
import { ComposerPopover } from "./composer-popover.jsx";
import { resizeComposerImage, resizeSourceByteLimit } from "./composer-image.js";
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

function mentionAtCaret(input) {
  const end = input.selectionStart;
  if (end !== input.selectionEnd) return null;
  const { value } = input;
  const from = Math.max(0, end - fileQueryLimit - 1);
  const tail = value.slice(from, end);
  const lineBreak = Math.max(tail.lastIndexOf("\n"), tail.lastIndexOf("\r"));
  for (let offset = tail.lastIndexOf("@"); offset > lineBreak; offset = offset ? tail.lastIndexOf("@", offset - 1) : -1) {
    const start = from + offset;
    if (start === 0 || /[\s(（\[「“：:，,、。]/u.test(value[start - 1])) return { start, end, query: tail.slice(offset + 1) };
  }
  return null;
}

function useFileSuggestions(api, scope, projectId, query) {
  const [response, setResponse] = useState(null);
  useEffect(() => {
    if (!projectId || query == null) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const search = new URLSearchParams({ q: query });
      api(`/api/projects/${encodeURIComponent(projectId)}/files?${search}`, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
      }).then(data => {
        if (controller.signal.aborted) return;
        if (!Array.isArray(data.entries)) throw new Error("工作机未返回文件候选。");
        setResponse({ scope, projectId, query, entries: data.entries, truncated: data.truncated });
      }).catch(error => {
        if (!controller.signal.aborted) setResponse({ scope, projectId, query, error: error.message });
      });
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, scope, projectId, query]);
  return response?.scope === scope && response?.projectId === projectId && response.query === query ? response : null;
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
      try {
        if (!disposed) context.drawImage(bitmap, (element.width - bitmap.width) / 2, (element.height - bitmap.height) / 2);
      } finally {
        bitmap.close();
      }
    }).catch(() => { /* A filename remains available if preview cannot be rendered. */ });
    return () => { disposed = true; };
  }, [image]);

  return <canvas ref={canvas} width="96" height="64" className="composer-thumbnail" aria-label="截图预览" role="img" />;
}

export function ComposerInput({ api, draftKey, draftRestoreGenerations, drafts, hasDraftImageRoom, inputRef, projectId, placeholder, busy, imageCapability, imageConnection,
  uploadingImage, checkingImage, setImageCheck, setTextCheck, contextControls, target, footer, onDraftPresenceChange, onTextDraftChange,
  activeOverlay, setOverlay, overlayScope }) {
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
  const [, refreshDraft] = useState(0);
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
  const draft = drafts.current.get(draftKey);
  const restoreGeneration = draftRestoreGenerations.current.get(draftKey);
  const sameRestoredDraft = () => draftRestoreGenerations.current.get(draftKey) === restoreGeneration;
  const image = draft?.image;
  const response = useFileSuggestions(api, overlayScope, projectId, mention?.query);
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
    if (next?.start === mention?.start && next?.end === mention?.end && next?.query === mention?.query && !mention?.picker) return;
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
      if (mention?.picker) input.setSelectionRange(mention.start, mention.end, mention.direction);
    }
  }

  function editDraft(changes) {
    const previous = drafts.current.get(draftKey);
    const next = setDraft(drafts.current, draftKey, changes);
    const hasDraft = Boolean(next.instruction || next.image || next.dispatch);
    if (Boolean(previous) !== hasDraft) onDraftPresenceChange(hasDraft);
    return previous;
  }

  function updateInstruction(input) {
    if (input.validity.customError) input.setCustomValidity("");
    if (editDraft({ instruction: input.value })?.uploadError) refreshDraft(value => value + 1);
    onTextDraftChange(drafts.current.get(draftKey));
    if (!composing.current) updateMention(mentionAtCaret(input));
  }

  function replaceText(input, value, start, end, undoable = false) {
    if (input.value.length + value.length - (end - start) > instructionLimit) {
      setError(`指令不能超过 ${instructionLimit.toLocaleString("zh-CN")} 个字符。`);
      return false;
    }
    input.focus({ preventScroll: true });
    let inserted = false;
    if (undoable && typeof document.execCommand === "function") {
      // Native insertion keeps the editor's undo history when the browser supports it.
      input.setSelectionRange(start, end);
      inserted = document.execCommand("insertText", false, value);
    }
    if (!inserted) input.setRangeText(value, start, end, "end");
    setError("");
    if (!inserted || drafts.current.get(draftKey)?.instruction !== input.value) updateInstruction(input);
    return true;
  }

  function pickEntry(entry) {
    const input = inputRef.current;
    if (!input || !mention) return;
    const { start, end } = mention;
    if (mention.picker) {
      if (entry.kind === "directory") {
        setFileQuery({ ...mention, query: `${entry.path.replace(/\/$/u, "")}/` });
        setSelectedIndex(0);
        return;
      }
      if (input.value !== mention.instruction) return closeFileSearch(false);
      const prefix = input.value[start - 1] && !/[\s(（\[「“：:，,、。]/u.test(input.value[start - 1]) ? " " : "";
      const suffix = input.value[end] && !/[\s)）\]」”：:，,、。]/u.test(input.value[end]) ? " " : "";
      if (replaceText(input, `${prefix}${entry.path}${suffix}`, start, end)) closeFileSearch(false);
      return;
    }
    if (input.value.slice(start, end) !== `@${mention.query}`) return;
    const value = entry.kind === "directory" ? `@${entry.path.replace(/\/$/u, "")}/` : entry.path;
    if (replaceText(input, value, start, end) && entry.kind === "file") updateMention(null);
  }

  function startFileSearch() {
    const input = inputRef.current;
    if (!input) return;
    const { selectionStart: start, selectionEnd: end, selectionDirection: direction } = input;
    setSelectedIndex(0);
    setFileQuery({ start, end, direction, instruction: input.value, query: "", picker: true });
    setOverlay("files");
  }

  function openFilePicker(accept) {
    setOverlay(null);
    const picker = filePicker.current;
    picker.accept = accept;
    picker.click();
  }

  async function previewTextFile(file) {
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
      setError("文本文件不能超过 32 KiB。可以粘贴所需片段，或将文件放入项目后用 @ 引用。");
      return;
    }
    setError("");
    setReadingText(true);
    setTextCheck(draftKey);
    let ready = false;
    try {
      const bytes = await file.arrayBuffer();
      if (!isCurrent()) return;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
        .replace(/\r\n?/gu, "\n").replace(/\u001b\[[0-9:;]*m/gu, "");
      if (!text.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) {
        setError("文件为空或包含二进制内容。请选择 UTF-8 文本文件。");
        return;
      }
      setTextPreview({ name: file.name, text });
      ready = true;
    } catch {
      if (isCurrent()) setError("无法读取文件，请确认文件使用 UTF-8 编码。");
    } finally {
      if (isCurrent()) {
        setReadingText(false);
        if (!ready) setTextCheck(null);
      }
    }
  }

  function insertTextFile() {
    const input = inputRef.current;
    if (!input || !textPreview) return;
    const position = input.selectionEnd;
    const prefix = position && !input.value.slice(Math.max(0, position - 2), position).endsWith("\n\n") ? "\n\n" : "";
    if (replaceText(input, `${prefix}${formatTextFile(textPreview)}\n\n`, position, position, true)) {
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
    refreshDraft(value => value + 1);
    return true;
  }

  async function attachImage(file) {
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
      setError("支持 PNG/JPEG 截图和 TXT/LOG/MD/CSV 文本文件。项目内其他文件可用 @ 引用。");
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
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!isCurrent()) return;
      const dimensions = readInputImage(bytes, mimeType);
      if (!dimensions) {
        setError("图片格式或尺寸无效，截图限 1200 万像素。");
        return;
      }
      const prepared = { file, mimeType, ...dimensions };
      if (drafts.current.get(draftKey)?.image) {
        awaitingConfirmation = true;
        setCandidate(prepared);
      } else addImage(prepared);
    } catch {
      if (isCurrent()) setError("无法读取截图，请重新选择。");
    } finally {
      if (isCurrent() && !awaitingConfirmation) setImageCheck(null);
    }
  }

  async function resizeImage() {
    if (!candidate?.needsResize || resizing) return;
    const attempt = ++imageAttempt.current;
    const isCurrent = () => attempt === imageAttempt.current && sameRestoredDraft();
    setResizing(true);
    setImageCheck(draftKey);
    setError("");
    try {
      const { file, mimeType } = candidate;
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!isCurrent()) return;
      if (!readInputImage(bytes, mimeType, resizeSourceByteLimit)) {
        setError("原图格式或尺寸无效，截图限 1200 万像素。");
        return;
      }
      const resized = await resizeComposerImage(file, isCurrent);
      if (!isCurrent()) return;
      const output = new Uint8Array(await resized.arrayBuffer());
      if (!isCurrent()) return;
      const dimensions = readInputImage(output, resized.type);
      if (dimensions) {
        if (addImage({ file: resized, mimeType: resized.type, ...dimensions, isResized: true })) cancelCandidate();
      } else setError("无法生成可用的截图副本，请裁剪后重试。");
    } catch (error) {
      if (isCurrent()) setError(error instanceof Error && error.name === "Error"
        ? error.message : "无法缩小截图，请裁剪后重试。");
    } finally {
      if (isCurrent()) setResizing(false);
    }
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
    if (mention && moveSelection(event)) return;
    const input = event.currentTarget;
    if ([shortcuts.shiftNewline, shortcuts.controlNewline, shortcuts.altNewline]
      .some(shortcut => matchesShortcut(event, shortcut))) {
      event.preventDefault();
      replaceText(input, "\n", input.selectionStart, input.selectionEnd, true);
      return;
    }
    const forceDispatch = matchesShortcut(event, shortcuts.forceDispatch);
    const confirmMention = mention && matchesShortcut(event, shortcuts.confirmOption);
    if (!forceDispatch && !confirmMention && !matchesShortcut(event, shortcuts.dispatch)) return;
    event.preventDefault();
    if (event.repeat) return;
    if (confirmMention && !forceDispatch) {
      if (selected) pickEntry(selected);
      return;
    }
    input.form?.querySelector('button[type="submit"]')?.click();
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
      <Attachment className="composer-attachment" size="sm" state={uploadingImage ? "uploading" : draft.uploadError ? "error" : "done"}>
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
            refreshDraft(value => value + 1);
          }}><X aria-hidden="true" /></AttachmentAction>
        </AttachmentActions>
      </Attachment>
      {imageConnection}
    </InputGroupAddon>}
    <label className="composer-input"><span className="sr-only">指令</span>
      <InputGroupTextarea key={draftKey} ref={inputRef} data-draft-key={draftKey} name="instruction" rows="2" required
        maxLength={instructionLimit} defaultValue={drafts.current.get(draftKey)?.instruction ?? ""}
        aria-autocomplete="list" aria-keyshortcuts={shortcutAria(shortcuts.controlNewline)}
        aria-controls={mention && !mention.picker ? listId : undefined}
        aria-activedescendant={mention && !mention.picker && selected ? `${listId}-${selectedIndex}` : undefined}
        onChange={event => updateInstruction(event.currentTarget)} onKeyDown={handleKeyDown}
        onSelect={event => {
          if (mention && !mention.picker && !composing.current) updateMention(mentionAtCaret(event.currentTarget));
        }} onBlur={() => {
          if (mention && !mention.picker) updateMention(null);
        }}
        onCompositionStart={() => { composing.current = true; }} onCompositionEnd={event => {
          composing.current = false;
          updateMention(mentionAtCaret(event.currentTarget));
        }} onPaste={event => {
          const { files } = event.clipboardData;
          if (!files.length || event.clipboardData.getData("text/plain")) return;
          event.preventDefault();
          acceptFiles(files);
        }} placeholder={placeholder} />
    </label>
    {mention && <ComposerPopover anchor={inputRef} id={filePanelId} kind="files" label="引用项目文件"
      className="composer-file-picker" initialFocus={mention.picker ? searchInput : undefined} onClose={closeFileSearch}>
      {mention.picker && <div className="composer-file-search"><input ref={searchInput} type="text" role="combobox" aria-label="搜索项目文件"
        aria-expanded="true" aria-autocomplete="list" aria-controls={listId}
        aria-activedescendant={selected ? `${listId}-${selectedIndex}` : undefined}
        autoComplete="off" maxLength={fileQueryLimit} value={mention.query} onChange={event => {
          setFileQuery({ ...mention, query: event.currentTarget.value });
          setSelectedIndex(0);
        }} onKeyDown={handleSearchKey} />
        <button type="button" className="quiet" onClick={() => closeFileSearch(true)}>关闭</button>
      </div>}
      <ul id={listId} role="listbox" aria-label="项目文件候选">
        {entries.map((entry, index) => <li key={entry.path} id={`${listId}-${index}`} role="option"
          aria-selected={index === selectedIndex} ref={index === selectedIndex ? selectedOption : undefined}
          onMouseDown={event => event.preventDefault()} onClick={() => pickEntry(entry)}>
          {entry.path}{entry.kind === "directory" && !entry.path.endsWith("/") ? "/" : ""}
        </li>)}
      </ul>
      {!projectId ? <p role="status">请先选择项目。</p>
        : !response ? <p role="status">正在读取项目文件…</p>
          : response.error ? <p role="alert">{response.error}</p>
            : !entries.length && <p role="status">没有匹配的路径。</p>}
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
    {image && draft.uploadError &&
      <InlineNotice>{draft.uploadError}</InlineNotice>}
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
          <DropdownMenuItem closeOnClick={false} onClick={() => {
            movingToFileSearch.current = true;
            startFileSearch();
          }}><FolderOpen aria-hidden="true" />引用项目文件</DropdownMenuItem>
          <DropdownMenuItem closeOnClick={false} onClick={() => openFilePicker(screenshotMimeTypes)}><Image aria-hidden="true" />附加截图</DropdownMenuItem>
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
        {target && <span className="composer-target" title={target}>{target}</span>}
      </div>}
      {footer(checkingImage || readingText || Boolean(textPreview || (image && imageCapability === false)), Boolean(image))}
    </InputGroupAddon>
  </InputGroup>;
}
