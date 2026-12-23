import { execFile } from "node:child_process";
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { delimiter, join } from "node:path";
import { accessSync, constants } from "node:fs";

// Local pages are unauthenticated, so a tool process can reach the loopback API as well as the
// browser can. Before a local page may answer tool approvals, a person carries a code from outside
// the browser into the page: shown in a system dialog where available, otherwise printed to the
// service terminal. The code is never sent to whoever started the challenge, so a tool that starts
// one itself cannot complete it.

/** shown: the code was displayed (closed or timed out); deny: the person rejected the request. */
export type LocalApprovalDialogResult = "shown" | "deny" | "unavailable";
export type LocalApprovalDialog = (prompt: {
  code: string; origin: string; timeoutMs: number; signal: AbortSignal;
}) => Promise<LocalApprovalDialogResult>;

export type LocalApprovalStart =
  | { ok: true; challengeId: string; expiresAt: string }
  | { ok: false; reason: "busy" | "limited" };

export type LocalApprovalSettle =
  | { status: "allowed"; token: string }
  | { status: "mismatch"; remainingAttempts: number }
  | { status: "denied" | "expired" };

const codeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const codePattern = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
// The dialog stays up for as long as its code can be used.
const challengeTimeoutMs = 180_000;
const dialogTimeoutMs = challengeTimeoutMs;
const startWindowMs = 60_000;
const startLimit = 5;
const codeAttempts = 5;

export const localApprovalHeader = "x-windrose-local-approval";

type Challenge = {
  id: string;
  code: string;
  expiresAt: number;
  attempts: number;
  done: boolean;
  controller: AbortController;
};

function makeCode() {
  let code = "";
  for (let index = 0; index < 8; index++) {
    if (index === 4) code += "-";
    code += codeAlphabet[randomInt(codeAlphabet.length)];
  }
  return code;
}

function digest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function sameText(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function normalizeLocalApprovalCode(value: unknown) {
  if (typeof value !== "string") return;
  const compact = value.trim().toUpperCase().replace(/[\s-]/g, "");
  const code = compact.length === 8 ? `${compact.slice(0, 4)}-${compact.slice(4)}` : compact;
  return codePattern.test(code) ? code : undefined;
}

export function createLocalApprovalGate(options: {
  dialog?: LocalApprovalDialog;
  announce: (code: string, expiresAt: Date) => void;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const tokens = new Set<string>();
  const starts: number[] = [];
  let pending: Challenge | undefined;

  function finish(challenge: Challenge) {
    challenge.done = true;
    challenge.controller.abort();
    if (pending === challenge) pending = undefined;
  }

  function current(id: string) {
    const challenge = pending;
    if (!challenge || challenge.id !== id || challenge.done) return;
    if (challenge.expiresAt <= now()) {
      finish(challenge);
      return;
    }
    return challenge;
  }

  return {
    start(origin: string): LocalApprovalStart {
      const at = now();
      if (pending && !pending.done && pending.expiresAt > at) return { ok: false, reason: "busy" };
      if (pending) finish(pending);
      while (starts.length && starts[0] <= at - startWindowMs) starts.shift();
      if (starts.length >= startLimit) return { ok: false, reason: "limited" };
      starts.push(at);
      const challenge: Challenge = {
        id: randomUUID(), code: makeCode(), expiresAt: at + challengeTimeoutMs,
        attempts: 0, done: false, controller: new AbortController(),
      };
      pending = challenge;
      const announce = () => options.announce(challenge.code, new Date(challenge.expiresAt));
      if (options.dialog) {
        void options.dialog({
          code: challenge.code, origin, timeoutMs: dialogTimeoutMs, signal: challenge.controller.signal,
        }).catch(() => "unavailable" as const).then(result => {
          if (challenge.done) return;
          if (result === "deny") finish(challenge);
          else if (result === "unavailable") announce();
        });
      } else {
        announce();
      }
      return { ok: true, challengeId: challenge.id, expiresAt: new Date(challenge.expiresAt).toISOString() };
    },

    settle(id: string, input: unknown): LocalApprovalSettle {
      const challenge = current(id);
      if (!challenge) return { status: "expired" };
      const code = normalizeLocalApprovalCode(input);
      if (code && sameText(code, challenge.code)) {
        finish(challenge);
        const token = randomBytes(32).toString("base64url");
        tokens.add(digest(token));
        return { status: "allowed", token };
      }
      challenge.attempts++;
      if (challenge.attempts >= codeAttempts) {
        finish(challenge);
        return { status: "denied" };
      }
      return { status: "mismatch", remainingAttempts: codeAttempts - challenge.attempts };
    },

    // Only the page that started the challenge knows its ID, so a tool cannot cancel the person's request.
    cancel(id: string) {
      const challenge = current(id);
      if (challenge) finish(challenge);
      return Boolean(challenge);
    },

    valid(token: unknown) {
      return typeof token === "string" && token.length > 0 && token.length <= 128 && tokens.has(digest(token));
    },

    revoke(token: unknown) {
      if (typeof token === "string" && token) tokens.delete(digest(token));
    },

    close() {
      if (pending) finish(pending);
      tokens.clear();
    },
  };
}

export type LocalApprovalGate = ReturnType<typeof createLocalApprovalGate>;

function dialogText(code: string, origin: string) {
  return `确认码：${code}\n\n` +
    `请在本机 Windrose 工作台（${origin}）中填写此确认码，允许该页面处理工具审批。\n\n` +
    "如果你没有刚刚在页面上点「允许此页面处理审批」，请点「拒绝」，也不要把确认码填到别处。";
}

const dialogTitle = "Windrose 本机审批";

function run(command: string, args: string[], signal: AbortSignal, env?: NodeJS.ProcessEnv) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; missing: boolean }>(resolve => {
    execFile(command, args, { signal, env: env ? { ...process.env, ...env } : process.env, windowsHide: false },
      (error, stdout, stderr) => {
        const failure = error as (NodeJS.ErrnoException & { code?: string | number }) | null;
        resolve({
          code: failure ? (typeof failure.code === "number" ? failure.code : null) : 0,
          stdout: String(stdout), stderr: String(stderr),
          missing: failure?.code === "ENOENT",
        });
      });
  });
}

