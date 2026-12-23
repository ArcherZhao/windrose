import { expect, test } from "@playwright/test";
import { installCollaborationProbe, type BenchmarkRow } from "./collaboration-benchmark-probe.ts";

const rows: BenchmarkRow[] = [
  { id: "a", session: "test", resultId: "ra", marker: "回复 A", instruction: "指令 A" },
  { id: "b", session: "test", resultId: "rb", marker: "回复 B", instruction: "指令 B" },
  { id: "c", session: "test", resultId: "rc", marker: "回复 C", instruction: "指令 C" },
];

function body(row: BenchmarkRow, tag = "p") {
  return `<article id="assignment-${row.id}" data-assignment="${row.id}"><div class="assignment-body">
    <div class="instruction">${row.instruction}</div>
    <div class="message-markdown" data-rendered-result="${row.resultId}"><${tag}>${row.marker}</${tag}></div>
  </div></article>`;
}
function shell(contents: string) {
  return `<style>
    .workspace-scroll { width: 400px; height: 180px; overflow: auto; }
    article, [data-pending-segment] { height: 110px; }
    p { margin: 0; }
    </style><button id="collaboration-node-a">A</button>
    <section class="workspace-scroll" aria-label="任务内容">${contents}</section>`;
}

for (const pending of ["view", "segment"] as const) {
  test(`visible neighbor delayed by ${pending} remains incomplete through both timing probes`, async ({ page }) => {
    const placeholder = pending === "view"
      ? '<article id="assignment-b" data-assignment="b" data-view-pending>等待展示</article>'
      : '<div data-pending-segment data-first-assignment="b" data-last-assignment="b">分段占位</div>';
    await page.setContent(shell(body(rows[0]) + placeholder + body(rows[2])));
    await page.evaluate(installCollaborationProbe, { rows, initial: "a" });
    await page.evaluate(() => (window as any).__collaborationProbe.armSwitch("a", false));
    await page.locator("#collaboration-node-a").click();
    const before = await page.evaluate(() => (window as any).__collaborationProbe.inspect("a"));
    expect(before.covered).toBe(true);
    expect(before.visible).toBeGreaterThan(0);
    expect(before.ready).toBe(false);
    expect(before.bodyMissing).toBe(0);
    expect(before.viewPending + before.segmentPending).toBe(1);
    const selector = pending === "view" ? "[data-view-pending]" : "[data-pending-segment]";
    const releaseAfterFrames = async () => {
      await page.evaluate(({ selector, markup }) => new Promise<void>(resolve => {
        let remaining = 5;
        function frame() {
          if (--remaining) requestAnimationFrame(frame);
          else {
            document.querySelector(selector)!.outerHTML = markup;
            resolve();
          }
        }
        requestAnimationFrame(frame);
      }), { selector, markup: body(rows[1]) });
    };
    await releaseAfterFrames();
    const switched = await page.evaluate(() => (window as any).__sample);
    expect(switched.timeout).toBe(false);
    expect(switched.blankFrames).toBeGreaterThan(0);
    expect(switched.blankMs).toBeGreaterThan(0);
    expect(switched.neighbors).toBeGreaterThan(switched.visible);

    // The same missing logical range must count during scrolling even though a
    // different complete article remains visible.
    await page.evaluate(({ placeholder }) => {
      document.getElementById("assignment-b")!.outerHTML = placeholder;
      const probe = (window as any).__collaborationProbe;
      probe.armScroll("a");
      document.querySelector(".workspace-scroll")!.scrollTop = 60;
    }, { placeholder });
    await releaseAfterFrames();
    const scroll = await page.evaluate(() => (window as any).__scrollSample);
    expect(scroll.moved).toBeGreaterThan(0);
    expect(scroll.blankFrames).toBeGreaterThan(0);
    expect(scroll.blankMs).toBeGreaterThan(0);
    expect(scroll.timeout).toBe(false);
  });
}

