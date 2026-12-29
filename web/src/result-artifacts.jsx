import React, { Suspense, lazy, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import Copy from "lucide-react/icons/copy";
import FileIcon from "lucide-react/icons/file";
import FileCode from "lucide-react/icons/file-code";
import FileText from "lucide-react/icons/file-text";
import ImageIcon from "lucide-react/icons/image";
import { fileSize, imageUrl, sandboxDocument } from "./result-artifacts-content.js";
import { WorkspaceContext } from "./workspace-context.js";
import "./result-artifacts.css";

const DispatchMarkdown = lazy(() => import("./dispatch-markdown.jsx"));
const thumbnailLimit = 2 * 1024 * 1024;
const statusText = {
  missing: "已不存在", outside: "不在可查看范围", unresolved: "无法定位",
  unsupported: "无法预览：不是普通文件或超过大小上限",
};
const kindIcons = { image: ImageIcon, markdown: FileText, text: FileCode, html: FileCode, other: FileIcon };
const modifiedTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short", hour12: false });

function artifactPath(taskId, resultId, source) {
  const base = `/api/tasks/${encodeURIComponent(taskId)}/results/${encodeURIComponent(resultId)}/artifacts`;
  return source === undefined ? base : `${base}/content?source=${encodeURIComponent(source)}`;
}

function copyPath(source) {
  navigator.clipboard?.writeText(source).catch(() => {});
}

// Thumbnail-sized images are shared with the preview and live as long as the card.
// Larger images belong to the preview alone and are released when it closes.
function useImages(readArtifact, taskId, resultId) {
  const images = useRef(new Map());
  useEffect(() => () => {
    for (const entry of images.current.values()) entry.then(image => image.revoke(), () => {});
    images.current.clear();
  }, [taskId, resultId]);
  return artifact => {
    const read = () => readArtifact(artifactPath(taskId, resultId, artifact.source), { as: "buffer" })
      .then(buffer => imageUrl(buffer, artifact.name));
    if (!(artifact.size <= thumbnailLimit)) return { entry: read(), owned: true };
    // A new modification time replaces the cached copy.
    const key = `${artifact.source}\n${artifact.modifiedAt ?? ""}`;
    let entry = images.current.get(key);
    if (!entry) {
      for (const [stale, image] of images.current) {
        if (stale.startsWith(`${artifact.source}\n`)) {
          images.current.delete(stale);
          image.then(item => item.revoke(), () => {});
        }
      }
      entry = read();
      entry.catch(() => images.current.delete(key));
      images.current.set(key, entry);
    }
    return { entry, owned: false };
  };
}

function useImage(load, artifact, enabled) {
  const [state, setState] = useState({});
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    setState({ loading: true });
    const { entry, owned } = load(artifact);
    entry.then(image => current && setState({ url: image.url }),
      error => current && setState({ error: error.message }));
    return () => {
      current = false;
      if (owned) entry.then(image => image.revoke(), () => {});
    };
  }, [enabled, artifact.source, artifact.modifiedAt]);
  return state;
}

// Large images load only when the preview opens, to spare mobile data.
function Thumbnail({ artifact, load }) {
  const { url, error } = useImage(load, artifact, artifact.size <= thumbnailLimit);
  if (url) return <img className="result-artifact-thumb" src={url} alt="" />;
  return <span className="result-artifact-thumb" title={error}><ImageIcon aria-hidden="true" /></span>;
}

export function TextPreview({ text }) {
  const lines = text.split(/\r\n|\r|\n/u);
  if (lines.at(-1) === "") lines.pop();
  return <pre className="result-artifact-text">{lines.map((line, index) =>
    <span key={index}>{line}{"\n"}</span>)}</pre>;
}

function HtmlPreview({ text, name }) {
  const [rendered, setRendered] = useState(false);
  return <>
    <div className="actions">
      <button type="button" className="quiet" aria-pressed={!rendered} onClick={() => setRendered(false)}>源码</button>
      <button type="button" className="quiet" aria-pressed={rendered} onClick={() => setRendered(true)}>沙箱渲染</button>
    </div>
    {rendered ? <>
      <p className="muted">沙箱中不运行脚本，外部和相对路径的资源都不加载。</p>
      <iframe className="result-artifact-frame" title={name} sandbox="" srcDoc={sandboxDocument(text)} />
    </> : <TextPreview text={text} />}
  </>;
}

function PreviewBody({ artifact, path, load }) {
  const { readArtifact } = useContext(WorkspaceContext);
  const image = useImage(load, artifact, artifact.kind === "image");
  const [content, setContent] = useState({});
  useEffect(() => {
    if (artifact.kind === "image" || artifact.kind === "other") return;
    const controller = new AbortController();
    setContent({ loading: true });
    readArtifact(path, { as: "text", signal: controller.signal })
      .then(text => setContent({ text }), error => !controller.signal.aborted && setContent({ error: error.message }));
    return () => controller.abort();
  }, [readArtifact, path, artifact.kind]);

  if (artifact.kind === "other") return <p className="muted">此类文件不支持预览，可复制路径在工作机上打开。</p>;
  const { url, error } = artifact.kind === "image" ? image : {};
  const failure = error ?? content.error;
  if (failure) return <p role="status">{failure}</p>;
  if (artifact.kind === "image") return url ? <img className="result-artifact-image" src={url} alt={artifact.name} />
    : <p className="muted">正在读取…</p>;
  if (content.text === undefined) return <p className="muted">正在读取…</p>;
  if (artifact.kind === "markdown") {
    return <div className="message-markdown"><Suspense fallback={<TextPreview text={content.text} />}>
      <DispatchMarkdown text={content.text} streaming={false} />
    </Suspense></div>;
  }
  if (artifact.kind === "html") return <HtmlPreview text={content.text} name={artifact.name} />;
  return <TextPreview text={content.text} />;
}

