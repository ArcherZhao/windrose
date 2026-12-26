import assert from "node:assert/strict";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { crc32, deflateSync } from "node:zlib";
import { createApp, loadConfig } from "../src/server/main.ts";
import { runTool, toolLaunchIdentity, UnconfirmedExitError } from "../src/tools/adapter.ts";
import { readPaPrivateEnvironment } from "./standalone-pa-environment.ts";

type Receipt = { taskId: string; assignmentId: string };
type Assignment = {
  assignmentId: string;
  sourceResultId: string | null;
  sessionId: string | null;
  resumeFromAssignmentId: string | null;
  state: string;
  error: string | null;
  result: { resultId: string; text: string } | null;
  telemetry?: { sessionSettings?: { modelId?: string } };
};
type Task = { assignments: Assignment[] };

const availableTools = ["codex", "hermes", "deepseek", "antigravity", "claude"];
const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  model: { type: "string" }, image: { type: "boolean" }, resume: { type: "boolean" }, materials: { type: "boolean" },
} });
const [singleTool] = positionals;
if (positionals.length > 1 || (singleTool && !availableTools.includes(singleTool)) ||
    ((values.model !== undefined || values.image || values.resume) && !singleTool) ||
    values.model === "" || (values.materials && singleTool)) {
  console.error("用法：pnpm run smoke:workstation [--materials | <工具> [--model <模型 ID>] [--image] [--resume]]");
  process.exit(2);
}

// Reuse local tool registration when supplied, but always isolate the workspace and database.
const configured = loadConfig(process.env.WINDROSE_CONFIG ?? "windrose.example.json");
if (process.env.WINDROSE_CONFIG === undefined) readPaPrivateEnvironment();
const toolIds = singleTool ? [singleTool] : ["codex", "hermes"];
const tools = toolIds.map(id => {
  const entry = configured.tools.find(tool => tool.id === id);
  if (!entry) throw new Error(`配置中找不到工具 ${id}`);
  const override = process.env[`WINDROSE_SMOKE_${id.toUpperCase()}`];
  return { ...entry, command: override?.includes("/") ? resolve(override) : override || entry.command };
});
const scope = {
  scope: "临时项目", workstation: hostname(),
  launchConfiguration: createHash("sha256").update(JSON.stringify(tools.map(tool => toolLaunchIdentity(tool)))).digest("hex"),
};
const directory = await mkdtemp(join(tmpdir(), "windrose-http-smoke-"));
const config = {
  port: 0,
  databasePath: join(directory, "smoke.sqlite"),
  memory: { enabled: false },
  personalAgent: { enabled: false, apiKeyEnv: configured.personalAgent?.apiKeyEnv },
  projects: [{ id: "smoke", name: "临时验收项目", cwd: directory }],
  timeoutMs: 90_000,
  tools,
};
let service: ReturnType<typeof createApp> | undefined;
let baseUrl: string;
let retainDirectory = false;

// Distinct adjacent color blocks keep the answer recoverable only from the image.
function imageChallenge() {
  const palette = { R: [240, 30, 35], G: [20, 175, 50], B: [40, 80, 242], Y: [248, 206, 20] };
  const colors = Object.keys(palette) as (keyof typeof palette)[];
  const marker: (keyof typeof palette)[] = [];
  for (let i = 0; i < 8; i++) {
    const choices = colors.filter(color => color !== marker.at(-1));
    marker.push(choices[randomInt(choices.length)]);
  }
  const width = 520;
  const height = 88;
  const stride = 1 + width * 3;
  const scanlines = Buffer.alloc(stride * height, 255);
  for (let y = 0; y < height; y++) {
    scanlines[y * stride] = 0;
    if (y < 12 || y >= 76) continue;
    for (const [i, color] of marker.entries()) {
      const start = y * stride + 1 + (4 + i * 65) * 3;
      scanlines.fill(Buffer.from(palette[color]), start, start + 57 * 3);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  function chunk(type: string, data: Buffer) {
    const encoded = Buffer.alloc(12 + data.length);
    encoded.writeUInt32BE(data.length);
    encoded.write(type, 4, "ascii");
    data.copy(encoded, 8);
    encoded.writeUInt32BE(crc32(encoded.subarray(4, -4)), encoded.length - 4);
    return encoded;
  }
  const data = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(scanlines)), chunk("IEND", Buffer.alloc(0))]);
  return { data, marker: marker.join("") };
}