test("verify coverage and distinguish body/error/incorrect result from actual readable content", async ({ page }) => {
  await page.setContent(shell(body(rows[0]) + '<article data-assignment="b" data-body-missing data-body-pending>读取中</article>' + body(rows[2])));
  await page.evaluate(installCollaborationProbe, { rows, initial: "a" });
  const inspect = () => page.evaluate(() => (window as any).__collaborationProbe.inspect("a"));
  expect(await inspect()).toMatchObject({ ready: false, covered: true, bodyMissing: 1, errors: 0 });
  await page.locator('[data-body-missing]').evaluate(el => {
    el.removeAttribute("data-body-pending");
    el.innerHTML = '<p role="status">读取失败</p>';
  });
  expect(await inspect()).toMatchObject({ ready: false, covered: true, bodyMissing: 0, errors: 1 });
  await page.locator('[data-body-missing]').evaluate(el => {
    el.outerHTML = '<article data-assignment="b"><div class="assignment-body"><div class="instruction">指令 B</div><div class="message-markdown" data-rendered-result="ra">回复 A</div></div></article>';
  });
  expect(await inspect()).toMatchObject({ ready: false, covered: true, wrongContent: 1, errors: 0 });
  await page.locator('[data-assignment="b"]').evaluate(el => el.remove());
  expect(await inspect()).toMatchObject({ ready: false, covered: false, visible: 2 });
});

for (const tag of ["h1", "li", "code"]) {
  test(`first Markdown line in ${tag} is detected only with visible formal content`, async ({ page }) => {
    await page.setContent(shell(body(rows[0], tag).replace(rows[0].marker, '<span>回复</span><span> A</span>') + body(rows[1]) + body(rows[2])));
    await page.locator('[data-rendered-result="ra"]').evaluate(el => {
      el.insertAdjacentHTML("afterbegin", '<div class="message-markdown-fallback">回复 A</div>');
      (el.lastElementChild as HTMLElement).style.display = "none";
    });
    await page.evaluate(installCollaborationProbe, { rows, initial: "a" });
    await expect.poll(() => page.evaluate(() => (window as any).__collaborationProbe.startup.plain)).not.toBeNull();
    expect(await page.evaluate(() => (window as any).__collaborationProbe.startup.formatted)).toBeNull();
    await page.locator('[data-rendered-result="ra"]').evaluate(el => {
      el.querySelector(".message-markdown-fallback")!.remove();
      (el.lastElementChild as HTMLElement).style.display = "";
    });
    await expect.poll(() => page.evaluate(() => (window as any).__collaborationProbe.startup.formatted)).not.toBeNull();
    const timing = await page.evaluate(() => (window as any).__collaborationProbe.startup);
    expect(timing.formatted).toBeGreaterThan(timing.plain);
  });
}