function ArtifactPreview({ artifact, path, load, onClose }) {
  const dialog = useRef(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => { if (element.open) element.close(); };
  }, []);
  return <dialog ref={dialog} className="result-artifact-preview" aria-labelledby={titleId} onClose={onClose}>
    <header>
      <div>
        <h2 id={titleId}>{artifact.name}</h2>
        <p className="muted">{artifact.source}</p>
      </div>
      <button type="button" className="quiet" onClick={() => copyPath(artifact.source)}>复制路径</button>
      <button type="button" className="quiet" onClick={() => dialog.current.close()}>关闭</button>
    </header>
    <div className="result-artifact-preview-body">
      {artifact.changedAfterResult && <p className="muted">本轮之后已修改，显示的是当前内容。</p>}
      <PreviewBody artifact={artifact} path={path} load={load} />
    </div>
  </dialog>;
}

function ArtifactRow({ artifact, load, onOpen }) {
  const Icon = kindIcons[artifact.kind] ?? FileIcon;
  const readable = artifact.status === "ok";
  const meta = readable ? [fileSize(artifact.size), artifact.changedAfterResult && "本轮之后已修改",
    artifact.modifiedAt && `修改于 ${modifiedTime.format(new Date(artifact.modifiedAt))}`].filter(Boolean).join(" · ")
    : statusText[artifact.status] ?? artifact.status;
  const label = <>
    {readable && artifact.kind === "image" ? <Thumbnail artifact={artifact} load={load} />
      : <span className="result-artifact-thumb"><Icon aria-hidden="true" /></span>}
    <span className="result-artifact-label">
      <span className="result-artifact-name">{artifact.name}</span>
      <span className="muted">{meta}</span>
    </span>
  </>;
  return <li className="result-artifact" data-status={artifact.status}>
    {readable ? <button type="button" className="result-artifact-open" title={artifact.source} onClick={event => onOpen(artifact, event.currentTarget)}>
      {label}
    </button> : <span className="result-artifact-open" title={artifact.source}>{label}</span>}
    <button type="button" className="quiet result-artifact-copy" aria-label={`复制路径 ${artifact.source}`}
      onClick={() => copyPath(artifact.source)}><Copy aria-hidden="true" /></button>
  </li>;
}

/** Files named in a delivered answer. The list loads once the card scrolls into view. */
export function ResultArtifacts({ taskId, resultId, version, onOpenDocument }) {
  const { readArtifact } = useContext(WorkspaceContext);
  const container = useRef(null);
  const [visible, setVisible] = useState(false);
  const [list, setList] = useState(null);
  const [open, setOpen] = useState(null);
  const load = useImages(readArtifact, taskId, resultId);

  useEffect(() => {
    const element = container.current;
    if (!element || visible) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setVisible(true);
    }, { rootMargin: "200px 0px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    readArtifact(artifactPath(taskId, resultId), { signal: controller.signal })
      // A workstation without this route, or without this result, simply has nothing to list.
      .then(data => setList(data), error => !controller.signal.aborted &&
        setList(error.status === 404 ? null : { error: error.message }));
    return () => controller.abort();
  }, [readArtifact, taskId, resultId, version, visible]);

  // Markdown opens beside the conversation; other kinds keep the dialog.
  function openArtifact(artifact, trigger) {
    if (artifact.kind !== "markdown" || !onOpenDocument) return setOpen(artifact);
    onOpenDocument({ path: artifact.projectPath ?? null, name: artifact.projectPath ?? artifact.source,
      url: artifactPath(taskId, resultId, artifact.source),
      note: artifact.changedAfterResult ? "本轮之后已修改，显示的是当前内容。" : undefined }, trigger);
  }
  const artifacts = list?.artifacts ?? [];
  return <div ref={container} className="result-artifacts">
    {list?.error && <p className="muted" role="status">本轮产物读取失败：{list.error}</p>}
    {artifacts.length > 0 && <section aria-label="本轮产物">
      <h3 className="result-artifacts-title">本轮产物 ({artifacts.length}{list.truncated ? "+" : ""})</h3>
      <ul>{artifacts.map(artifact => <ArtifactRow key={artifact.source} artifact={artifact} load={load} onOpen={openArtifact} />)}</ul>
      {list.truncated && <p className="muted">答复提到的文件较多，只列出前 {artifacts.length} 项。</p>}
    </section>}
    {open && <ArtifactPreview artifact={open} path={artifactPath(taskId, resultId, open.source)} load={load}
      onClose={() => setOpen(null)} />}
  </div>;
}