function onPath(name: string) {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    try {
      accessSync(join(directory, name), constants.X_OK);
      return true;
    } catch {
      // Keep looking.
    }
  }
  return false;
}

function appleScriptString(value: string) {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}

// osascript prints "button returned:好, gave up:false"; the cancel button exits with error -128.
export function readMacDialogResult(exitCode: number | null, stdout: string, stderr: string): LocalApprovalDialogResult {
  if (exitCode === 0) return /button returned:拒绝/.test(stdout) ? "deny" : "shown";
  if (/\(-128\)/.test(stderr)) return "deny";
  return "unavailable";
}

const macDialog: LocalApprovalDialog = async ({ code, origin, timeoutMs, signal }) => {
  const script = [
    "activate",
    `display dialog ${appleScriptString(dialogText(code, origin))} with title ${appleScriptString(dialogTitle)} ` +
      `buttons {"拒绝", "好"} default button "好" cancel button "拒绝" with icon caution ` +
      `giving up after ${Math.ceil(timeoutMs / 1000)}`,
  ].join("\n");
  const result = await run("osascript", ["-e", script], signal);
  if (signal.aborted) return "shown";
  return readMacDialogResult(result.code, result.stdout, result.stderr);
};

const linuxDialog: LocalApprovalDialog = async ({ code, origin, timeoutMs, signal }) => {
  const text = dialogText(code, origin);
  if (onPath("zenity")) {
    const result = await run("zenity", ["--question", `--title=${dialogTitle}`, `--text=${text}`, "--no-markup",
      "--ok-label=好", "--cancel-label=拒绝", `--timeout=${Math.ceil(timeoutMs / 1000)}`], signal);
    if (signal.aborted) return "shown";
    // 0 = OK, 5 = timed out after showing, 1 = rejected.
    if (result.code === 0 || result.code === 5) return "shown";
    if (result.code === 1) return "deny";
    return "unavailable";
  }
  if (onPath("kdialog")) {
    const timer = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const result = await run("kdialog", ["--title", dialogTitle, "--yes-label", "好", "--no-label", "拒绝",
      "--warningyesno", text], timer);
    if (timer.aborted) return "shown";
    if (result.code === 0) return "shown";
    if (result.code === 1) return "deny";
    return "unavailable";
  }
  return "unavailable";
};

const windowsDialog: LocalApprovalDialog = async ({ code, origin, timeoutMs, signal }) => {
  // WScript.Shell.Popup: 1 = OK/Cancel, 48 = warning icon. Returns 1 (OK), 2 (Cancel) or -1 (timeout).
  const script = "$r = (New-Object -ComObject WScript.Shell).Popup($env:WINDROSE_DIALOG_TEXT, " +
    `${Math.ceil(timeoutMs / 1000)}, $env:WINDROSE_DIALOG_TITLE, 1 + 48); exit $r`;
  const result = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], signal, {
    WINDROSE_DIALOG_TEXT: `${dialogText(code, origin)}\n\n点「取消」拒绝。`,
    WINDROSE_DIALOG_TITLE: dialogTitle,
  });
  if (signal.aborted) return "shown";
  if (result.code === 2) return "deny";
  // Timeout returns -1, which Windows may report as an unsigned exit code.
  if (result.code === 1 || result.code === -1 || result.code === 255 || result.code === 4294967295) return "shown";
  return "unavailable";
};

// Pick the system dialog for this machine. Without a desktop session, callers fall back to the terminal code.
export function systemLocalApprovalDialog(platform = process.platform, env = process.env): LocalApprovalDialog | undefined {
  if (platform === "darwin") return macDialog;
  if (platform === "linux") return env.DISPLAY || env.WAYLAND_DISPLAY ? linuxDialog : undefined;
  if (platform === "win32") return windowsDialog;
  return undefined;
}

export function announceLocalApprovalCode(code: string, expiresAt: Date) {
  process.stderr.write(`\n[Windrose 本机审批] 系统确认框不可用。页面请求处理工具审批的权限，确认码：${code}` +
    `（${expiresAt.toLocaleTimeString()} 前在页面填写有效）。如果不是你发起的，请忽略。\n\n`);
}