for (const blocked of ["visibility", "opacity", "ancestor visibility", "ancestor opacity", "hidden token", "raw div", "overlay", "ancestor clipping"] as const) {
  test(`first line does not count as ready while ${blocked} prevents formal display`, async ({ page }) => {
    await page.setContent(shell(rows.map(row => body(row)).join("")));
    await page.locator('[data-rendered-result="ra"]').evaluate((el, blocked) => {
      if (blocked === "overlay") {
        const paragraph = el.querySelector("p")!;
        paragraph.insertAdjacentHTML("beforeend", '<span style="position:absolute;inset:0;background:white"></span>');
        paragraph.style.position = "relative";
      } else if (blocked === "ancestor clipping") {
        (el as HTMLElement).style.cssText = "height:0;overflow:hidden";
      } else if (blocked === "raw div") el.innerHTML = "<div>回复 A</div>";
      else if (blocked === "hidden token") el.innerHTML = '<p>回复<span style="visibility:hidden"> A</span></p>';
      else {
        const hidden = blocked.startsWith("ancestor") ? el : el.firstElementChild!;
        (hidden as HTMLElement).style[blocked.endsWith("visibility") ? "visibility" : "opacity"] =
          blocked.endsWith("visibility") ? "hidden" : "0";
      }
    }, blocked);
    await page.evaluate(installCollaborationProbe, { rows, initial: "a" });
    // Allow the probe to observe actual browser frames before checking the
    // negative condition, so a probe that never runs cannot pass.
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await page.evaluate(() => (window as any).__collaborationProbe.startup.formatted)).toBeNull();
    expect(await page.evaluate(() => (window as any).__collaborationProbe.startup.text)).toBeNull();
    expect(await page.evaluate(() => (window as any).__collaborationProbe.startup.stable)).toBeNull();
    expect(await page.evaluate(() => (window as any).__collaborationProbe.inspect("a"))).toMatchObject({ ready: false, wrongContent: 1 });
    await page.locator('[data-rendered-result="ra"]').evaluate(el => {
      (el as HTMLElement).removeAttribute("style");
      el.innerHTML = "<p>回复 A</p>";
    });
    await expect.poll(() => page.evaluate(() => (window as any).__collaborationProbe.startup.formatted)).not.toBeNull();
    expect(await page.evaluate(() => (window as any).__collaborationProbe.inspect("a"))).toMatchObject({ ready: true });
  });
}

test("neighbor readiness rejects a covered visible marker and preserves offscreen body checks", async ({ page }) => {
  await page.setContent(shell(rows.map(row => body(row)).join("")));
  await page.evaluate(installCollaborationProbe, { rows, initial: "a" });
  const inspect = () => page.evaluate(() => (window as any).__collaborationProbe.inspect("a"));
  expect(await inspect()).toMatchObject({ ready: true, visible: 2 });
  await page.locator('[data-rendered-result="rb"]').evaluate(el => {
    (el as HTMLElement).style.position = "relative";
    el.insertAdjacentHTML("beforeend", '<div style="position:absolute;inset:0;background:white"></div>');
  });
  expect(await inspect()).toMatchObject({ ready: false, wrongContent: 1 });
  await page.locator('[data-rendered-result="rb"]').evaluate(el => {
    el.lastElementChild!.remove();
    (el as HTMLElement).style.marginTop = "75px";
  });
  // Part of B's card is still visible, while its complete marker is below the fold.
  expect(await inspect()).toMatchObject({ ready: true, visible: 2 });
});

test("stable first-jump experiment holds optional idle preparation only until activation", async ({ page }) => {
  await page.setContent(shell(rows.map(row => body(row)).join("")));
  await page.evaluate(installCollaborationProbe, { rows, initial: "a", firstJump: "stable" });
  await page.evaluate(() => {
    (window as any).__idleCalls = [];
    const canceled = requestIdleCallback(() => (window as any).__idleCalls.push("canceled"));
    cancelIdleCallback(canceled);
    requestIdleCallback(() => (window as any).__idleCalls.push("optional"));
    requestIdleCallback(() => (window as any).__idleCalls.push("timed"), { timeout: 10 });
  });
  await expect.poll(() => page.evaluate(() => (window as any).__idleCalls)).toEqual(["timed"]);
  await expect.poll(() => page.evaluate(() => (window as any).__collaborationProbe.startup.stable)).not.toBeNull();
  expect(await page.evaluate(() => (window as any).__collaborationProbe.startup.idle)).toBeNull();
  await page.evaluate(() => (window as any).__collaborationProbe.armSwitch("a", true));
  await page.locator("#collaboration-node-a").click();
  const sampled = await page.evaluate(() => (window as any).__sample);
  expect(sampled.initialState.observedFirstJump).toBe("stable");
  expect(sampled.initialState.idlePolicy).toBe("withhold-optional-idle-callbacks");
  await expect.poll(() => page.evaluate(() => (window as any).__idleCalls)).toEqual(["timed", "optional"]);
});

