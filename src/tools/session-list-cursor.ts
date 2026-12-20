export const sessionCursorLimit = 4128;
export const nativeSessionCursorLimit = 4096;

export type SessionListCursor =
  | { stage: "native"; mode: "native-cwd" | "all"; token: string }
  | { stage: "aliases"; token?: string }
  | { stage: "hermes"; offset: number };

export function encodeSessionCursor(cursor: SessionListCursor) {
  // Keep the existing envelope for v1 and for the alias first page.
  if (cursor.stage !== "hermes" && cursor.token === "") {
    return `v2:empty:${cursor.stage === "aliases" ? "aliases" : cursor.mode}`;
  }
  switch (cursor.stage) {
    case "native": return `v1:${cursor.mode}:${cursor.token}`;
    case "aliases": return `v1:aliases:${cursor.token ?? ""}`;
    case "hermes": return `v1:hermes:${cursor.offset}`;
  }
}

export function decodeSessionCursor(value: string): SessionListCursor | undefined {
  if (value === "v2:empty:aliases") return { stage: "aliases", token: "" };
  if (value === "v2:empty:all" || value === "v2:empty:native-cwd") {
    return { stage: "native", mode: value === "v2:empty:all" ? "all" : "native-cwd", token: "" };
  }
  if (value.length > sessionCursorLimit || !value.startsWith("v1:")) return;
  const separator = value.indexOf(":", 3);
  if (separator < 0) return;
  const stage = value.slice(3, separator);
  const payload = value.slice(separator + 1);
  if (stage === "hermes" && /^[1-9][0-9]{0,15}$/.test(payload)) {
    const offset = Number(payload);
    if (Number.isSafeInteger(offset)) return { stage: "hermes", offset };
  } else if (payload.length <= nativeSessionCursorLimit) {
    if (stage === "aliases") return { stage, token: payload || undefined };
    if ((stage === "native-cwd" || stage === "all") && payload) {
      return { stage: "native", mode: stage, token: payload };
    }
  }
}
