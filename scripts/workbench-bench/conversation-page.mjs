// The input marks are taken during trusted keydown and visible DOM feedback.
// For SSE use the parsed snapshot read boundary, immediately before application
// code receives the snapshot. The transport and server are outside this metric.
export function installConversationMarks() {
  const editor = '.instruction-editor-control';
  let armed, pending;
  const original = ReadableStreamDefaultReader.prototype.read;
  ReadableStreamDefaultReader.prototype.read = function () {
    return original.call(this).then(result => {
      if (armed?.kind === "stream" && result.value?.success === true &&
          result.value.value?.type === "snapshot" &&
          result.value.value.liveAssignments.some(item => item.parts?.some(part =>
            part.type === "text" && part.text.includes(armed.text)))) {
        begin();
      }
      return result;
    });
  };

  function textVisible(el, text) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const offset = node.data.indexOf(text);
      if (offset < 0) continue;
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + text.length);
      const rect = range.getBoundingClientRect();
      let left = Math.max(rect.left, 0);
      let right = Math.min(rect.right, innerWidth);
      let top = Math.max(rect.top, 0);
      let bottom = Math.min(rect.bottom, innerHeight);
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        const clip = parent.getBoundingClientRect();
        if (style.overflowX !== "visible") {
          left = Math.max(left, clip.left);
          right = Math.min(right, clip.right);
        }
        if (style.overflowY !== "visible") {
          top = Math.max(top, clip.top);
          bottom = Math.min(bottom, clip.bottom);
        }
      }
      if (right > left && bottom > top) return true;
    }
    return false;
  }
  function begin() {
    const target = armed;
    armed = null;
    performance.mark("start-" + target.id);
    pending = new Promise((resolve, reject) => {
      let frame, frames = 0;
      const observer = new MutationObserver(inspect);
      function cleanup() {
        observer.disconnect();
        cancelAnimationFrame(frame);
        removeEventListener("input", inspect, true);
      }
      function inspect() {
        const el = document.querySelector(target.selector);
        if (el?.textContent.includes(target.text) &&
            el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
            (target.kind === "input" ? document.activeElement === el : textVisible(el, target.text))) {
          performance.mark("ready-" + target.id);
          cleanup();
          resolve();
          return true;
        }
        return false;
      }
      function tick() {
        if (inspect()) return;
        if (++frames > 120) {
          cleanup();
          reject(Error("No visible update for " + target.id));
          return;
        }
        frame = requestAnimationFrame(tick);
      }
      observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
      if (target.kind === "input") addEventListener("input", inspect, true);
      frame = requestAnimationFrame(tick);
    });
  }
  addEventListener("keydown", event => {
    if (armed?.kind === "input" && event.isTrusted && event.key === "t" &&
        event.target.matches(editor)) begin();
  }, true);

  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  window.conversationBench = {
    async settle() { for (let i = 0; i < 5; i++) await frame(); },
    arm(target) { armed = target; pending = null; },
    async finish() {
      const timeout = performance.now() + 8000;
      while (!pending && performance.now() < timeout) await frame();
      if (!pending) throw Error("Missing input or SSE update");
      await pending;
      for (let i = 0; i < 5; i++) await frame();
    },
  };
}