// Artificially put synchronous work in the exact DOM read that can trigger
// layout. The fixture remains visible throughout, so the measured difference
// specifically exercises the probe's timing boundaries.
for (const delayed of ["target", "neighbor"] as const) {
  test(`same-frame verification reports a ${delayed} geometry delay separately`, async ({ page }) => {
    await page.setContent(shell(rows.map(row => body(row)).join("")));
    await page.evaluate(installCollaborationProbe, { rows, initial: "a" });
    await expect.poll(() => page.evaluate(() => (window as any).__collaborationProbe.startup.stable)).not.toBeNull();
    await page.evaluate(delayed => {
      const element = document.querySelector(delayed === "target" ? ".workspace-scroll" : "#assignment-b")!;
      const original = element.getBoundingClientRect.bind(element);
      const delayedReads: { start: number; end: number }[] = [];
      (window as any).__delayedReads = delayedReads;
      document.getElementById("collaboration-node-a")!.addEventListener("click", () => {
        element.getBoundingClientRect = () => {
          const start = performance.now();
          while (performance.now() - start < 30) { /* simulate a synchronous layout */ }
          delayedReads.push({ start, end: performance.now() });
          return original();
        };
      }, { once: true });
      (window as any).__collaborationProbe.armSwitch("a", false);
    }, delayed);
    await page.locator("#collaboration-node-a").click();
    const sample = await page.evaluate(() => (window as any).__sample);
    expect(sample.timeout).toBe(false);
    expect(sample.visibleVerificationMs).toBeCloseTo(sample.visibleVerified - sample.visible, 6);
    expect(sample.stableVerificationMs).toBeCloseTo(sample.stableVerified - sample.stable, 6);
    expect(sample.neighborsVerificationMs).toBeCloseTo(sample.neighborsVerified - sample.neighbors, 6);
    expect(sample.neighborsVerified).toBeGreaterThanOrEqual(sample.visibleVerified);
    expect(sample.neighborsVerificationMs).toBeGreaterThanOrEqual(29);
    if (delayed === "target") {
      expect(sample.visibleVerificationMs).toBeGreaterThanOrEqual(29);
      expect(sample.stableVerificationMs).toBeGreaterThanOrEqual(29);
    } else {
      const delayedReads = await page.evaluate(() => (window as any).__delayedReads as { start: number; end: number }[]);
      const stableRead = delayedReads.find(read => read.start >= sample.began + sample.stable)!;
      // Check the real delayed reads, not an upper bound on unrelated runtime
      // costs such as background load or a garbage collection in another frame.
      expect(sample.began + sample.visibleVerified).toBeLessThanOrEqual(delayedReads[0].start);
      expect(sample.began + sample.neighborsVerified).toBeGreaterThanOrEqual(delayedReads[0].end);
      expect(sample.began + sample.stableVerified).toBeLessThanOrEqual(stableRead.start);
    }
  });
}

test("canceled pointer sample settles and the next activation has its own input", async ({ page }) => {
  await page.setContent(shell(rows.map(row => body(row)).join("")));
  await page.evaluate(installCollaborationProbe, { rows, initial: "a" });
  const first = await page.evaluate(() => {
    const button = document.getElementById("collaboration-node-a")!;
    const w = window as any;
    w.__collaborationProbe.armSwitch("a", false, { inputTimeoutMs: 300 });
    button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 7, isPrimary: true, pointerType: "touch" }));
    button.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerId: 7, isPrimary: true, pointerType: "touch" }));
    return w.__sample;
  });
  expect(first).toMatchObject({ outcome: "not-activated", cancelReason: "pointercancel", timeout: true, visible: null });
  expect(first.input).toMatchObject({ kind: "pointer", pointerType: "touch", activatedAt: null, pressToVisible: null });
  await page.evaluate(() => (window as any).__collaborationProbe.armSwitch("a", false));
  await page.locator("#collaboration-node-a").click();
  const second = await page.evaluate(() => (window as any).__sample);
  expect(second).toMatchObject({ outcome: "activated", cancelReason: null, timeout: false });
  expect(second.input).toMatchObject({ kind: "pointer", pointerType: "mouse", key: null });
  expect(second.input.startedAt).toBeGreaterThanOrEqual(first.input.startedAt);
  expect(second.input.releasedAt).toBeGreaterThanOrEqual(second.input.startedAt);
  expect(second.input.pressToVisible).toBeCloseTo(second.began + second.visible - second.input.startedAt, 6);
  expect(second.input.releaseToVisible).toBeCloseTo(second.began + second.visible - second.input.releasedAt, 6);
});

