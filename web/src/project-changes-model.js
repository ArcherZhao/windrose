import { parsePatch } from "diff";

export function textLines(text) {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

// Rows are { type: "hunk" | "same" | "add" | "remove" | "note", text, before?, after? }.
export function changeRows({ kind, text }) {
  if (kind === "added") return textLines(text).map((line, index) => ({ type: "add", text: line, after: index + 1 }));
  return parsePatch(text).flatMap(file => file.hunks).flatMap(hunk => {
    let before = hunk.oldStart;
    let after = hunk.newStart;
    return [{ type: "hunk", text: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@` },
      ...hunk.lines.map(line => {
        const content = line.slice(1);
        if (line[0] === "+") return { type: "add", text: content, after: after++ };
        if (line[0] === "-") return { type: "remove", text: content, before: before++ };
        if (line[0] === "\\") return { type: "note", text: "文件末尾没有换行" };
        return { type: "same", text: content, before: before++, after: after++ };
      })];
  });
}

export function changeTotals(files) {
  let added = 0;
  let removed = 0;
  for (const file of files) {
    added += file.added ?? 0;
    removed += file.removed ?? 0;
  }
  return { added, removed, untracked: files.some(file => file.untracked) };
}

export function rootLabel({ path, kind, branch, head, available }) {
  const name = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
  const revision = branch ?? (head ? head.slice(0, 7) : null);
  return [name, revision, kind === "additional" && "额外目录", !available && "已不存在"].filter(Boolean).join(" · ");
}
