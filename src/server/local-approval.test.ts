import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  createLocalApprovalGate, normalizeLocalApprovalCode, readMacDialogResult, readZenityResult, systemLocalApprovalDialog,
  type LocalApprovalDialogResult,
} from "./local-approval.ts";

function fakeDialog() {
  const calls: { code: string; origin: string; signal: AbortSignal; answer: (value: LocalApprovalDialogResult) => void }[] = [];
  return {
    calls,
    dialog: (prompt: { code: string; origin: string; signal: AbortSignal }) =>
      new Promise<LocalApprovalDialogResult>(resolve => calls.push({ ...prompt, answer: resolve })),
  };
}

const settleTicks = () => new Promise(resolve => setImmediate(resolve));

test("发起方拿不到确认码，只有填写确认框里的确认码才签发令牌", async () => {
  const fake = fakeDialog();
  const gate = createLocalApprovalGate({ dialog: fake.dialog, announce: () => assert.fail("不应打印终端确认码") });
  const started = gate.start("http://127.0.0.1:4317");
  assert.ok(started.ok);
  assert.deepEqual(Object.keys(started).sort(), ["challengeId", "expiresAt", "ok"], "响应中没有确认码");
  assert.equal(fake.calls[0].origin, "http://127.0.0.1:4317");
  assert.deepEqual(gate.start("http://127.0.0.1:4317"), { ok: false, reason: "busy" });

  fake.calls[0].answer("shown");
  await settleTicks();
  assert.deepEqual(gate.settle(started.challengeId, "AAAA-AAAA"), { status: "mismatch", remainingAttempts: 4 });
  const result = gate.settle(started.challengeId, fake.calls[0].code.toLowerCase().replace("-", " "));
  assert.equal(result.status, "allowed");
  const token = result.status === "allowed" ? result.token : "";
  assert.equal(gate.valid(token), true);
  assert.equal(gate.valid(token + "x"), false);
  assert.equal(gate.valid(undefined), false);
  assert.equal(gate.valid(["x"]), false);
  assert.deepEqual(gate.settle(started.challengeId, fake.calls[0].code), { status: "expired" }, "同一挑战不能签发第二个令牌");
  gate.revoke(token);
  assert.equal(gate.valid(token), false);

  const next = gate.start("http://127.0.0.1:4317");
  assert.ok(next.ok);
  const again = gate.settle(next.challengeId, fake.calls[1].code);
  gate.close();
  assert.equal(gate.valid(again.status === "allowed" ? again.token : ""), false, "服务关闭后令牌失效");
});

test("确认框里点拒绝后结束挑战", async () => {
  const fake = fakeDialog();
  const gate = createLocalApprovalGate({ dialog: fake.dialog, announce: () => {} });
  const started = gate.start("http://localhost:4317");
  assert.ok(started.ok);
  fake.calls[0].answer("deny");
  await settleTicks();
  assert.deepEqual(gate.settle(started.challengeId, fake.calls[0].code), { status: "expired" });
  assert.equal(gate.start("http://localhost:4317").ok, true);
});

test("确认框不可用时把同一确认码打印到终端", async () => {
  const fake = fakeDialog();
  const announced: string[] = [];
  const gate = createLocalApprovalGate({ dialog: fake.dialog, announce: code => announced.push(code) });
  const started = gate.start("http://127.0.0.1:4317");
  assert.ok(started.ok);
  fake.calls[0].answer("unavailable");
  await settleTicks();
  assert.deepEqual(announced, [fake.calls[0].code]);
  assert.equal(gate.settle(started.challengeId, announced[0]).status, "allowed");
});

test("没有系统确认框时直接打印终端确认码，多次输错后结束", () => {
  const announced: string[] = [];
  const gate = createLocalApprovalGate({ announce: code => announced.push(code) });
  const started = gate.start("http://127.0.0.1:4317");
  assert.ok(started.ok);
  assert.equal(announced.length, 1);
  for (let attempt = 4; attempt >= 1; attempt--) {
    assert.deepEqual(gate.settle(started.challengeId, "AAAA-AAAA"), { status: "mismatch", remainingAttempts: attempt });
  }
  assert.deepEqual(gate.settle(started.challengeId, "AAAA-AAAA"), { status: "denied" });
  assert.deepEqual(gate.settle(started.challengeId, announced[0]), { status: "expired" });
});

test("发起方可取消自己的挑战后立即重新发起", () => {
  const gate = createLocalApprovalGate({ announce: () => {} });
  const started = gate.start("http://127.0.0.1:4317");
  assert.ok(started.ok);
  assert.equal(gate.cancel("00000000-0000-4000-8000-000000000000"), false, "其他 ID 不能取消");
  assert.deepEqual(gate.start("http://127.0.0.1:4317"), { ok: false, reason: "busy" });
  assert.equal(gate.cancel(started.challengeId), true);
  assert.equal(gate.start("http://127.0.0.1:4317").ok, true);
  assert.deepEqual(gate.settle(started.challengeId, "AAAA-AAAA"), { status: "expired" });
});