for (const reason of ["activation-timeout", "input-timeout", "drag", "blur", "superseded", "pagehide"] as const) {
  test(`unactivated ${reason} sample settles`, async ({ page }) => {
    await page.setContent(shell(rows.map(row => body(row)).join("")));
    await page.evaluate(installCollaborationProbe, { rows, initial: "a" });
    const sample = await page.evaluate(async reason => {
      const w = window as any;
      const button = document.getElementById("collaboration-node-a")!;
      w.__collaborationProbe.armSwitch("a", false, { activationTimeoutMs: 100, inputTimeoutMs: 100 });
      const old = w.__sample;
      if (reason !== "activation-timeout") {
        button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 9, isPrimary: true, pointerType: "mouse" }));
      }
      if (reason === "drag") {
        document.body.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 9, isPrimary: true, pointerType: "mouse" }));
      }
      if (reason === "blur") window.dispatchEvent(new Event("blur"));
      if (reason === "pagehide") window.dispatchEvent(new Event("pagehide"));
      if (reason === "superseded") w.__collaborationProbe.armSwitch("a", false, { activationTimeoutMs: 100, inputTimeoutMs: 100 });
      return old;
    }, reason);
    expect(sample).toMatchObject({ outcome: "not-activated", cancelReason: reason, timeout: true, visible: null });
    expect(sample.input).toMatchObject({ activatedAt: null, releaseToVisible: null });
  });
}

for (const key of ["Enter", "Space"] as const) {
  test(`keyboard ${key} activation preserves release order`, async ({ page }) => {
    await page.setContent(shell(rows.map(row => body(row)).join("")));
    await page.evaluate(installCollaborationProbe, { rows, initial: "a" });
    await page.locator("#collaboration-node-a").focus();
    await page.evaluate(() => (window as any).__collaborationProbe.armSwitch("a", false));
    await page.keyboard.down(key);
    if (key === "Enter") {
      // Enter activates on keydown. Delay the key release until after visibility
      // and stability, exercising an actually observed late release.
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    }
    await page.keyboard.up(key);
    const sample = await page.evaluate(() => (window as any).__sample);
    expect(sample).toMatchObject({ outcome: "activated", cancelReason: null, timeout: false });
    expect(sample.input).toMatchObject({ kind: "keyboard", key: key === "Space" ? " " : "Enter" });
    expect(sample.input.pressToVisible).toBeGreaterThanOrEqual(0);
    expect(sample.input.releasedAt).not.toBeNull();
    if (key === "Enter") {
      expect(sample.input.releasedAt).toBeGreaterThan(sample.began + sample.visible);
      expect(sample.input.releaseToVisible).toBeNull();
    } else {
      expect(sample.input.releasedAt).toBeLessThanOrEqual(sample.began);
      expect(sample.input.releaseToVisible).toBeGreaterThanOrEqual(0);
    }
  });
}

