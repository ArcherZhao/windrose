import React, { useId, useLayoutEffect, useRef, useState } from "react";

const previewEdge = 1280;
let decoding = false;
let pendingPreview;

async function drawLatestPreview() {
  if (decoding || !pendingPreview) return;
  const job = pendingPreview;
  pendingPreview = undefined;
  decoding = true;
  let bitmap;
  try {
    bitmap = await createImageBitmap(job.file);
    if (job.disposed) return;
    const scale = Math.min(1, previewEdge / Math.max(bitmap.width, bitmap.height));
    const canvas = job.canvas;
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法绘制截图");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    job.show();
  } catch {
    if (!job.disposed) job.fail();
  } finally {
    bitmap?.close();
    decoding = false;
    void drawLatestPreview();
  }
}

export function ComposerImagePreview({ image, open, onClose }) {
  const titleId = useId();
  const dialog = useRef(null);
  const canvas = useRef(null);
  const currentJob = useRef(null);
  const [status, setStatus] = useState("loading");

  useLayoutEffect(() => {
    const job = { file: image.file, canvas: canvas.current, disposed: false, submitted: false,
      show: () => setStatus("ready"), fail: () => {
        job.submitted = false;
        job.canvas.width = job.canvas.height = 0;
        setStatus("error");
      } };
    currentJob.current = job;
    setStatus("loading");
    return () => {
      job.disposed = true;
      if (pendingPreview === job) pendingPreview = undefined;
      job.canvas.width = job.canvas.height = 0;
    };
  }, [image.file]);

  useLayoutEffect(() => {
    if (!open) return;
    const element = dialog.current;
    const job = currentJob.current;
    element.showModal();
    // Keep only the bounded canvas for the current File between openings.
    if (!job.submitted) {
      job.submitted = true;
      setStatus("loading");
      pendingPreview = job;
      void drawLatestPreview();
    }
    return () => {
      if (pendingPreview === job) {
        pendingPreview = undefined;
        job.submitted = false;
      }
      element.close();
    };
  }, [image.file, open]);

  return <dialog ref={dialog} className="composer-image-dialog" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="composer-preview-header">
      <strong id={titleId}>待发截图预览 · {image.file.name}</strong>
      <button type="button" className="quiet" autoFocus onClick={onClose}>关闭预览</button>
    </div>
    {status === "loading" && <p role="status">正在载入截图预览…</p>}
    {status === "error" && <p role="alert">无法预览截图。可重新选择或移除截图。</p>}
    <canvas ref={canvas} width="0" height="0" hidden={status !== "ready"} aria-label="实际待发截图" role="img" />
  </dialog>;
}
