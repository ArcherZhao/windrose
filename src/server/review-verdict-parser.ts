export type ReviewVerdict = "PASS" | "CONCERNS" | "BLOCK";

const heading = /^\s{0,3}#{1,6}\s+(.+)$/u;

function verdictInLine(line: string): ReviewVerdict | null {
  const normalized = line.replace(/^\s*(?:[-+>]\s+)?/u, "").replace(/[*_`]/gu, "")
    .replace(/^(?:审稿结论|结论|verdict|conclusion)\s*[:：]\s*/iu, "")
    .replace(/^[（(【\[]\s*/u, "").trim();
  const match = /^(PASS|CONCERNS|BLOCK)(?=$|[\s:：。！!()（）【】\[\]，,——-])/iu.exec(normalized);
  if (!match || /[|｜/]\s*(?:PASS|CONCERNS|BLOCK)\b/iu.test(normalized)) return null;
  return match[1].toUpperCase() as ReviewVerdict;
}

export function parseReviewVerdict(text: string): ReviewVerdict | null {
  const lines = text.split(/\r?\n/u);
  for (const [index, line] of lines.entries()) {
    const title = heading.exec(line)?.[1].replace(/[*_`]/gu, "");
    if (!title || !/^(?:审稿结论|结论|verdict|conclusion)(?=$|\s|[:：()（）])/iu.test(title)) continue;
    const inline = verdictInLine(title);
    if (inline) return inline;
    for (const candidate of lines.slice(index + 1, index + 9)) {
      if (heading.test(candidate)) break;
      const verdict = verdictInLine(candidate);
      if (verdict) return verdict;
    }
  }
  for (const line of lines.slice(0, 12)) {
    const title = heading.exec(line)?.[1];
    const verdict = verdictInLine(title ?? line);
    if (verdict) return verdict;
    if (title) return null;
  }
  return null;
}