test("click without a tracked press remains a valid assistive activation", async ({ page }) => {
  await page.setContent(shell(rows.map(row => body(row)).join("")));
  await page.evaluate(installCollaborationProbe, { rows, initial: "a" });
  await page.evaluate(() => {
    (window as any).__collaborationProbe.armSwitch("a", false);
    document.getElementById("collaboration-node-a")!.click();
  });
  const sample = await page.evaluate(() => (window as any).__sample);
  expect(sample).toMatchObject({ outcome: "activated", cancelReason: null, timeout: false });
  expect(sample.input).toMatchObject({ kind: "assistive", startedAt: null, releasedAt: null, pressToVisible: null, releaseToVisible: null });
});

test("late pointer release and click from a replaced sample cannot activate the replacement", async ({ page }) => {
  await page.setContent(shell(rows.map(row => body(row)).join("")));
  await page.evaluate(installCollaborationProbe, { rows, initial: "a" });
  const button = page.locator("#collaboration-node-a");
  await page.evaluate(() => (window as any).__collaborationProbe.armSwitch("a", false));
  await button.hover();
  await page.mouse.down();
  const replaced = await page.evaluate(() => {
    const w = window as any;
    const old = w.__sample;
    w.__collaborationProbe.armSwitch("a", false);
    return old;
  });
  expect(replaced).toMatchObject({ outcome: "not-activated", cancelReason: "superseded" });
  await page.mouse.up();
  await button.click();
  const next = await page.evaluate(() => (window as any).__sample);
  expect(next).toMatchObject({ outcome: "activated", timeout: false });
  expect(next.input.startedAt).toBeGreaterThan(replaced.input.startedAt);
});

test("late Space release cannot activate a newly armed sample", async ({ page }) => {
  await page.setContent(shell(rows.map(row => body(row)).join("")));
  await page.evaluate(installCollaborationProbe, { rows, initial: "a" });
  await page.locator("#collaboration-node-a").focus();
  await page.evaluate(() => (window as any).__collaborationProbe.armSwitch("a", false));
  await page.keyboard.down("Space");
  const replaced = await page.evaluate(() => {
    const w = window as any;
    const old = w.__sample;
    w.__collaborationProbe.armSwitch("a", false);
    return old;
  });
  expect(replaced).toMatchObject({ outcome: "not-activated", cancelReason: "superseded" });
  await page.keyboard.up("Space");
  await page.keyboard.press("Space");
  const next = await page.evaluate(() => (window as any).__sample);
  expect(next).toMatchObject({ outcome: "activated", timeout: false });
  expect(next.input.startedAt).toBeGreaterThan(replaced.input.startedAt);
});

test("superseding an activated sample cancels its frame and observation work", async ({ page }) => {
  // Prevent the first sample from settling normally until the second begins.
  await page.setContent(shell('<article id="assignment-a" data-assignment="a" data-body-missing data-body-pending></article>' + body(rows[1]) + body(rows[2])));
  await page.evaluate(installCollaborationProbe, { rows, initial: "a" });
  await page.evaluate(() => {
    (window as any).__collaborationProbe.armSwitch("a", false);
    document.getElementById("collaboration-node-a")!.click();
  });
  const replaced = await page.evaluate(markup => {
    const w = window as any;
    const old = w.__sample;
    w.__collaborationProbe.armSwitch("a", false);
    document.getElementById("assignment-a")!.outerHTML = markup;
    document.getElementById("collaboration-node-a")!.click();
    return old;
  }, body(rows[0]));
  expect(replaced).toMatchObject({ outcome: "activated", cancelReason: "superseded", timeout: true, visible: null });
  const next = await page.evaluate(() => (window as any).__sample);
  expect(next).toMatchObject({ outcome: "activated", timeout: false });
  expect(next.began).toBeGreaterThanOrEqual(replaced.began);
});

