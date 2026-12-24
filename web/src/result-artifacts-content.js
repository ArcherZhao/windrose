const bitmapTypes = new Map([["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"],
  ["gif", "image/gif"], ["webp", "image/webp"]]);
// Placed before the page's own markup so it governs every resource in the sandboxed document.
const sandboxPolicy = "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src data:; style-src 'unsafe-inline'\">";

export function fileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

function extension(name) {
  return name.slice(name.lastIndexOf(".") + 1).toLowerCase();
}

export function sandboxDocument(html) {
  const doctype = /^\s*<!doctype[^>]*>/iu.exec(html);
  return doctype ? doctype[0] + sandboxPolicy + html.slice(doctype[0].length) : sandboxPolicy + html;
}

// The blob type comes from our own whitelist, never from the response. SVG becomes a
// data: URL: a blob URL opened as a page would run its scripts with the workbench origin.
export function imageUrl(buffer, name) {
  if (extension(name) === "svg") {
    let binary = "";
    const bytes = new Uint8Array(buffer);
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return { url: `data:image/svg+xml;base64,${btoa(binary)}`, revoke() {} };
  }
  const type = bitmapTypes.get(extension(name));
  if (!type) throw new Error("不支持的图片类型");
  const url = URL.createObjectURL(new Blob([buffer], { type }));
  return { url, revoke: () => URL.revokeObjectURL(url) };
}
