import React, { Suspense, lazy, useEffect, useId, useLayoutEffect, useMemo, useState } from "react";
import ArrowLeft from "lucide-react/icons/arrow-left";
import { headingSlug, readableMarkdown } from "./document-links.js";
import { TextPreview } from "./result-artifacts.jsx";
import "./document-reader.css";

const DispatchMarkdown = lazy(() => import("./dispatch-markdown.jsx"));

// Rendered after the document, so its headings exist when this mounts.
function ScrollToHeading({ id, onDone }) {
  useLayoutEffect(() => {
    const heading = document.getElementById(id);
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({ block: "start" });
    }
    onDone();
  }, [id]);
  return null;
}

/** `path` is the place in the project, or null for a file outside it. `name` is what the reader shows. */
export default function DocumentReader({ load, path, name, note, hash, canGoBack, onBack, onOpen, onAnchored, onCopy }) {
  const prefix = `document-${useId()}-`;
  const [state, setState] = useState({});
  const [serial, setSerial] = useState(0);
  const [source, setSource] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).then(text => setState({ text }),
      error => !controller.signal.aborted && setState(current => ({ ...current, error: error.message })));
    return () => controller.abort();
  }, [serial]);
  const { text, error } = state;
  const content = useMemo(() => text === undefined ? undefined : readableMarkdown(text), [text]);
  return <div className="document-reader">
    <div className="document-reader-bar">
      {canGoBack && <button type="button" className="quiet" aria-label="后退" title="后退" onClick={onBack}><ArrowLeft size={14} aria-hidden="true" /></button>}
      <span className="document-reader-path" title={name}>{name}</span>
      <button type="button" className="quiet" aria-pressed={source} onClick={() => setSource(!source)}>源码</button>
      <button type="button" className="quiet" onClick={() => onCopy(name)}>复制路径</button>
      <button type="button" className="quiet" onClick={() => {
        setState(current => ({ text: current.text }));
        setSerial(value => value + 1);
      }}>{error ? "重试" : "刷新"}</button>
    </div>
    <div className="side-panel-view">
      {note && <p className="muted">{note}</p>}
      {error && <p role="alert">{error}</p>}
      {text === undefined ? !error && <p className="muted" role="status">正在读取…</p>
        : source ? <TextPreview text={text} />
        : <div className="message-markdown"><Suspense fallback={<p className="muted" role="status">正在读取…</p>}>
          <DispatchMarkdown text={content} streaming={false} project={{ prefix, from: path, onOpen }} />
          {hash && <ScrollToHeading key={hash} id={prefix + headingSlug(hash)} onDone={onAnchored} />}
        </Suspense></div>}
    </div>
  </div>;
}