test.describe("touchscreen", () => {
  test.use({ hasTouch: true });

  test("tap records the matching touch press and release without a mouse substitute", async ({ page }) => {
    await page.setContent(shell(rows.map(row => body(row)).join("")));
    await page.evaluate(installCollaborationProbe, { rows, initial: "a" });
    await page.evaluate(() => (window as any).__collaborationProbe.armSwitch("a", false));
    await page.locator("#collaboration-node-a").tap();
    const sample = await page.evaluate(() => (window as any).__sample);
    expect(sample).toMatchObject({ outcome: "activated", timeout: false });
    expect(sample.input).toMatchObject({ kind: "pointer", pointerType: "touch" });
    expect(sample.input.pressToVisible).toBeGreaterThan(0);
    expect(sample.input.releaseToVisible).toBeGreaterThanOrEqual(0);
  });
});

test("losing the armed button's focus settles without activation", async ({ page }) => {
  await page.setContent(shell(rows.map(row => body(row)).join("")));
  await page.evaluate(installCollaborationProbe, { rows, initial: "a" });
  await page.locator("#collaboration-node-a").focus();
  await page.evaluate(() => (window as any).__collaborationProbe.armSwitch("a", false));
  await page.keyboard.down("Space");
  await page.evaluate(() => document.getElementById("collaboration-node-a")!.blur());
  await page.keyboard.up("Space");
  expect(await page.evaluate(() => (window as any).__sample)).toMatchObject({
    outcome: "not-activated", cancelReason: "blur", timeout: true, visible: null,
  });
});

test("activated timeout keeps the activation and does not fabricate visibility", async ({ page }) => {
  await page.setContent(shell('<article id="assignment-a" data-assignment="a" data-body-missing data-body-pending></article>' + body(rows[1]) + body(rows[2])));
  await page.evaluate(installCollaborationProbe, { rows, initial: "a" });
  await page.evaluate(() => {
    (window as any).__collaborationProbe.armSwitch("a", false, { activationTimeoutMs: 100, inputTimeoutMs: 100 });
    document.getElementById("collaboration-node-a")!.click();
  });
  const sample = await page.evaluate(() => (window as any).__sample);
  expect(sample).toMatchObject({ outcome: "activated", cancelReason: null, timeout: true, neighborTimeout: true,
    visible: null, visibleVerified: null, stable: null, stableVerified: null, neighbors: null, neighborsVerified: null });
  expect(sample.elapsed).toBeGreaterThanOrEqual(3400);
  expect(sample.input.activatedAt).toBe(sample.began);
});

for (const stale of ["Enter release", "Space suppressed release", "Enter suppressed repeat", "Space suppressed repeat",
  "Space native release", "Enter native repeat"] as const) {
  test(`a stale ${stale} cannot consume a later assistive click`, async ({ page }) => {
    await page.setContent(shell(rows.map(row => body(row)).join("")));
    await page.evaluate(installCollaborationProbe, { rows, initial: "a" });
    const button = page.locator("#collaboration-node-a");
    const key = stale.startsWith("Enter") ? "Enter" : "Space";
    await button.focus();
    await page.evaluate(() => {
      const w = window as any;
      w.__clicks = 0;
      document.getElementById("collaboration-node-a")!.addEventListener("click", () => w.__clicks++);
      w.__collaborationProbe.armSwitch("a", false);
    });
    await page.keyboard.down(key);
    const replaced = await page.evaluate(() => {
      const w = window as any;
      const old = w.__sample;
      w.__collaborationProbe.armSwitch("a", false, { activationTimeoutMs: 1000 });
      return old;
    });
    expect(replaced).toMatchObject({ outcome: key === "Enter" ? "activated" : "not-activated", cancelReason: "superseded" });
    const repeated = stale.endsWith("repeat");
    if (stale.includes("suppressed")) {
      await button.evaluate((el, repeated) => {
        el.addEventListener(repeated ? "keydown" : "keyup", event => event.preventDefault(), { once:true });
      }, repeated);
    }
    if (repeated) await page.keyboard.down(key);
    else await page.keyboard.up(key);
    const before = (key === "Enter" ? 1 : 0) + (stale.includes("native") ? 1 : 0);
    expect(await page.evaluate(() => (window as any).__clicks)).toBe(before);
    const assistiveAt = await button.evaluate(el => {
      const at = performance.now();
      (el as HTMLButtonElement).click();
      return at;
    });
    const next = await page.evaluate(() => (window as any).__sample);
    if (repeated) await page.keyboard.up(key);
    expect(await page.evaluate(() => (window as any).__clicks)).toBe(before + 1);
    expect(next).toMatchObject({ outcome: "activated", cancelReason:null, timeout:false,
      input:{kind:"assistive",startedAt:null,releasedAt:null,pressToVisible:null,releaseToVisible:null} });
    expect(next.began).toBeGreaterThanOrEqual(assistiveAt);
  });
}