async function uploadImage(data: Buffer) {
  const response = await fetch(`${baseUrl}/api/projects/smoke/input-images?name=smoke-colors.png`, {
    method: "POST", headers: { "Content-Type": "image/png" }, body: new Uint8Array(data), signal: AbortSignal.timeout(30_000),
  });
  assert.equal(response.status, 201, "测试图片上传失败");
  const { imageId } = await response.json();
  assert.equal(typeof imageId, "string", "测试图片上传缺少回执");
  return imageId as string;
}

async function start() {
  service = createApp(config, { execute: async (tool, options) => {
    try {
      return await runTool(tool, options);
    } catch (error) {
      if (error instanceof UnconfirmedExitError) retainDirectory = true;
      throw error;
    }
  } });
  baseUrl = await service.listen({ host: "127.0.0.1", port: 0 });
}

async function request<T>(path: string, body?: object, key = randomUUID()): Promise<T> {
  const response = await fetch(baseUrl + path, {
    signal: AbortSignal.timeout(30_000),
    ...(body && {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify(body),
    }),
  });
  const data = await response.json();
  assert.equal(response.status, body ? 201 : 200, data.error ?? path);
  return data;
}

async function awaitResult({ taskId, assignmentId }: Receipt) {
  const deadline = Date.now() + config.timeoutMs + 10_000;
  while (Date.now() < deadline) {
    const task = await request<Task>(`/api/tasks/${taskId}`);
    const assignment = task.assignments.find(item => item.assignmentId === assignmentId);
    assert.ok(assignment, "找不到派发记录");
    if (assignment.state === "succeeded") {
      assert.ok(assignment.result?.resultId, "已交付派发缺少结果 ID");
      return assignment.result;
    }
    if (assignment.state === "needs_check") retainDirectory = true;
    if (["failed", "interrupted", "needs_check"].includes(assignment.state)) {
      throw new Error(`${assignment.state}: ${assignment.error ?? "执行未交付"}`);
    }
    await delay(250);
  }
  retainDirectory = true;
  throw new Error(`等待派发 ${assignmentId} 超时`);
}

