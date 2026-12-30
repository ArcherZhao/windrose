import React, { useEffect, useRef, useState } from "react";
import { CodeBlock, CodeBlockCopyButton } from "streamdown";
import "./mermaid-block.css";

let nextDiagramId = 0;

function diagramBlob(markup) {
  // Mermaid returns HTML syntax (e.g. <br> and &nbsp;). An SVG image needs XML.
  const template = document.createElement("template");
  template.innerHTML = markup;
  const svg = template.content.querySelector("svg");
  if (!svg) throw new Error("Missing Mermaid SVG");
  const { width, height } = svg.viewBox.baseVal;
  if (width > 0 && height > 0) {
    // Give the image intrinsic dimensions so narrow diagrams don't fill the row.
    svg.setAttribute("width", String(width));
    svg.setAttribute("height", String(height));
  }
  return new Blob([new XMLSerializer().serializeToString(svg)], { type: "image/svg+xml" });
}

// React Compiler can't compile a component containing import() or a module-level counter update.
async function renderDiagram(code) {
  const { mermaid } = await import("@streamdown/mermaid");
  const { svg } = await mermaid.getMermaid().render(`diagram-${++nextDiagramId}`, code);
  return diagramBlob(svg);
}

function Diagram({ code }) {
  const [image, setImage] = useState(null);
  const [source, setSource] = useState(false);
  const dialog = useRef(null);

  useEffect(() => {
    let disposed = false;
    let url;
    renderDiagram(code).then(blob => {
      if (disposed) return;
      // Keep diagram styles and links isolated from the surrounding conversation.
      url = URL.createObjectURL(blob);
      setImage(url);
    }).catch(() => { if (!disposed) setImage(false); });
    return () => {
      disposed = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [code]);

  return <div className="message-diagram">
    <div className="diagram-actions">
      <span>{image === false ? "图表渲染失败，已显示源码" : image ? "Mermaid" : "正在绘图…"}</span>
      {image && <button type="button" onClick={() => setSource(!source)}>{source ? "查看图表" : "查看源码"}</button>}
      {image && !source && <button type="button" onClick={() => dialog.current.showModal()}>全屏查看</button>}
      <CodeBlockCopyButton code={code} />
    </div>
    {image && !source ? <img src={image} alt="Mermaid 图表" onError={() => setImage(false)} /> : <CodeBlock code={code} language="mermaid" />}
    {image && <dialog ref={dialog} aria-label="Mermaid 图表">
      <button type="button" onClick={() => dialog.current.close()}>退出全屏</button>
      <img src={image} alt="Mermaid 图表" onError={() => setImage(false)} />
    </dialog>}
  </div>;
}

function MermaidBlock({ code, isIncomplete }) {
  return isIncomplete ? <CodeBlock code={code} language="mermaid" isIncomplete /> : <Diagram key={code} code={code} />;
}

export const diagramPlugins = { renderers: [{ language: "mermaid", component: MermaidBlock }] };