test("a blocked old pointer activation cannot consume a later assistive click", async ({ page }) => {
  await page.setContent(shell(rows.map(row => body(row)).join("")));
  await page.evaluate(installCollaborationProbe, { rows, initial:"a" });
  const button = page.locator("#collaboration-node-a");
  await page.evaluate(() => {
    const w = window as any;
    w.__clicks = 0;
    document.getElementById("collaboration-node-a")!.addEventListener("click", () => w.__clicks++);
    w.__collaborationProbe.armSwitch("a",false);
  });
  await button.hover();
  await page.mouse.down();
  const replaced = await page.evaluate(() => {
    const w = window as any;
    const old = w.__sample;
    w.__collaborationProbe.armSwitch("a",false,{activationTimeoutMs:1000});
    (document.getElementById("collaboration-node-a") as HTMLButtonElement).disabled = true;
    return old;
  });
  expect(replaced).toMatchObject({outcome:"not-activated",cancelReason:"superseded"});
  await page.mouse.up();
  expect(await page.evaluate(() => (window as any).__clicks)).toBe(0);
  await button.evaluate(el => {
    (el as HTMLButtonElement).disabled = false;
    (el as HTMLButtonElement).click();
  });
  expect(await page.evaluate(() => (window as any).__clicks)).toBe(1);
  expect(await page.evaluate(() => (window as any).__sample)).toMatchObject({
    outcome:"activated",cancelReason:null,timeout:false,input:{kind:"assistive",startedAt:null,releasedAt:null},
  });
});

test("邻居首行仅有边缘像素与外部栏重合时仍校验正文，目标和真实遮挡不得放行", async ({ page }) => {
  await page.setContent(shell(rows.map(row => body(row)).join("")) + '<footer style="position:fixed;left:0;right:0;bottom:0;background:white"></footer>');
  await page.locator('[data-rendered-result="rb"] p').evaluate(el => {
    const viewport = document.querySelector<HTMLElement>(".workspace-scroll")!;
    const range = document.createRange();
    range.selectNodeContents(el);
    const top = range.getBoundingClientRect().top;
    viewport.style.height = top - viewport.getBoundingClientRect().top + 1 + "px";
    document.querySelector("footer")!.style.top = top + "px";
  });
  await page.evaluate(installCollaborationProbe, { rows, initial: "b" });
  const inspect = () => page.evaluate(() => (window as any).__collaborationProbe.inspect("a"));
  await expect.poll(inspect).toMatchObject({ ready: true, visible: 2 });
  expect(await page.evaluate(() => (window as any).__collaborationProbe.readPosition("b"))).toBeUndefined();
  const line = page.locator('[data-rendered-result="rb"] p');
  await line.evaluate(el => { el.textContent = "错误的正文"; });
  expect(await inspect()).toMatchObject({ ready: false, wrongContent: 1 });
  await line.evaluate((el, marker) => {
    el.textContent = marker;
    document.querySelector<HTMLElement>(".workspace-scroll")!.style.height = "180px";
  }, rows[1].marker);
  expect(await inspect()).toMatchObject({ ready: false, wrongContent: 1 });
});