async function ordinarySmoke() {
  const challenge = values.image ? imageChallenge() : undefined;
  const expected = challenge?.marker ?? `WINDROSE_HTTP_${randomUUID().slice(0, 8).toUpperCase()}`;
  const hasHandoff = toolIds.length > 1;
  const resumeMarker = values.resume ? `WINDROSE_RESUME_${randomUUID().slice(0, 8).toUpperCase()}` : undefined;
  const instruction = challenge
    ? "Read the eight colored blocks left to right in the attached image. Use R for red, G for green, B for blue, and Y for yellow. Return exactly eight uppercase letters, without spaces, quotes, or markdown. No tools or file operations are needed."
    : hasHandoff
    ? "Invent your own marker beginning with WINDROSE_HTTP_ followed by exactly 12 randomly chosen uppercase hexadecimal characters. Return only that marker, without quotes or markdown. No tools or file operations are needed."
    : `Respond with exactly ${expected}. No tools or file operations are needed.`;
  const input = {
    projectId: "smoke",
    toolId: toolIds[0],
    ...(values.model && { modelId: values.model }),
    ...(challenge && { imageId: await uploadImage(challenge.data) }),
    instruction: resumeMarker
      ? `Remember the restart marker ${resumeMarker} for my next message. Do not include it in this answer. ${instruction}`
      : instruction,
  };
  const key = randomUUID();
  const first = await request<Receipt>("/api/tasks", input, key);
  assert.deepEqual(await request<Receipt>("/api/tasks", input, key), first, "重复派发未返回原回执");
  assert.deepEqual(await request<Receipt>(`/api/commands/${key}`), first);
  const source = await awaitResult(first);
  const marker = source.text.trim();
  if (hasHandoff) {
    assert.match(marker, /^WINDROSE_HTTP_[A-F0-9]{12}$/);
    assert.ok(!input.instruction.includes(marker), "交接标记不能出现在原始目标里");
  } else {
    if (challenge) assert.equal(marker, expected, "模型未正确识读测试图片");
    else assert.equal(marker, expected);
  }
  console.log(`${toolIds[0]} 已入库 ${source.resultId}`);

  if (toolIds[1]) {
    const handoff = await request<Receipt>(`/api/tasks/${first.taskId}/assignments`, {
      toolId: toolIds[1],
      sourceResultId: source.resultId,
      instruction: "Append _HANDOFF to the marker in the previous result. Return only the new marker. No tools or file operations are needed.",
    });
    const next = await awaitResult(handoff);
    assert.equal(next.text.trim(), marker + "_HANDOFF");
    console.log(`${toolIds[1]} 已完成交接 ${next.resultId}`);
  }

  await service!.close();
  service = undefined;
  await start();
  const restored = await request<Task>(`/api/tasks/${first.taskId}`);
  assert.equal(restored.assignments.length, toolIds.length);
  assert.deepEqual(restored.assignments[0].result, source);
  if (toolIds[1]) {
    assert.equal(restored.assignments[1].sourceResultId, source.resultId);
    assert.equal(restored.assignments[1].result?.text.trim(), marker + "_HANDOFF");
  }
  console.log(`重开工作机服务后可重读任务 ${first.taskId}`);
  if (resumeMarker) {
    const sessionId = restored.assignments[0].sessionId;
    assert.ok(sessionId, "首轮未保存可恢复的工具会话 ID");
    const continuation = await request<Receipt>(`/api/tasks/${first.taskId}/assignments`, {
      toolId: toolIds[0],
      resumeFromAssignmentId: first.assignmentId,
      instruction: "Return only the restart marker I asked you to remember in my previous message. No tools or file operations are needed.",
    });
    const resumed = await awaitResult(continuation);
    assert.equal(resumed.text.trim(), resumeMarker, "重启后的续聊未取回首轮上下文");
    const completed = await request<Task>(`/api/tasks/${first.taskId}`);
    const round = completed.assignments.find(item => item.assignmentId === continuation.assignmentId);
    assert.equal(round?.sessionId, sessionId, "续聊未沿用首轮工具会话");
    assert.equal(round?.resumeFromAssignmentId, first.assignmentId);
    assert.deepEqual(round?.result, resumed);
    console.log(`${toolIds[0]} 重启后已续聊同一会话并入库 ${resumed.resultId}`);
  }
  if (singleTool) {
    const sessionModel = restored.assignments[0].telemetry?.sessionSettings?.modelId;
    const modelConfirmed = values.model === undefined ? undefined : sessionModel === values.model;
    console.log(JSON.stringify({ ...scope, toolId: singleTool, modality: challenge ? "image" : "text",
      requestedModel: values.model, sessionModel, modelConfirmed, verifiedAt: new Date().toISOString(),
      modalityOutcome: "passed", outcome: modelConfirmed === false ? "unconfirmed_model" : "passed" }));
    if (modelConfirmed === false) {
      console.error("模态试跑已通过，适配器未确认指定会话模型。");
      process.exitCode = 1;
    }
  }
}