test("挑战超时后结束，并限制发起频率", () => {
  let now = 1_000_000;
  const gate = createLocalApprovalGate({ announce: () => {}, now: () => now });
  const first = gate.start("http://127.0.0.1:4317");
  assert.ok(first.ok);
  now += 181_000;
  assert.deepEqual(gate.settle(first.challengeId, "AAAA-AAAA"), { status: "expired" });
  for (let index = 0; index < 5; index++) {
    const started = gate.start("http://127.0.0.1:4317");
    assert.ok(started.ok);
    for (let attempt = 0; attempt < 5; attempt++) gate.settle(started.challengeId, "AAAA-AAAA");
    now += 1_000;
  }
  assert.deepEqual(gate.start("http://127.0.0.1:4317"), { ok: false, reason: "limited" });
  now += 60_000;
  assert.equal(gate.start("http://127.0.0.1:4317").ok, true);
});

test("解析 macOS 确认框结果", () => {
  assert.equal(readMacDialogResult(0, "button returned:好, gave up:false\n", ""), "shown");
  assert.equal(readMacDialogResult(0, "button returned:, gave up:true\n", ""), "shown");
  assert.equal(readMacDialogResult(1, "", "execution error: User canceled. (-128)\n"), "deny");
  assert.equal(readMacDialogResult(1, "", "execution error: No user interaction allowed. (-1713)\n"), "unavailable");
  assert.equal(readMacDialogResult(null, "", ""), "unavailable");
});

test("解析 zenity 结果，无法打开显示器时不当作拒绝", () => {
  assert.equal(readZenityResult(0, ""), "shown");
  assert.equal(readZenityResult(5, ""), "shown");
  assert.equal(readZenityResult(1, ""), "deny");
  assert.equal(readZenityResult(1, "Gtk-WARNING **: GtkDialog mapped without a transient parent\n"), "deny");
  assert.equal(readZenityResult(1, "(zenity:42): Gtk-WARNING **: cannot open display: :0\n"), "unavailable");
  assert.equal(readZenityResult(null, ""), "unavailable");
  assert.equal(readZenityResult(255, ""), "unavailable");
});

// Same-user processes can read any process's argv and environment, so the code may only travel on stdin.
test("确认码只经 stdin 交给确认框进程，不出现在参数和环境变量中", { skip: process.platform === "win32" }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-dialog-"));
  const record = join(directory, "record.json");
  const stub = `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(record)}, JSON.stringify({
  argv: process.argv.slice(2), env: Object.values(process.env).join("\\n"), stdin: readFileSync(0, "utf8"),
}));
process.exit(5);
`;
  for (const name of ["osascript", "zenity", "powershell.exe"]) {
    writeFileSync(join(directory, name), stub);
    chmodSync(join(directory, name), 0o755);
  }
  const previousPath = process.env.PATH;
  process.env.PATH = directory + delimiter + previousPath;
  try {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      const dialog = systemLocalApprovalDialog(platform, { DISPLAY: ":0" });
      assert.ok(dialog);
      const code = "K7QH-M2XD";
      await dialog({ code, origin: "http://127.0.0.1:4317", timeoutMs: 3000, signal: AbortSignal.timeout(5000) });
      const seen = JSON.parse(readFileSync(record, "utf8")) as { argv: string[]; env: string; stdin: string };
      rmSync(record);
      assert.ok(!seen.argv.join("\n").includes(code), `${platform} 参数中不含确认码`);
      assert.ok(!seen.env.includes(code), `${platform} 环境变量中不含确认码`);
      const stdin = platform === "win32" ? Buffer.from(seen.stdin.trim(), "base64").toString("utf8") : seen.stdin;
      assert.ok(stdin.includes(code), `${platform} 确认码经 stdin 传入`);
    }
  } finally {
    process.env.PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("确认码解析与平台选择", () => {
  assert.equal(normalizeLocalApprovalCode(" k7qh m2xd "), "K7QH-M2XD");
  assert.equal(normalizeLocalApprovalCode("K7QH-M2X0"), undefined, "不含易混淆字符");
  assert.equal(normalizeLocalApprovalCode(42), undefined);
  assert.ok(systemLocalApprovalDialog("darwin", {}));
  assert.ok(systemLocalApprovalDialog("win32", {}));
  assert.ok(systemLocalApprovalDialog("linux", { DISPLAY: ":0" }));
  assert.ok(systemLocalApprovalDialog("linux", { WAYLAND_DISPLAY: "wayland-0" }));
  assert.equal(systemLocalApprovalDialog("linux", {}), undefined, "无桌面会话时改用终端确认码");
  assert.equal(systemLocalApprovalDialog("freebsd", {}), undefined);
});
