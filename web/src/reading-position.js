// Content version for local reading coordinates. It never authorizes a source
// range or a delivery. Result and message-part identities are checked separately.
export function readingTextVersion(text) {
  let first = 2166136261;
  let second = 0x9e3779b9;
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    first = Math.imul(first ^ unit, 16777619);
    second = Math.imul(second ^ unit, 0x85ebca6b);
  }
  return text.length + ":" + (first >>> 0).toString(36) + ":" + (second >>> 0).toString(36);
}

export function cardAtReadingTop(cards, top) {
  // Normal task cards appear in one vertical column in DOM order. Binary
  // search avoids measuring every preceding placeholder on each navigation.
  let low = 0, high = cards.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (cards[mid].getBoundingClientRect().bottom > top) high = mid;
    else low = mid + 1;
  }
  if (low < cards.length && cards[low].getBoundingClientRect().bottom > top &&
      (!low || cards[low - 1].getBoundingClientRect().bottom <= top)) return cards[low];
  // Keep the existing behavior if no ordered candidate is found.
  return Array.prototype.find.call(cards, card => card.getBoundingClientRect().bottom > top);
}

const blockTags = new Set(["p", "li", "pre", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "table", "td", "th", "hr"]);

// Coordinate conversion is separate for the parser source and DOM text. A
// CRLF consumes one visual line break but two UTF-16 source units.
const normalizeLines = text => text.replace(/\r\n|\r/g, "\n");

function textLines(text) {
  const lines = [];
  let start = 0;
  for (const newline of text.matchAll(/\r\n|\r|\n/g)) {
    lines.push({ start, text: text.slice(start, newline.index) });
    start = newline.index + newline[0].length;
  }
  lines.push({ start, text: text.slice(start) });
  return lines;
}

// Markdown escapes, entities, and newline normalization can alter a text
// leaf. Match unchanged lines and exact prefixes/suffixes within each line.
// Offsets are anchored independently at both ends, never found by searching
// for matching repeated text farther down the document.
function exactTextRuns(source, rendered, from, sourceOffset) {
  const rawLines = textLines(source);
  const visibleLines = textLines(rendered);
  const runs = [];
  function add(raw, view, local, length) {
    if (!length) return;
    const start = sourceOffset(from + raw);
    const end = sourceOffset(from + raw + length);
    if (end - start === length) runs.push(start, end, view + local);
  }
  function matchLine(raw, visible, matchPrefix = true, matchSuffix = true) {
    let prefix = 0, suffix = 0;
    const size = Math.min(raw.text.length, visible.text.length);
    while (matchPrefix && prefix < size && raw.text[prefix] === visible.text[prefix]) prefix++;
    while (matchSuffix && suffix < size - prefix &&
      raw.text[raw.text.length - suffix - 1] === visible.text[visible.text.length - suffix - 1]) suffix++;
    add(raw.start, visible.start, 0, prefix);
    add(raw.start + raw.text.length - suffix, visible.start, visible.text.length - suffix, suffix);
  }
  if (rawLines.length === visibleLines.length) {
    for (let index = 0; index < rawLines.length; index++) matchLine(rawLines[index], visibleLines[index]);
  } else {
    // A decoded entity can introduce a newline. Keep exact lines from the
    // beginning and end, without treating differing line counts as equal.
    let start = 0, rawEnd = rawLines.length - 1, renderedEnd = visibleLines.length - 1;
    while (start <= rawEnd && start <= renderedEnd && rawLines[start].text === visibleLines[start].text) {
      matchLine(rawLines[start], visibleLines[start]);
      start++;
    }
    // Anchor the tails only at full matching lines. If the starting source
    // line also contains an exact suffix after the transformed text, match
    // it once on the appropriate side.
    while (rawEnd >= start && renderedEnd >= start && rawLines[rawEnd].text === visibleLines[renderedEnd].text) {
      matchLine(rawLines[rawEnd], visibleLines[renderedEnd]);
      rawEnd--;
      renderedEnd--;
    }
    if (start <= rawEnd && start <= renderedEnd) {
      if (rawEnd === start && renderedEnd === start)
        matchLine(rawLines[start], visibleLines[start]);
      else {
        matchLine(rawLines[start], visibleLines[start], true, false);
        if (rawEnd > start) matchLine(rawLines[rawEnd], visibleLines[renderedEnd], false, true);
      }
    }
    // Tail matches were appended in reverse order.
    const ordered = [];
    for (let index = 0; index < runs.length; index += 3) ordered.push(runs.slice(index, index + 3));
    ordered.sort((left, right) => left[0] - right[0]);
    return ordered.flat();
  }
  return runs;
}

