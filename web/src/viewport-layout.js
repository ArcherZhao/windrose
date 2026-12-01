const viewportUpdates = new Set();
const anchoredUpdates = new Set();
let frame = null;

export function scheduleViewportLayout(update, { anchored = false } = {}) {
  (anchored ? anchoredUpdates : viewportUpdates).add(update);
  frame ??= requestAnimationFrame(() => {
    frame = null;
    const viewport = [...viewportUpdates];
    const anchored = [...anchoredUpdates];
    viewportUpdates.clear();
    anchoredUpdates.clear();
    // Anchors must be measured after the workspace has moved into the visual viewport.
    for (const update of viewport) update();
    for (const update of anchored) update();
  });
}

export function cancelViewportLayout(update) {
  viewportUpdates.delete(update);
  anchoredUpdates.delete(update);
  if (frame !== null && !viewportUpdates.size && !anchoredUpdates.size) {
    cancelAnimationFrame(frame);
    frame = null;
  }
}
