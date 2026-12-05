const segmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const code = /[\p{L}\p{N}_][\p{L}\p{N}_./-]*/gu;

export function codeTokens(text: string) {
  return (text.normalize("NFKC").toLowerCase().match(code) ?? []).map(term => term.replace(/[./-]+$/u, ""));
}

export function codeTerms(text: string) {
  return [...new Set(codeTokens(text).filter(term => term.length > 1))];
}

export function cjkTerms(text: string) {
  const normalized = text.normalize("NFKC").toLowerCase();
  const words: string[] = [];
  for (const { segment, isWordLike } of segmenter.segment(normalized)) if (isWordLike) words.push(segment);
  for (const run of normalized.matchAll(cjk)) {
    const chars = [...run[0]];
    for (let i = 1; i < chars.length; i++) words.push(chars[i - 1] + chars[i]);
  }
  return words;
}

export function ftsQuery(terms: string[]) {
  return [...new Set(terms)].slice(0, 192).map(term => `"${term.replaceAll('"', '""')}"`).join(" OR ");
}

export function estimateTokens(text: string) {
  let nonAscii = 0;
  let ascii = 0;
  for (const char of text) {
    if (char.charCodeAt(0) < 128) ascii++;
    else nonAscii++;
  }
  return Math.ceil(ascii / 3 + nonAscii);
}