// Store local text-leaf coordinates on an existing leaf block. Walk the
// actual DOM by node shape and ordinal and verify each text independently.
// A replacement image/link control cannot invalidate following text leaves.
function markMixedText(block, source, sourceOffset, limit) {
  function annotate(node, parent) {
    if (node.type === "text") {
      const rendered = normalizeLines(node.value);
      let from = node.position?.start?.offset;
      let to = node.position?.end?.offset;
      if (!Number.isInteger(from) || !Number.isInteger(to) || to > limit || !rendered) return null;
      // Inline-code text positions include delimiters. Trim them only when
      // the content itself can be checked.
      if (parent.tagName === "code") {
        const raw = source.slice(from, to);
        const fence = /^(`+)/.exec(raw)?.[0];
        if (fence && raw.endsWith(fence) && normalizeLines(raw.slice(fence.length, -fence.length)) === rendered) {
          from += fence.length;
          to -= fence.length;
        }
      }
      const runs = exactTextRuns(source.slice(from, to), rendered, from, sourceOffset);
      return runs.length ? { version: readingTextVersion(rendered), runs } : null;
    }
    if (node !== block && blockTags.has(node.tagName)) return null;
    const children = (node.children ?? []).filter(child => child.type === "element" || child.type === "text");
    if (children.some(child => child.type === "element" && blockTags.has(child.tagName))) return null;
    const shape = children.map(child => child.type === "text" ? "t" : "e").join("");
    const entries = children.flatMap((child, index) => {
      const data = annotate(child, node);
      return data ? [[index, data]] : [];
    });
    return entries.length ? { shape, entries } : null;
  }
  const map = annotate(block, null);
  if (map) block.properties["data-reading-text-map"] = JSON.stringify(map);
}

// HAST positions refer to the parser input, not flattened textContent. Add
// attributes after sanitization. These are navigation metadata, never quotes.
export function markReadingBlocks(offset = 0, limit = Infinity, lineEndings = null) {
  function sourceOffset(index) {
    // Streamdown normalizes CRLF to LF before splitting streaming blocks.
    // Positions after a normalized newline need to include the removed CR.
    const normalized = offset + index;
    let low = 0, high = lineEndings?.length ?? 0;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (lineEndings[middle] - middle < normalized) low = middle + 1;
      else high = middle;
    }
    return normalized + low;
  }
  return (tree, file) => {
    const source = String(file.value);
    function mark(node) {
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (node.type === "element" && blockTags.has(node.tagName) &&
          Number.isInteger(start) && Number.isInteger(end) && end > start && start < limit && end <= source.length) {
        node.properties["data-reading-start"] = sourceOffset(start);
        node.properties["data-reading-end"] = sourceOffset(Math.min(end, limit));
        if (node.tagName === "pre") {
          const code = node.children?.[0]?.children?.[0]?.value;
          const raw = source.slice(start, Math.min(end, limit));
          if (typeof code === "string") {
            const lines = [start, ...Array.from(raw.matchAll(/\r\n|\r|\n/g),
              newline => start + newline.index + newline[0].length)];
            const first = /^[ \t]{0,3}(?:`{3,}|~{3,})/.test(raw) ? 1 : 0;
            // Streamdown's code renderer trims trailing LF before rendering
            // one span per line. Keep source line starts on the pre wrapper.
            const count = code.replace(/\n+$/, "").split("\n").length;
            if (lines.length >= first + count)
              node.properties["data-reading-code-lines"] = lines.slice(first, first + count).map(sourceOffset).join(",");
          }
        }
        // A plain-text block (including a heading or list item without markup)
        // can be mapped down to a wrapped visual line. Mixed inline content
        // uses source intervals, never a ratio of formatted text length.
        if (node.tagName !== "pre" && node.children?.length === 1) {
          const child = node.children[0];
          const from = child.position?.start?.offset;
          const to = child.position?.end?.offset;
          if (child.type === "text" && Number.isInteger(from) &&
              Number.isInteger(to) && to <= limit && source.slice(from, to) === child.value &&
              sourceOffset(to) - sourceOffset(from) === to - from) {
            node.properties["data-reading-text-start"] = sourceOffset(from);
          }
        }
        if (node.tagName !== "pre" && node.children?.length && node.properties["data-reading-text-start"] === undefined)
          markMixedText(node, source, sourceOffset, limit);
      }
      for (const child of node.children ?? []) mark(child);
    }
    mark(tree);
  };
}

function textRect(node, index) {
  const range = node.ownerDocument.createRange();
  range.setStart(node, index);
  range.setEnd(node, Math.min(index + 1, node.length));
  return range.getBoundingClientRect();
}

