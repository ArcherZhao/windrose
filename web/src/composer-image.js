import { inputImageByteLimit } from "../../src/server/input-image.ts";

export const resizeSourceByteLimit = 8 * 1024 * 1024;
const imageDraftLimit = 4;
const resizeProfiles = [[2560, 0.88], [2560, 0.74], [1920, 0.76], [1440, 0.74]];
let conversionActive = false;

export function canAttachDraftImage(workspaces, drafts, key) {
  if (drafts.get(key)?.image) return true;
  let count = 0;
  for (const workspace of workspaces) {
    for (const draft of workspace.values()) {
      if (draft.image && ++count >= imageDraftLimit) return false;
    }
  }
  return true;
}

export async function resizeComposerImage(file, isCurrent) {
  if (conversionActive) throw new Error("上一张截图仍在处理，请稍后重试。");
  if (!globalThis.createImageBitmap) throw new Error("当前浏览器无法缩小截图，请先裁剪后重新添加。");

  const canvas = document.createElement("canvas");
  conversionActive = true;
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("当前浏览器无法缩小截图，请先裁剪后重新添加。");
    let drawn = false;
    for (const [edge, quality] of resizeProfiles) {
      if (!isCurrent()) return;
      const ratio = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * ratio));
      const height = Math.max(1, Math.round(bitmap.height * ratio));
      if (!drawn || canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        context.fillStyle = "#fff";
        context.fillRect(0, 0, width, height);
        context.imageSmoothingQuality = "high";
        context.drawImage(bitmap, 0, 0, width, height);
        drawn = true;
      }
      const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob?.type === "image/jpeg" && blob.size > 0 && blob.size <= inputImageByteLimit) {
        const name = file.name.replace(/\.(?:png|jpe?g)$/iu, "")
          .replace(/[\\/\u0000-\u001f\u007f]/gu, "_").slice(0, 240) || "截图";
        return new File([blob], `${name}-缩小.jpg`, { type: "image/jpeg" });
      }
    }
    throw new Error("缩小后仍超过派发上限，请裁剪到重点区域后重新添加。");
  } finally {
    bitmap?.close();
    canvas.width = canvas.height = 0;
    conversionActive = false;
  }
}
