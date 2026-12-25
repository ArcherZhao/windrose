// These helpers execute inside the measured browser. Keep the probe independent
// of product internals so it can compare both old and new production builds.
export type BenchmarkRow = { id: string; session: string; resultId?: string; marker: string; instruction: string };
export type FirstJump = "idle" | "stable" | "plain";

export function installCollaborationProbe({ rows, initial, firstJump = "idle" }: {
  rows: BenchmarkRow[]; initial: string; firstJump?: FirstJump;
}) {
  const w = window as any;
  const byId = new Map(rows.map(row => [row.id, row]));
  const sessions = new Map<string, BenchmarkRow[]>();
  for (const row of rows) {
    const members = sessions.get(row.session) ?? [];
    members.push(row);
    sessions.set(row.session, members);
  }
  const orders = new Map([...sessions].map(([session, members]) =>
    [session, new Map(members.map((member, index) => [member.id, index]))]));
  const viewport = () => document.querySelector<HTMLElement>('.workspace-scroll[aria-label="任务内容"]');
  const card = (id: string) => document.getElementById("assignment-" + id);
  function intersects(rect: DOMRect, box: DOMRect) {
    return rect.width > 0 && rect.height > 0 && rect.bottom > box.top && rect.top < box.bottom &&
      rect.right > box.left && rect.left < box.right;
  }

  function resultBlocks(element: Element, row: BenchmarkRow) {
    return row.resultId
      ? [...element.querySelectorAll<HTMLElement>('.message-markdown[data-rendered-result]')]
        .filter(block => block.dataset.renderedResult === row.resultId && block.textContent?.includes(row.marker))
      : [];
  }

  // Inspect standard Markdown blocks, including tokenized code, rather than
  // counting an arbitrary wrapper that happens to contain the marker text.
  const formalSelector = "p,h1,h2,h3,h4,h5,h6,li,pre,code";
  function formalBlocks(block: Element, row: BenchmarkRow) {
    return [...block.querySelectorAll(formalSelector)].filter(element =>
      !element.closest(".message-markdown-fallback") && element.textContent?.includes(row.marker));
  }

  // Locate the real first line even when Markdown produces an h1, list item,
  // or syntax-highlighted code spanning multiple text nodes. Checking a p or
  // a whole reply rectangle can mistake off-screen text for visible text.
  function markerRect(root: Element, marker: string, box: DOMRect, viewportBox: DOMRect) {
    const text = root.textContent ?? "";
    const start = text.indexOf(marker);
    if (start < 0) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const end = start + marker.length;
    let first: Text | undefined;
    let firstOffset = 0;
    let consumed = 0;
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      const next = consumed + node.length;
      // Range rectangles also exist for invisible text (for example an
      // transparent ancestor). Check only the nodes contributing to the marker;
      // native checkVisibility includes inherited visibility and opacity.
      if (next > start && consumed < end &&
        !node.parentElement?.checkVisibility({ visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: true })) return null;
      if (!first && next > start) {
        first = node;
        firstOffset = start - consumed;
      }
      if (first && next >= end) {
        const range = document.createRange();
        range.setStart(first, firstOffset);
        range.setEnd(node, end - consumed);
        const rect = range.getClientRects()[0];
        if (!rect || !intersects(rect, box)) return null;
        // A Range has geometry even when an overflow ancestor clips it or
        // another element covers it. A browser hit test checks both at once.
        // Neighbor readiness also tracks loaded cards whose first line has
        // already scrolled past the viewport. Keep their existing geometry check.
        if (intersects(rect, viewportBox)) {
          const left = Math.max(0, rect.left, viewportBox.left);
          const top = Math.max(0, rect.top, viewportBox.top);
          const right = Math.min(window.innerWidth, rect.right, viewportBox.right);
          const bottom = Math.min(window.innerHeight, rect.bottom, viewportBox.bottom);
          if (left >= right || top >= bottom) return null;
          const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
          if (!hit?.contains(first) || !root.contains(hit)) {
            // A fractional viewport boundary can leave a sliver of a neighbor
            // under the adjacent dock. Treat only that sliver as offscreen,
            // never a timed target, an in-card cover or a deeper obstruction.
            if (box === viewportBox || !hit || viewport()?.contains(hit)) return null;
            const cover = hit.getBoundingClientRect();
            const edge = 2;
            const clippedBelow = rect.top >= viewportBox.bottom - edge && rect.bottom > viewportBox.bottom &&
              cover.top >= viewportBox.bottom - edge && cover.bottom > viewportBox.bottom;
            const clippedAbove = rect.bottom <= viewportBox.top + edge && rect.top < viewportBox.top &&
              cover.bottom <= viewportBox.top + edge && cover.top < viewportBox.top;
            if (!clippedBelow && !clippedAbove) return null;
          }
        }
        return rect;
      }
      consumed = next;
    }
    return null;
  }

  function targetRect(id: string, box?: DOMRect, viewportBox = box) {
    const row = byId.get(id), element = card(id);
    if (!row || !element || !box || !viewportBox) return {};
    let plain: DOMRect | undefined;
    let formatted: DOMRect | undefined;
    for (const block of resultBlocks(element, row)) {
      const fallback = block.querySelector(".message-markdown-fallback");
      // Old Suspense may keep a hidden formatted tree next to its fallback.
      if (fallback) plain = markerRect(fallback, row.marker, box, viewportBox) ?? plain;
      for (const child of formalBlocks(block, row)) {
        formatted = markerRect(child, row.marker, box, viewportBox) ?? formatted;
        if (formatted) break;
      }
    }
    return { plain, formatted };
  }

  // Rows that intersect the viewport must have actual fixture content, or be
  // explicitly counted as unresolved. Validate logical coverage from fixture
  // order as well, so a segment without articles cannot hide missing content.
  function inspectFrame(id: string, area: HTMLElement, box: DOMRect) {
    const row = byId.get(id);
    const expected = row ? sessions.get(row.session) ?? [] : [];
    const order = (row && orders.get(row.session)) ?? new Map<string, number>();
    const elements = [...area.querySelectorAll<HTMLElement>("article[data-assignment],[data-pending-segment]")];
    let logical = 0;
    let coverageError = false;
    let visible = 0, bodyMissing = 0, viewPending = 0, segmentPending = 0, errors = 0, wrongContent = 0;
    let visibleLive = 0, cards = 0, bodies = 0, plainBodies = 0;
    for (const el of elements) {
      const segment = el.hasAttribute("data-pending-segment");
      const rect = el.getBoundingClientRect();
      const shown = intersects(rect, box);
      if (rect.width <= 0 || rect.height <= 0) coverageError = true;
      if (segment) {
        const first = order.get(el.dataset.firstAssignment ?? "");
        const last = order.get(el.dataset.lastAssignment ?? "");
        if (first === undefined || last === undefined || first !== logical || last < first) coverageError = true;
        else logical = last + 1;
        // Even an unrecognized placeholder is never silently treated as ready.
        if (shown) segmentPending++;
        continue;
      }
      cards++;
      const item = byId.get(el.dataset.assignment ?? "");
      if (!item || order.get(item.id) !== logical) coverageError = true;
      else logical++;
      const hasBody = Boolean(el.querySelector(".assignment-body"));
      if (hasBody) bodies++;
      if (!shown) continue;
      visible++;
      const missing = el.hasAttribute("data-body-missing");
      const pending = el.hasAttribute("data-view-pending") || Boolean(el.querySelector("[data-view-pending]"));
      const error = el.hasAttribute("data-body-error") ||
        (missing && !el.hasAttribute("data-body-pending") && Boolean(el.querySelector('[role="status"]')));
      if (error) errors++;
      else if (missing) bodyMissing++;
      else if (pending) viewPending++;
      else if (!item || !hasBody || el.querySelector(".instruction")?.textContent !== item.instruction) wrongContent++;
      else if (item.resultId) {
        const content = targetRect(item.id, rect, box);
        if (content.plain && !content.formatted) plainBodies++;
        else if (!content.formatted) wrongContent++;
      } else visibleLive++;
    }
    const covered = !coverageError && logical === expected.length;
    const ready = covered && (visible > 0) && !bodyMissing && !viewPending && !segmentPending && !errors && !wrongContent;
    return { ready, covered, visible, visibleLive, bodyMissing, viewPending, segmentPending, errors, wrongContent, cards, bodies, plainBodies };
  }

  // Preserve the original frame timestamp for comparison and record the end
  // of each successful check separately. A synchronous DOM read can force
  // pending layout, so the start of a frame alone cannot establish when the
  // target geometry or the neighbor check actually completed.
  type TimingField = "text" | "plain" | "formatted" | "visible" | "stable" | "neighbors" | "formattedNeighbors";
  function timingFields(...fields: TimingField[]) {
    return Object.fromEntries(fields.flatMap(field =>
      [[field, null], [field + "Verified", null], [field + "VerificationMs", null]]));
  }
  function recordTiming(state: any, field: TimingField, before: number, after: number) {
    if (state[field] !== null) return;
    state[field] = before;
    state[field + "Verified"] = after;
    state[field + "VerificationMs"] = after - before;
  }
  function resetTiming(state: any, ...fields: TimingField[]) {
    for (const field of fields) {
      state[field] = null;
      state[field + "Verified"] = null;
      state[field + "VerificationMs"] = null;
    }
  }

  const startup: any = { ...timingFields("text", "plain", "formatted", "stable", "neighbors", "formattedNeighbors"), idle: null,
    superseded: false, idlePolicy: firstJump === "stable" ? "withhold-optional-idle-callbacks" : "normal" };
  let startupEnded = false;
  // Playwright actionability can consume an idle frame before even the first
  // click after stabilization. Hold optional idle callbacks for this isolated
  // experiment; normal timers, timed idle requests and animation frames run.
  const nativeIdle = window.requestIdleCallback.bind(window);
  const nativeCancelIdle = window.cancelIdleCallback.bind(window);
  const deferred = new Map<number, { callback: IdleRequestCallback; native?: number }>();
  let nextHandle = -1;
  let holdOptionalIdle = firstJump === "stable";
  if (holdOptionalIdle) {
    window.requestIdleCallback = (callback, options) => {
      if (!holdOptionalIdle || options?.timeout !== undefined) return nativeIdle(callback, options);
      const handle = nextHandle--;
      deferred.set(handle, { callback });
      return handle;
    };
    window.cancelIdleCallback = handle => {
      const entry = deferred.get(handle);
      if (!entry) return nativeCancelIdle(handle);
      if (entry.native !== undefined) nativeCancelIdle(entry.native);
      deferred.delete(handle);
    };
  }
  function releaseIdle() {
    holdOptionalIdle = false;
    for (const [handle, entry] of deferred) {
      entry.native = nativeIdle(deadline => {
        deferred.delete(handle);
        entry.callback(deadline);
      });
    }
  }
  let startupOffset: number | undefined, startupFrames = 0;
  function startupTick() {
    if (startupEnded) return;
    const now = performance.now(), area = viewport();
    if (area) {
      const box = area.getBoundingClientRect();
      const { plain, formatted } = targetRect(initial, box);
      const targetVerified = performance.now();
      if (plain || formatted) recordTiming(startup, "text", now, targetVerified);
      if (plain) recordTiming(startup, "plain", now, targetVerified);
      if (formatted) {
        recordTiming(startup, "formatted", now, targetVerified);
        const offset = formatted.top - box.top;
        startupFrames = startupOffset !== undefined && Math.abs(startupOffset - offset) <= 0.5 ? startupFrames + 1 : 0;
        startupOffset = offset;
        if (startupFrames >= 2 && startup.stable === null) {
          recordTiming(startup, "stable", now, performance.now());
          requestIdleCallback(deadline => {
            if (!startupEnded && deadline.timeRemaining() > 0) startup.idle = performance.now();
          });
        }
      } else {
        startupOffset = undefined;
        startupFrames = 0;
      }
      if ((plain || formatted) && startup.formattedNeighbors === null) {
        const frame = inspectFrame(initial, area, box);
        const neighborsVerified = performance.now();
        if (frame.ready) {
          recordTiming(startup, "neighbors", now, neighborsVerified);
          if (!frame.plainBodies) recordTiming(startup, "formattedNeighbors", now, neighborsVerified);
        }
      }
    }
    if (now < 10000 && (startup.stable === null || startup.formattedNeighbors === null)) requestAnimationFrame(startupTick);
  }
  requestAnimationFrame(startupTick);

  // Record actual JSON consumption instead of inferring it from responseEnd.
  // Limit instrumentation to the relevant body endpoint and one promise link.
  const bodyReads: { ids: string[]; start: number; end?: number }[] = [];
  const responseJson = Response.prototype.json;
  Response.prototype.json = function () {
    const search = new URL(this.url || location.href).searchParams;
    if (search.get("view") !== "bodies") return responseJson.call(this);
    const reading = { ids: search.get("ids")?.split(",") ?? [], start: performance.now(), end: undefined as number | undefined };
    bodyReads.push(reading);
    return responseJson.call(this).then(value => {
      reading.end = performance.now();
      return value;
    });
  };

  function captureStartup() {
    const area = viewport();
    const shape = area ? targetRect(initial, area.getBoundingClientRect()) : {};
    const now = performance.now();
    return { ...startup, stableAge: startup.stable === null ? null : now - startup.stable,
      idleAge: startup.idle === null ? null : now - startup.idle,
      observedFirstJump: shape.formatted ? (startup.idle !== null ? "idle" : startup.stable === null ? "formatted" : "stable") : shape.plain ? "plain" : "unavailable" };
  }

  function countIncomplete(frame: ReturnType<typeof inspectFrame>, totals: Record<string, number>) {
    if (!frame.covered) totals.coverageErrorFrames = (totals.coverageErrorFrames ?? 0) + 1;
    for (const field of ["bodyMissing", "viewPending", "segmentPending", "errors", "wrongContent"] as const) {
      if (frame[field]) totals[field] = (totals[field] ?? 0) + 1;
    }
  }

  type CancelReason = "activation-timeout" | "input-timeout" | "pointercancel" | "drag" | "blur" |
    "superseded" | "pagehide" | "input-mismatch";
  type InputKind = "pointer" | "keyboard" | "assistive";
  function armSwitch(id: string, firstJump: boolean, { activationTimeoutMs = 5000, inputTimeoutMs = 3500 } = {}) {
    w.__cancelArmedSwitch?.();
    const row = byId.get(id)!;
    w.__sample = new Promise(resolve => {
      const buttonId = "collaboration-node-" + id;
      const listeners = new AbortController();
      const { signal } = listeners;
      const armedAt = performance.now();
      const input: {
        kind: InputKind | null; startedAt: number | null; releasedAt: number | null;
        startObservedAt: number | null; releaseObservedAt: number | null; activatedAt: number | null;
        pointerType: string | null; key: string | null;
      } = { kind: null, startedAt: null, releasedAt: null, startObservedAt: null, releaseObservedAt: null,
        activatedAt: null, pointerType: null, key: null };
      const state: any = { began: null, dom: null, ...timingFields("text", "visible", "neighbors", "formattedNeighbors", "stable"),
        frames: 0, blankFrames: 0, blankMs: 0, incompleteFrames: {}, peakCards: 0, peakBodies: 0,
        firstJump, initialState: undefined };
      let pointerId: number | null = null;
      let pointerStart: { x: number; y: number } | undefined;
      let moved = false;
      let unmatchedActivation: KeyboardEvent | undefined;
      let lastOffset: number | undefined, lastFrame = 0, finishedAt = 0;
      let settled = false;
      let timeoutHandle = 0, animationHandle = 0;
      let observer: MutationObserver | undefined;

      function onTarget(event: Event) {
        const button = document.getElementById(buttonId);
        return Boolean(button && event.composedPath().includes(button));
      }
      function scheduleTimeout(ms: number, callback: () => void) {
        clearTimeout(timeoutHandle);
        timeoutHandle = window.setTimeout(callback, ms);
      }
      function inputToVisible(at: number | null, visible: number | null) {
        if (state.began === null || visible === null || at === null) return null;
        const observedAt = state.began + visible;
        return observedAt >= at ? observedAt - at : null;
      }
      const cancel = () => finish("superseded");
      w.__cancelArmedSwitch = cancel;
      function finish(reason: CancelReason | null = null) {
        if (settled) return;
        settled = true;
        listeners.abort();
        clearTimeout(timeoutHandle);
        cancelAnimationFrame(animationHandle);
        observer?.disconnect();
        if (w.__cancelArmedSwitch === cancel) w.__cancelArmedSwitch = undefined;
        const began = state.began;
        const elapsed = performance.now() - (began ?? armedAt);
        const entries = began === null ? [] : performance.getEntriesByType("resource") as PerformanceResourceTiming[];
        const resource = entries.find(entry => {
          const url = new URL(entry.name);
          return entry.startTime >= began && url.searchParams.get("view") === "bodies" && url.searchParams.get("ids")?.split(",").includes(id);
        });
        const consumption = began === null ? undefined : bodyReads.find(read => read.start >= began && read.ids.includes(id));
        resolve({ ...state, elapsed, outcome: began === null ? "not-activated" : "activated", cancelReason: reason,
          timeout: reason !== null || !finishedAt, neighborTimeout: state.neighbors === null,
          input: { ...input,
            pressToVisible: inputToVisible(input.startedAt, state.visible),
            releaseToVisible: inputToVisible(input.releasedAt, state.visible),
            pressToVisibleVerified: inputToVisible(input.startedAt, state.visibleVerified),
            releaseToVisibleVerified: inputToVisible(input.releasedAt, state.visibleVerified) },
          requestStart: resource ? resource.startTime - began : null, responseEnd: resource ? resource.responseEnd - began : null,
          jsonStart: consumption ? consumption.start - began : null,
          jsonEnd: consumption?.end !== undefined ? consumption.end - began : null,
          statusOverlap: entries.filter(entry => new URL(entry.name).pathname.endsWith("/events") &&
            entry.responseEnd >= began - 30 && entry.startTime <= began + (state.visible ?? elapsed)).length });
      }
      function startInput(kind: InputKind, event: Event) {
        unmatchedActivation = undefined;
        input.kind = kind;
        input.startedAt = event.timeStamp;
        input.startObservedAt = performance.now();
        scheduleTimeout(inputTimeoutMs, () => finish(moved ? "drag" : "input-timeout"));
      }
      function releaseInput(event: Event) {
        if (input.releasedAt !== null) return;
        input.releasedAt = event.timeStamp;
        input.releaseObservedAt = performance.now();
      }
      function pointerdown(event: PointerEvent) {
        if (state.began !== null || !event.isPrimary || event.button !== 0) return;
        if (input.kind !== null) {
          finish("input-mismatch");
          return;
        }
        if (!onTarget(event)) return;
        pointerId = event.pointerId;
        pointerStart = { x: event.clientX, y: event.clientY };
        input.pointerType = event.pointerType;
        startInput("pointer", event);
      }
      function pointermove(event: PointerEvent) {
        if (state.began !== null || event.pointerId !== pointerId || !pointerStart) return;
        if (Math.hypot(event.clientX - pointerStart.x, event.clientY - pointerStart.y) > 8) moved = true;
      }
      function pointerup(event: PointerEvent) {
        if (event.pointerId !== pointerId || input.kind !== "pointer") return;
        releaseInput(event);
        if (state.began === null && !onTarget(event)) finish("drag");
      }
      function pointercancel(event: PointerEvent) {
        if (event.pointerId === pointerId && state.began === null) finish("pointercancel");
      }
      const isActivationKey = (key: string) => key === "Enter" || key === " ";
      function keydown(event: KeyboardEvent) {
        if (state.began !== null || !isActivationKey(event.key) || !onTarget(event) || event.isComposing) return;
        // A held Enter key from a canceled sample can still generate a
        // default click on keydown. Space repeats do not activate a button.
        if (event.repeat) {
          if (event.isTrusted && event.key === "Enter" && (input.kind !== "keyboard" || input.key !== event.key)) {
            unmatchedActivation = event;
          }
          return;
        }
        if (input.kind !== null) {
          finish("input-mismatch");
          return;
        }
        input.key = event.key;
        startInput("keyboard", event);
      }
      function keyup(event: KeyboardEvent) {
        if (input.kind === "keyboard" && event.key === input.key) releaseInput(event);
        // Only Space can produce its native click on release; an unmatched
        // Enter keyup never suppresses the following activation.
        else if (state.began === null && onTarget(event) && event.isTrusted && event.key === " ") {
          unmatchedActivation = event;
        }
      }
      function focusout(event: FocusEvent) {
        if (state.began !== null || input.kind === null || !onTarget(event)) return;
        const button = document.getElementById(buttonId);
        if (!(event.relatedTarget instanceof Node) || !button?.contains(event.relatedTarget)) finish("blur");
      }

      function start(event: MouseEvent) {
        if (state.began !== null || !onTarget(event)) return;
        // Pointer clicks must belong to the press captured for this sample.
        // Keyboard and assistive activations use detail zero in the browser.
        if (event.detail > 0 && (input.kind !== "pointer" ||
            (event instanceof PointerEvent && event.pointerId !== pointerId))) return;
        // Chromium gives a native keyboard click the timestamp of its
        // triggering event. Match that event rather than suppressing the next
        // zero-detail click (which may be independent assistive activation).
        const unmatched = unmatchedActivation;
        unmatchedActivation = undefined;
        if (event.detail === 0 && event.isTrusted && unmatched &&
            !unmatched.defaultPrevented && unmatched.timeStamp === event.timeStamp) return;
        if (event.detail === 0 && input.kind === "pointer") return;
        input.kind ??= "assistive";
        const began = performance.now();
        input.activatedAt = began;
        state.began = began;
        state.initialState = firstJump ? captureStartup() : undefined;
        lastFrame = began;
        if (firstJump) {
          startupEnded = true;
          startup.superseded = startup.stable === null || startup.formattedNeighbors === null;
          startup.heldIdleCallbacks = deferred.size;
          releaseIdle();
        }
        observer = new MutationObserver(() => {
          const element = card(id);
          if (state.dom === null && element && resultBlocks(element, row).some(block => formalBlocks(block, row).length > 0)) {
            state.dom = performance.now() - began;
          }
        });
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        // A timer also settles when frames stop (e.g. a background page).
        scheduleTimeout(3500, () => finish());
        animationHandle = requestAnimationFrame(tick);
      }
      function tick() {
        const now = performance.now(), elapsed = now - state.began, area = viewport();
        if (area) {
          const box = area.getBoundingClientRect();
          const { plain, formatted } = targetRect(id, box);
          const targetVerified = performance.now() - state.began;
          if (plain || formatted) recordTiming(state, "text", elapsed, targetVerified);
          if (formatted) {
            state.dom ??= elapsed;
            recordTiming(state, "visible", elapsed, targetVerified);
            const offset = formatted.top - box.top;
            if (lastOffset === undefined || Math.abs(offset - lastOffset) > 0.5) {
              state.frames = 0;
              resetTiming(state, "stable");
              finishedAt = 0;
            } else state.frames++;
            lastOffset = offset;
            if (state.frames >= 2) recordTiming(state, "stable", elapsed, performance.now() - state.began);
            const frame = inspectFrame(id, area, box);
            const neighborsVerified = performance.now() - state.began;
            state.lastFrame = frame;
            state.peakCards = Math.max(state.peakCards, frame.cards);
            state.peakBodies = Math.max(state.peakBodies, frame.bodies);
            if (frame.ready) {
              recordTiming(state, "neighbors", elapsed, neighborsVerified);
              if (!frame.plainBodies) recordTiming(state, "formattedNeighbors", elapsed, neighborsVerified);
              else resetTiming(state, "formattedNeighbors");
            } else {
              countIncomplete(frame, state.incompleteFrames);
              state.blankFrames++;
              state.blankMs += now - lastFrame;
              resetTiming(state, "neighbors", "formattedNeighbors");
              finishedAt = 0;
            }
            if (state.neighbors !== null && state.stable !== null && !finishedAt) finishedAt = now;
          } else {
            lastOffset = undefined;
            state.frames = 0;
            resetTiming(state, "stable", "neighbors", "formattedNeighbors");
            finishedAt = 0;
          }
        }
        lastFrame = now;
        if (elapsed >= 3500 || (finishedAt && now - finishedAt >= 32)) finish();
        else animationHandle = requestAnimationFrame(tick);
      }

      const capture = { capture: true, signal };
      document.addEventListener("pointerdown", pointerdown, capture);
      document.addEventListener("pointermove", pointermove, capture);
      document.addEventListener("pointerup", pointerup, capture);
      document.addEventListener("pointercancel", pointercancel, capture);
      document.addEventListener("dragstart", event => {
        if (state.began === null && input.kind === "pointer" && onTarget(event)) finish("drag");
      }, capture);
      document.addEventListener("keydown", keydown, capture);
      document.addEventListener("keyup", keyup, capture);
      document.addEventListener("focusout", focusout, capture);
      document.addEventListener("click", start, capture);
      window.addEventListener("blur", () => finish("blur"), { signal });
      window.addEventListener("pagehide", () => finish("pagehide"), { signal });
      scheduleTimeout(activationTimeoutMs, () => finish("activation-timeout"));
    });
  }

  function armScroll(id: string) {
    const area = viewport()!;
    const start = performance.now(), initialTop = area.scrollTop;
    let last = start, blankFrames = 0, blankMs = 0, frames = 0, minVisible = Infinity;
    const incompleteFrames: Record<string, number> = {};
    w.__scrollSample = new Promise(resolve => {
      function tick() {
        const now = performance.now(), moved = Math.abs(area.scrollTop - initialTop);
        let frame: ReturnType<typeof inspectFrame> | undefined;
        if (moved > 0) {
          frames++;
          frame = inspectFrame(id, area, area.getBoundingClientRect());
          minVisible = Math.min(minVisible, frame.visible);
          if (!frame.ready) {
            countIncomplete(frame, incompleteFrames);
            blankFrames++;
            blankMs += now - last;
          }
        }
        last = now;
        if ((now - start >= 600 && (!frame || frame.ready)) || now - start >= 3500) {
          resolve({ frames, blankFrames, blankMs: Math.round(blankMs * 10) / 10, incompleteFrames, moved,
            minVisible: Number.isFinite(minVisible) ? minVisible : null, timeout: Boolean(frame && !frame.ready), lastFrame: frame });
        } else requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    });
  }

  w.__collaborationProbe = { startup, armSwitch, armScroll, captureStartup,
    inspect: (id: string) => { const area = viewport()!; return inspectFrame(id, area, area.getBoundingClientRect()); },
    readPosition: (id: string) => {
      const area = viewport()!;
      const box = area.getBoundingClientRect();
      return targetRect(id, box).formatted?.top;
    } };
}