function visibleTextPosition(element, viewportTop) {
  const node = element.firstChild;
  if (element.childNodes.length !== 1 || node?.nodeType !== Node.TEXT_NODE || !node.length) return null;
  // A visual line may wrap. The vertical coordinate of text positions is
  // ordered in this writing mode, including bidi text within each line.
  let low = 0, high = node.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (textRect(node, mid).bottom > viewportTop) high = mid;
    else low = mid + 1;
  }
  const index = Math.min(low, node.length - 1);
  return { index, top: textRect(node, index).top };
}

function mixedTextRuns(element) {
  const raw = element.dataset.readingTextMap;
  if (!raw) return null;
  const runs = [];
  function append(node, map) {
    if (map.version) {
      if (node.nodeType !== Node.TEXT_NODE || readingTextVersion(normalizeLines(node.data)) !== map.version) return;
      const removed = [...node.data.matchAll(/\r\n/g)].map(match => match.index);
      function rectAt(index) {
        // Convert normalized rendered coordinates back to the actual DOM
        // String offsets, which can differ from the parser and from source.
        let low = 0, high = removed.length;
        while (low < high) {
          const mid = (low + high) >>> 1;
          if (removed[mid] - mid < index) low = mid + 1;
          else high = mid;
        }
        return textRect(node, index + low);
      }
      for (let index = 0; index < map.runs.length; index += 3)
        runs.push({ start: map.runs[index], end: map.runs[index + 1],
          rendered: map.runs[index + 2], rectAt });
      return;
    }
    const children = [...node.childNodes].filter(child => child.nodeType === Node.TEXT_NODE ||
      child.nodeType === Node.ELEMENT_NODE);
    if (children.map(child => child.nodeType === Node.TEXT_NODE ? "t" : "e").join("") !== map.shape) return;
    for (const [index, child] of map.entries) append(children[index], child);
  }
  append(element, JSON.parse(raw));
  return runs.length ? runs : null;
}

function captureMixedText(element, viewportTop) {
  const runs = mixedTextRuns(element);
  if (!runs) return null;
  const reachesTop = run => run.rectAt(run.rendered + run.end - run.start - 1).bottom > viewportTop;
  let first = 0, end = runs.length;
  while (first < end) {
    const mid = (first + end) >>> 1;
    if (reachesTop(runs[mid])) end = mid;
    else first = mid + 1;
  }
  for (let index = first; index < runs.length; index++) {
    const run = runs[index];
    const { rectAt } = run;
    if (!reachesTop(run)) continue;
    let low = run.start, high = run.end;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (rectAt(run.rendered + mid - run.start).bottom > viewportTop) high = mid;
      else low = mid + 1;
    }
    if (low < run.end) return { source: low, top: rectAt(run.rendered + low - run.start).top };
  }
  return null;
}

function restoreMixedText(element, source) {
  const runs = mixedTextRuns(element);
  if (!runs) return null;
  for (const run of runs) {
    if (source < run.start) {
      // A few source syntax characters can prefix a real character (e.g.
      // emphasis, link bracket). Never jump to an unrelated short leaf.
      return run.start - source <= 3 ? run.rectAt(run.rendered) : null;
    }
    if (source < run.end) return run.rectAt(run.rendered + source - run.start);
  }
  return null;
}

const renderBlock = "[data-reading-start][data-reading-end]";
const partSelector = ".message-markdown[data-message-part][data-reading-version]";

function firstMappedBlock(part, top) {
  const candidates = part.querySelectorAll(renderBlock);
  // Prefer the first visible leaf over its enclosing list or blockquote.
  let block;
  for (const element of candidates) {
    const rect = element.getBoundingClientRect();
    if (!(rect.height > 0 && rect.bottom > top)) continue;
    if (block && !block.contains(element)) break;
    block = element;
  }
  return block;
}

function codeLines(block) {
  if (!block.dataset.readingCodeLines) return null;
  const body = block.querySelector('[data-streamdown="code-block-body"]');
  const rows = body?.querySelector("pre > code")?.children;
  const starts = block.dataset.readingCodeLines.split(",").map(Number);
  if (!rows?.length || rows.length !== starts.length) return null;
  return { body, rows, starts };
}

function captureCodeLine(block, viewportTop) {
  const code = codeLines(block);
  if (!code) return null;
  const bodyRect = code.body.getBoundingClientRect();
  if (viewportTop >= bodyRect.bottom || (viewportTop < bodyRect.top && code.body.scrollTop === 0)) return null;
  const top = Math.max(viewportTop, bodyRect.top + code.body.clientTop);
  const row = cardAtReadingTop(code.rows, top);
  if (!row || row.getBoundingClientRect().top >= bodyRect.bottom) return null;
  const rect = row.getBoundingClientRect();
  return {
    source: code.starts[Array.prototype.indexOf.call(code.rows, row)],
    offset: rect.top - viewportTop,
    codeOffset: rect.top - bodyRect.top,
  };
}

