/** A turn as the user sent it, with enough of any independent review to recognize pasted review text. */
export type TasteTurn = {
  id: string; rowid: number; instruction: string; resultId?: string; resultText?: string;
  sourceResultId?: string; resumeFromId?: string;
  review?: { sourceId: string; parsedVerdict?: string };
};

const revisionHeader = "请根据以下独立审稿意见核对原交付，修订确认的问题，并说明验证结果。";
const reviewConclusion = /(?:^|\n)\s*审稿结论 (?:PASS|CONCERNS|BLOCK)\s*(?=\n|$)/gu;

function stripQuotedBlocks(text: string) {
  // Markdown fences and quoted lines are identifiable material, regardless of language.
  // Preserve boundaries rather than concatenate two formerly separated snippets.
  let fence: string | undefined;
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const delimiter = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence) {
      if (delimiter && delimiter[0] === fence[0] && delimiter.length >= fence.length) fence = undefined;
      continue;
    }
    if (delimiter) {
      fence = delimiter;
      lines.push("");
      continue;
    }
    if (/^\s*(?:>|at\s+\S+\s*\(|Traceback \(most recent call last\):|(?:Error|Exception):)/u.test(line)) {
      lines.push("");
      continue;
    }
    lines.push(line);
  }
  return lines.join("\n").trim();
}

function commonPrefix(left: string, right: string) {
  let i = 0;
  while (i < left.length && i < right.length && left[i] === right[i]) i++;
  return i;
}

// Editors normalize CRLF and may collapse blank lines in a pasted draft.
// Keep the source records intact for the final verbatim quote check.
function normalizeLines(text: string) {
  return text.replace(/[\r\n]+/gu, "\n");
}

type Range = { start: number; end: number };

function mergeRanges(ranges: Range[]) {
  const merged: Range[] = [];
  for (const range of ranges.sort((a, b) => a.start - b.start || b.end - a.end)) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

// Establish the complete template payload before matching other review quotes.
// A shorter review (e.g. PASS) may also appear in the conclusion or body of
// another review. All ranges use offsets into the unchanged original.
function templateRange(original: string, reviews: TasteTurn[], turn: TasteTurn): Range | undefined {
  const start = original.indexOf(revisionHeader);
  if (start < 0) return;
  let end = start + revisionHeader.length;
  const conclusion = /^\s*(?:审稿结论 (?:PASS|CONCERNS|BLOCK)\s*(?:\n|$))?/u.exec(original.slice(end))![0];
  end += conclusion.length;
  const payload = original.slice(end).trimEnd();
  if (!payload) return { start, end: original.length };

  // Match the longest complete body first. If another body's matching prefix
  // extends farther, the remaining suffix may be an edited review.
  let completeLength = 0;
  let longestPrefix = 0;
  for (const review of reviews) {
    const body = review.resultText?.trim();
    if (!body) continue;
    const related = review.review!.sourceId === turn.resumeFromId ||
      Boolean(review.resultId && review.resultId === turn.sourceResultId);
    if (body.length < 8 && !related) continue;
    const matched = commonPrefix(payload, body);
    if (matched === body.length) completeLength = Math.max(completeLength, matched);
    longestPrefix = Math.max(longestPrefix, matched);
  }
  if (completeLength && longestPrefix === completeLength) return { start, end: end + completeLength };
  if (longestPrefix || !reviews.some(review => review.resultId && review.resultId === turn.sourceResultId)) {
    // Truncated, edited, or unidentified inline body. Retain only independently
    // identifiable user input before the template.
    return { start, end: original.length };
  }
  // Handoff carries the review in a separate result. The remaining text
  // is user input unless the general quote matcher also identifies it.
  return { start, end };
}

function cleanUserText(reviews: TasteTurn[], turn: TasteTurn): string | undefined {
  if (turn.review || !turn.instruction) return;
  const original = normalizeLines(turn.instruction);
  const previous = reviews.filter(review => review.rowid < turn.rowid);
  const template = templateRange(original, previous, turn);
  const ranges: Range[] = template ? [template] : [];
  const linkedLines = new Set<string>();

  // Gather full matches first, including when the user removes the template.
  // A short review only establishes a match when it covers all user text
  // or a complete line in a linked turn. Ranges never split a larger quote.
  for (const review of previous) {
    const body = review.resultText?.trim();
    if (!body) continue;
    const related = review.review!.sourceId === turn.resumeFromId ||
      Boolean(review.resultId && review.resultId === turn.sourceResultId);
    // A user may keep just one short sentence from a linked review.
    if (related || template) {
      for (const line of body.split("\n")) {
        const sentence = line.trim();
        if (sentence && sentence.length < 24) linkedLines.add(sentence);
      }
    }
    for (let start = original.indexOf(body); start !== -1; start = original.indexOf(body, start + body.length)) {
      const end = start + body.length;
      if (body.length >= 8 || original.trim() === body || (related &&
        (start === 0 || original[start - 1] === "\n") &&
        (end === original.length || original[end] === "\n"))) ranges.push({ start, end });
    }
  }

  if (linkedLines.size) {
    let offset = 0;
    for (const line of original.split("\n")) {
      if (linkedLines.has(line.trim())) ranges.push({ start: offset, end: offset + line.length });
      offset += line.length + 1;
    }
  }
  const covered = mergeRanges(ranges);
  const contains = (start: number, end: number) => covered.some(range => range.start <= start && range.end >= end);
  for (const review of previous) {
    const body = review.resultText?.trim();
    if (!body || body.length < 24) continue;
    // A surviving review anchor indicates an edited quote. When the entire
    // remainder matches a truncated body, its end is identifiable.
    const anchor = body.slice(0, 24);
    for (let start = original.indexOf(anchor); start !== -1; start = original.indexOf(anchor, start + anchor.length)) {
      if (contains(start, start + anchor.length)) continue;
      const remainder = original.slice(start).trimEnd();
      if (body.startsWith(remainder)) ranges.push({ start, end: original.length });
      else return;
    }
  }
  const merged = mergeRanges(ranges);
  const isCovered = (start: number, end: number) => merged.some(range => range.start <= start && range.end >= end);
  for (const review of previous) {
    // A substantial paragraph with the beginning of its review removed is
    // ambiguous even if another full quote was already found.
    const body = review.resultText?.trim();
    if (!body) continue;
    for (const line of body.split(/\n+/u)) {
      const paragraph = line.trim();
      if (paragraph.length < 24) continue;
      const anchor = paragraph.slice(0, 120);
      for (let start = original.indexOf(anchor); start !== -1; start = original.indexOf(anchor, start + anchor.length)) {
        if (!isCovered(start, start + anchor.length)) return;
      }
    }
  }
  const parts: string[] = [];
  let offset = 0;
  for (const range of merged) {
    parts.push(original.slice(offset, range.start));
    offset = range.end;
  }
  parts.push(original.slice(offset));
  return stripQuotedBlocks(parts.join("\n").replace(reviewConclusion, "\n")) || undefined;
}

/** Maps each turn to the words the user wrote themselves, without review templates, pasted reviews or quoted blocks. */
export function userCorrections(turns: TasteTurn[]) {
  const reviews = turns.filter(turn => turn.review).map(turn =>
    turn.resultText ? { ...turn, resultText: normalizeLines(turn.resultText) } : turn);
  return new Map(turns.flatMap(turn => {
    const text = cleanUserText(reviews, turn);
    return text ? [[turn.id, text] as const] : [];
  }));
}