async function materialSmoke() {
  const priceFile = join(directory, "price.mjs");
  const repairFile = join(directory, "repair.mjs");
  const changeFile = join(directory, "change.txt");
  const corrected = "export function price(total, discount) {\n  return total - discount;\n}\n";
  const broken = corrected.replace("total - discount", "total + discount");
  await writeFile(priceFile, corrected);
  await writeFile(changeFile, "  return total + discount;\n");
  const created = await request<Receipt>("/api/tasks", {
    projectId: "smoke", toolId: "codex", collectDiffs: true,
    instruction: "In the synthetic fixture price.mjs, replace only the return line with the line written in change.txt. Use a structured edit so the diff is reported. Do not change any other file. Return only V1_READY after the edit.",
  });
  const source = await awaitResult(created);
  assert.match(source.text, /\bV1_READY\b/);
  assert.doesNotMatch(source.text, /total\s*\+\s*discount/);
  assert.equal(await readFile(priceFile, "utf8"), broken);
  const taskPath = `/api/tasks/${created.taskId}`;
  const { candidates } = await request<{ candidates: { id: string; path: string; text: string }[] }>(
    `${taskPath}/results/${source.resultId}/material-candidates`);
  const candidate = candidates.find(item => item.path === "price.mjs" && /total\s*\+\s*discount/.test(item.text));
  assert.ok(candidate, "Codex 未报告 V1 的固定差异候选");

  // V2 is live by the time Hermes receives V1. Its answer must reflect the picked patch.
  await writeFile(priceFile, corrected);
  await rm(changeFile);
  const total = randomInt(100, 200);
  const discount = randomInt(10, 40);
  const reviewText = `V1=${total + discount} EXPECTED=${total - discount}`;
  const reviewInput = {
    toolId: "hermes", sourceResultId: source.resultId, material: { candidateIds: [candidate.id] },
    instruction: `Review the fixed V1 diff only. The current checkout is V2, so do not read it or run tools. For total ${total} and discount ${discount}, give the price computed by the added line and the correct discounted price. Return only V1=<computed> EXPECTED=<correct>.`,
  };
  const materialPath = `${taskPath}/assignments/material`;
  const reviewKey = randomUUID();
  const review = await request<Receipt>(materialPath, reviewInput, reviewKey);
  assert.deepEqual(await request<Receipt>(materialPath, reviewInput, reviewKey), review);
  assert.deepEqual(await request<Receipt>(`/api/commands/${reviewKey}`), review);
  const feedback = await awaitResult(review);
  assert.ok(feedback.text.includes(reviewText), "复审结论未反映固定的 V1 差异");
  assert.equal(await readFile(priceFile, "utf8"), corrected);
  const materialOf = (assignmentId: string) => request<{ material: { text: string; sourceResultId: string } }>(
    `${taskPath}/assignments/${assignmentId}/material`);
  const frozen = await materialOf(review.assignmentId);
  assert.ok(frozen.material.text.includes(candidate.text), "未保存原差异候选内容");
  assert.equal(frozen.material.sourceResultId, source.resultId);

  await service!.close();
  service = undefined;
  await start();
  await writeFile(repairFile, broken);
  const repair = await request<Receipt>(materialPath, {
    toolId: "codex", sourceResultId: feedback.resultId, material: { inherit: true },
    instruction: "Use the previous review and the inherited fixed diff. Repair only repair.mjs by correcting the return line. Keep price.mjs unchanged. Return only the review's V1/EXPECTED line after the repair.",
  });
  assert.ok((await awaitResult(repair)).text.includes(reviewText), "返修答复缺少本轮复审结论");
  assert.equal(await readFile(repairFile, "utf8"), corrected);
  assert.equal(await readFile(priceFile, "utf8"), corrected);
  assert.deepEqual((await materialOf(repair.assignmentId)).material, frozen.material);
  assert.deepEqual(await materialOf(review.assignmentId), frozen);
  console.log("临时项目已核对 Codex V1 差异、Hermes 复审、重启后沿用材料和 Codex 返修");
}

try {
  await start();
  if (values.materials) await materialSmoke();
  else await ordinarySmoke();
} catch (error) {
  if (singleTool) {
    console.error(JSON.stringify({ ...scope, toolId: singleTool, modality: values.image ? "image" : "text",
      requestedModel: values.model, verifiedAt: new Date().toISOString(), outcome: "failed" }));
  }
  throw error;
} finally {
  await service?.close();
  if (retainDirectory) console.error(`请核对临时执行目录和状态：${directory}`);
  else await rm(directory, { recursive: true, force: true });
}