function restoreCodeLine(block, saved) {
  const code = codeLines(block);
  if (!code || saved.source < code.starts[0]) return null;
  let low = 0, high = code.starts.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (code.starts[middle] <= saved.source) low = middle + 1;
    else high = middle;
  }
  const row = code.rows[low - 1];
  const bodyRect = code.body.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  // Preserve the inner reading position on history return. When restoring
  // from raw source, make the corresponding code row visible in its scroller.
  const offset = saved.codeOffset ?? code.body.clientTop;
  const delta = rowRect.top - bodyRect.top - offset;
  if (Math.abs(delta) > 0.5) code.body.scrollTop += delta;
  return row.getBoundingClientRect();
}

export function captureReadingPart(part, viewportTop) {
  const plain = part.querySelector(".message-markdown-fallback");
  let source, top, codeOffset;
  if (plain) {
    const text = visibleTextPosition(plain, viewportTop);
    if (!text) return null;
    source = text.index;
    top = text.top;
  } else {
    const element = firstMappedBlock(part, viewportTop);
    if (!element) return null;
    const code = captureCodeLine(element, viewportTop);
    if (code) {
      source = code.source;
      top = viewportTop + code.offset;
      codeOffset = code.codeOffset;
    } else {
      source = Number(element.dataset.readingStart);
      top = element.getBoundingClientRect().top;
    }
    const mixed = !code && captureMixedText(element, viewportTop);
    if (mixed) {
      source = mixed.source;
      top = mixed.top;
    }
    if (!code && !mixed && element.dataset.readingTextStart !== undefined) {
      const text = visibleTextPosition(element, viewportTop);
      if (text) {
        source = Number(element.dataset.readingTextStart) + text.index;
        top = text.top;
      }
    }
  }
  return {
    partId: part.dataset.messagePart, resultId: part.dataset.renderedResult ?? null,
    version: part.dataset.readingVersion, source, offset: top - viewportTop,
    ...(plain ? { plain: true } : {}),
    ...(codeOffset !== undefined ? { codeOffset } : {}),
  };
}

export function readingPartAt(card, viewportTop) {
  for (const part of card.querySelectorAll(partSelector)) {
    const rect = part.getBoundingClientRect();
    if (rect.height > 0 && rect.top <= viewportTop && rect.bottom > viewportTop)
      return captureReadingPart(part, viewportTop);
  }
  return null;
}

export function restoredReadingRect(card, saved, { requireExact = false } = {}) {
  const part = [...card.querySelectorAll(partSelector)].find(part =>
    part.dataset.messagePart === saved.partId &&
    (part.dataset.renderedResult ?? null) === saved.resultId &&
    part.dataset.readingVersion === saved.version);
  if (!part) return null;
  const plain = part.querySelector(".message-markdown-fallback");
  if (plain) {
    const node = plain.firstChild;
    if (node?.nodeType === Node.TEXT_NODE && saved.source < node.length) return textRect(node, saved.source);
    return null;
  }
  let block, size = Infinity;
  let next;
  for (const element of part.querySelectorAll(renderBlock)) {
    const start = Number(element.dataset.readingStart);
    const end = Number(element.dataset.readingEnd);
    if (start <= saved.source && saved.source < end && end - start < size) {
      block = element;
      size = end - start;
    }
    // A blank line, list marker or stripped syntax can have no block at
    // exactly the source offset. Keep the nearest following block in the
    // same source fragment.
    if (start >= saved.source && (!next || start < Number(next.dataset.readingStart))) next = element;
  }
  if (requireExact && !block) return null;
  block ??= next;
  if (!block) return null;
  const line = restoreCodeLine(block, saved);
  if (line) return line;
  const mixed = restoreMixedText(block, saved.source);
  if (mixed) return mixed;
  const textStart = Number(block.dataset.readingTextStart);
  const node = block.firstChild;
  if (Number.isFinite(textStart) && block.childNodes.length === 1 && node?.nodeType === Node.TEXT_NODE &&
      saved.source >= textStart && saved.source - textStart < node.length)
    return textRect(node, saved.source - textStart);
  const rect = block.getBoundingClientRect();
  if (requireExact && saved.source !== Number(block.dataset.readingStart)) {
    const height = parseFloat(getComputedStyle(block).lineHeight);
    // A single displayed line is a stable block anchor even when syntax has
    // no visible characters. Multiline unresolved coordinates are unsafe.
    if (!Number.isFinite(height) || rect.height > height * 1.5 ||
        saved.source - Number(block.dataset.readingStart) > 3) return null;
  }
  return rect;
}
