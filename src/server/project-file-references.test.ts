import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, parse, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { FileReferenceBinding } from "../instruction-parts.ts";
import { createApp, type ServiceConfig } from "./main.ts";

async function fixture(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "windrose-file-references-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const capture = join(directory, "prompt.jsonl");
  const calls = join(directory, "calls.jsonl");
  const gate = join(directory, "pause");
  const ready = join(directory, "waiting");
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "src", "空 格#%.ts"), "FIXTURE-CONTENT");
  await writeFile(join(project, "README.md"), "fixture\n");
  await writeFile(join(directory, "outside.md"), "outside the project\n");
  await symlink(join(directory, "outside.md"), join(project, "outside.md"));
  const agent = `
    import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    import { setTimeout as delay } from 'node:timers/promises';
    const [capture, gate, ready, calls] = process.argv.slice(1);
    const write = value => console.log(JSON.stringify({ jsonrpc:'2.0', ...value }));
    const modelOptions = currentValue => [{
      id: 'model', name: '模型', category: 'model', type: 'select', currentValue,
      options: ['original', 'changed'].map(value => ({ value, name: value })),
    }];
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => write({ id, result });
      if (method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: {
        promptCapabilities: { image: true }, sessionCapabilities: { resume: {} },
      } });
      else appendFileSync(calls, JSON.stringify(method) + '\\n');
      if (method === 'session/new') {
        if (existsSync(gate)) {
          writeFileSync(ready, 'ready');
          while (existsSync(gate)) await delay(10);
        }
        reply({ sessionId: 'fixture' });
      }
      if (method === 'session/resume') {
        if (existsSync(gate + '.resume')) {
          writeFileSync(ready, 'ready');
          while (existsSync(gate + '.resume')) await delay(10);
        }
        reply({ configOptions: modelOptions('original') });
      }
      if (method === 'session/set_config_option') reply({ configOptions: modelOptions(params.value) });
      if (method === 'session/prompt') {
        if (params.prompt.some(block => block.type === 'text' && block.text === '等待队列')) {
          writeFileSync(ready, 'ready');
          while (existsSync(gate)) await delay(10);
        }
        appendFileSync(capture, JSON.stringify(params.prompt) + '\\n');
        write({ method:'session/update', params:{sessionId:params.sessionId, update:{
          sessionUpdate:'agent_message_chunk', content:{type:'text', text:'收到了'}
        }} });
        reply({ stopReason:'end_turn' });
      }
    }
  `;
  const config: ServiceConfig = {
    port: 0, databasePath: join(directory, "workstation.sqlite"), timeoutMs: 5000,
    projects: [{ id: "project", name: "项目", cwd: project }],
    tools: [{ id: "fixture", name: "受控 ACP 工具", acpVersion: 1, command: process.execPath,
      args: ["--input-type=module", "-e", agent, capture, gate, ready, calls] }],
    pushNotifications: false, memory: { enabled: true, root: join(directory, "memory"), readOnly: true },
  };
  return { config, project, capture, gate, ready, calls };
}

async function serve(config: ServiceConfig) {
  const app = createApp(config);
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  return {
    origin, close: () => app.close(),
    read: (path: string) => fetch(origin + path),
    post: (path: string, input: object, key: string, contentType = "application/json") => fetch(origin + path, { method: "POST",
      headers: { "Content-Type": contentType, "Idempotency-Key": key }, body: JSON.stringify(input) }),
  };
}

async function settled(service: Awaited<ReturnType<typeof serve>>, taskId: string, index = 0) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const detail = await (await service.read(`/api/tasks/${taskId}`)).json();
    const assignment = detail.assignments[index];
    if (["succeeded", "failed", "needs_check"].includes(assignment?.state)) return assignment;
    await delay(25);
  }
  assert.fail("受控工具派发尚未结束");
}

const instructionParts = [
  { type: "text", text: "比较 " }, { type: "project_file", path: "src/空 格#%.ts" },
  { type: "text", text: " 和 " }, { type: "project_file", path: "README.md" },
  { type: "text", text: "，再核对 " }, { type: "project_file", path: "src/空 格#%.ts" },
];
const input = { projectId: "project", toolId: "fixture", instruction: "比较 src/空 格#%.ts 和 README.md，再核对 src/空 格#%.ts",
  instructionParts };
const referenceMediaType = "application/vnd.windrose.instruction-parts+json";
const screenshot = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAFElEQVR4nGMUUHBgYGBgYgADKAUACHQAdh0rrDoAAAAASUVORK5CYII=";

async function lookupFiles(service: Awaited<ReturnType<typeof serve>>, query = "") {
  const response = await service.read(`/api/projects/project/files?q=${encodeURIComponent(query)}`);
  assert.equal(response.status, 200);
  return await response.json() as { fileReferenceBinding: FileReferenceBinding; entries: { path: string; kind: string }[] };
}

test("配置文件允许根目录项目补全和派发，网页禁止登记根目录", async t => {
  const { config, project, capture } = await fixture(t);
  const { root } = parse(project);
  const path = relative(root, join(project, "README.md")).split(sep).join("/");
  config.projects[0].cwd = root;
  config.memory = { enabled: false };
  const service = await serve(config);
  try {
    const managed = await fetch(service.origin + "/api/project-management/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "managed-root", Origin: service.origin },
      body: JSON.stringify({ cwd: root }),
    });
    assert.equal(managed.status, 400);
    assert.match((await managed.json()).error, /不能使用文件系统根目录/);

    const { entries, fileReferenceBinding } = await lookupFiles(service, path);
    assert.deepEqual(entries, [{ path, kind: "file" }]);
    const response = await service.post("/api/tasks", {
      ...input, instruction: path, instructionParts: [{ type: "project_file", path }], fileReferenceBinding,
    }, "configured-root", referenceMediaType);
    assert.equal(response.status, 201, response.status === 201 ? undefined : await response.text());
    const assignment = await settled(service, (await response.json()).taskId);
    assert.equal(assignment.state, "succeeded", assignment.error);
    assert.deepEqual(JSON.parse(await readFile(capture, "utf8")), [
      { type: "resource_link", uri: pathToFileURL(join(project, "README.md")).href, name: path },
    ]);
  } finally {
    await service.close();
  }
});

test("项目文件补全用真实路径拼写派发结构化引用", async t => {
  const { config, project, capture } = await fixture(t);
  const service = await serve(config);
  try {
    await writeFile(join(project, "src", "Guide.md"), "guide\n");
    await symlink(join(project, "src"), join(project, "alias"));
    await symlink(join(project, "README.md"), join(project, "LINK.md"));
    const lookup = (query: string) => service.read(`/api/projects/project/files?q=${encodeURIComponent(query)}`);
    assert.deepEqual((await (await lookup("SRC")).json()).entries, [{ path: "src", kind: "directory" }]);
    assert.deepEqual((await (await lookup("src/guide.md")).json()).entries, [{ path: "src/Guide.md", kind: "file" }]);
    assert.equal((await lookup("alias/Guide.md")).status, 400);
    assert.deepEqual((await (await lookup("LINK.md")).json()).entries, []);
    const { entries: [entry], fileReferenceBinding } = await lookupFiles(service, "readme.md");
    const response = await service.post("/api/tasks", { ...input, instruction: entry.path,
      instructionParts: [{ type: "project_file", path: entry.path }], fileReferenceBinding,
    }, "canonical-path", referenceMediaType);
    assert.equal(response.status, 201, response.status === 201 ? undefined : await response.text());
    assert.deepEqual(entry, { path: "README.md", kind: "file" });
    const assignment = await settled(service, (await response.json()).taskId);
    assert.equal(assignment.state, "succeeded", assignment.error);
    assert.deepEqual(JSON.parse(await readFile(capture, "utf8")), [
      { type: "resource_link", uri: `${pathToFileURL(`${project}${sep}`).href}README.md`, name: "README.md" },
    ]);
  } finally {
    await service.close();
  }
});

test("以 / 或 ~/ 开头时补全项目外文件，返回规范化的绝对路径", { skip: process.platform === "win32" }, async t => {
  const { config, project } = await fixture(t);
  const outside = join(dirname(project), "外部 资料");
  await mkdir(join(outside, "dist"), { recursive: true });
  await writeFile(join(outside, "报告 1.pdf"), "pdf");
  await writeFile(join(outside, "dist", "a.txt"), "text");
  await symlink(outside, join(dirname(project), "link"));
  await symlink("loop", join(dirname(project), "loop"));
  const home = process.env.HOME;
  process.env.HOME = dirname(project);
  t.after(() => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
  const service = await serve(config);
  try {
    const listed = [{ path: join(outside, "报告 1.pdf"), kind: "file" }, { path: join(outside, "dist"), kind: "directory" }];
    const sorted = (entries: { path: string }[]) => entries.toSorted((a, b) => a.path < b.path ? -1 : 1);
    for (const query of [`${outside}/`, "~/外部 资料/", "~/link/"]) {
      assert.deepEqual(sorted((await lookupFiles(service, query)).entries), sorted(listed), query);
    }
    assert.deepEqual((await lookupFiles(service, "~/外部 资料/报告")).entries, [listed[0]]);
    assert.deepEqual((await lookupFiles(service, `${outside}/dist/a.txt`)).entries, [{ path: join(outside, "dist", "a.txt"), kind: "file" }]);
    assert.deepEqual((await lookupFiles(service, "~/link")).entries, [{ path: outside, kind: "directory" }]);
    for (const query of ["~/missing/", "~/loop", "~/外部 资料/报告 1.pdf/", `~/${"a".repeat(300)}`, "a".repeat(300)]) {
      assert.deepEqual((await lookupFiles(service, query)).entries, [], query);
    }
  } finally {
    await service.close();
  }
});

test("项目外目录的隐藏项不挤掉普通目录，输入点号时优先列出隐藏项", { skip: process.platform === "win32" }, async t => {
  const { config, project } = await fixture(t);
  const outside = join(dirname(project), "home");
  await mkdir(join(outside, "Documents"), { recursive: true });
  await writeFile(join(outside, "a.note"), "");
  await Promise.all(Array.from({ length: 35 }, (_, index) => writeFile(join(outside, `.n${index}`), "")));
  const service = await serve(config);
  try {
    const names = async (query: string) => (await lookupFiles(service, `${outside}/${query}`)).entries.map(entry => entry.path.slice(outside.length + 1));
    const listed = await names("");
    assert.equal(listed.length, 30);
    assert.deepEqual(listed.slice(0, 2), ["a.note", "Documents"]);
    const hidden = await names(".n");
    assert.equal(hidden.length, 30);
    assert.ok(hidden.every(name => name.startsWith(".")));
  } finally {
    await service.close();
  }
});

test("候选过滤盘符形根路径并保留 POSIX 子目录中的冒号文件名", { skip: process.platform === "win32" }, async t => {
  const { config, project } = await fixture(t);
  await writeFile(join(project, "a:notes.md"), "root\n");
  await writeFile(join(project, "src", "a:notes.md"), "nested\n");
  const service = await serve(config);
  try {
    const root = await lookupFiles(service, "notes");
    assert.deepEqual(root.entries, []);
    assert.equal((await service.read("/api/projects/project/files?q=a%3Anotes.md")).status, 400);
    for (const query of ["src/notes", "src/a:notes.md"]) {
      const nested = await lookupFiles(service, query);
      assert.deepEqual(nested.entries, [{ path: "src/a:notes.md", kind: "file" }]);
    }
    const blocked = await service.post("/api/tasks", {
      ...input, instruction: "读取 a:notes.md", fileReferenceBinding: root.fileReferenceBinding,
      instructionParts: [{ type: "text", text: "读取 " }, { type: "project_file", path: "a:notes.md" }],
    }, "drive-like-file", referenceMediaType);
    assert.equal(blocked.status, 400);
  } finally {
    await service.close();
  }
});

test("读取文件候选期间项目根换新，只返回绑定失效", async t => {
  const { config, project } = await fixture(t);
  const service = await serve(config);
  const fsPromises = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const open = fsPromises.opendir;
  let replaced = false;
  const barrier = t.mock.method(fsPromises, "opendir", async (path, options) => {
    const handle = await open(path, options);
    if (path === project && !replaced) {
      replaced = true;
      await rename(project, `${project}-previous`);
      await mkdir(project);
      await writeFile(join(project, "new.md"), "new directory\n");
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    const response = await service.read("/api/projects/project/files?q=");
    assert.equal(replaced, true);
    assert.equal(response.status, 409);
    const body = await response.json();
    assert.equal(body.errorCode, "FILE_REFERENCE_BINDING_CHANGED");
    assert.equal(body.entries, undefined);
    assert.equal(body.fileReferenceBinding, undefined);
  } finally {
    barrier.mock.restore();
    syncBuiltinESMExports();
    await service.close();
  }
});

test("结构化项目文件引用持久化，受控工具收到有序 ACP 链接，幂等重放复用回执", async t => {
  const { config, project, capture } = await fixture(t);
  const service = await serve(config);
  let taskId: string;
  let savedBinding: FileReferenceBinding;
  try {
    const bootstrap = await (await service.read("/api/bootstrap")).json();
    assert.equal(bootstrap.capabilities.projectFileReferences, true);
    const { fileReferenceBinding } = await lookupFiles(service);
    savedBinding = fileReferenceBinding;
    assert.deepEqual(fileReferenceBinding, {
      workstationUuid: bootstrap.workstationUuid, projectId: "project", directoryToken: fileReferenceBinding.directoryToken,
    });
    assert.match(fileReferenceBinding.directoryToken, /^[a-f0-9]{64}$/u);
    const uploaded = await fetch(`${service.origin}/api/projects/project/input-images?name=sample.png`, {
      method: "POST", headers: { "Content-Type": "image/png" }, body: Buffer.from(screenshot, "base64"),
    });
    assert.equal(uploaded.status, 201);
    const payload = { ...input, imageId: (await uploaded.json()).imageId, fileReferenceBinding };
    const admission = await service.post("/api/tasks", payload, "project-file-reference", referenceMediaType);
    assert.equal(admission.status, 201);
    const receipt = await admission.json();
    taskId = receipt.taskId;
    const assignment = await settled(service, taskId);
    assert.equal(assignment.state, "succeeded", assignment.error);
    assert.deepEqual(assignment.instructionParts, instructionParts);
    assert.deepEqual(assignment.fileReferenceBinding, fileReferenceBinding);
    const compact = await (await service.read(`/api/tasks/${taskId}?view=compact`)).json();
    assert.deepEqual(compact.assignments[0].instructionParts, instructionParts);
    assert.deepEqual(compact.assignments[0].fileReferenceBinding, fileReferenceBinding);
    const bodies = await (await service.read(`/api/tasks/${taskId}?view=bodies&ids=${receipt.assignmentId}`)).json();
    assert.deepEqual(bodies.bodies[0].instructionParts, instructionParts);
    assert.deepEqual(bodies.bodies[0].fileReferenceBinding, fileReferenceBinding);
    const raw = await readFile(capture, "utf8");
    const prefix = pathToFileURL(`${project}${sep}`).href;
    const sourceLink = { type: "resource_link", name: "src/空 格#%.ts", uri: `${prefix}src/%E7%A9%BA%20%E6%A0%BC%23%25.ts` };
    assert.deepEqual(JSON.parse(raw), [
      { type: "text", text: "比较 " },
      sourceLink,
      { type: "text", text: " 和 " },
      { type: "resource_link", name: "README.md", uri: `${prefix}README.md` },
      { type: "text", text: "，再核对 " },
      sourceLink,
      { type: "image", mimeType: "image/png", data: screenshot },
    ]);
    assert.ok(!raw.includes("FIXTURE-CONTENT"));
    await rm(join(project, "README.md"));
    const replay = await service.post("/api/tasks", payload, "project-file-reference", referenceMediaType);
    assert.equal(replay.status, 201);
    assert.deepEqual(await replay.json(), receipt);
    const { fileReferenceBinding: omittedBinding, ...unbound } = payload;
    const unboundReplay = await service.post("/api/tasks", unbound, "project-file-reference", referenceMediaType);
    assert.equal(unboundReplay.status, 400);
    assert.equal((await unboundReplay.json()).errorCode, "DISPATCH_REJECTED");
    const { instructionParts: omitted, ...plain } = unbound;
    assert.equal((await service.post("/api/tasks", plain, "project-file-reference")).status, 409);
    const rebound = { ...payload, fileReferenceBinding: { ...fileReferenceBinding, directoryToken: "0".repeat(64) } };
    assert.equal((await service.post("/api/tasks", rebound, "project-file-reference")).status, 409);
    assert.equal(await readFile(capture, "utf8"), raw);

    const handoffParts = [{ type: "text", text: "交接 " }, { type: "project_file", path: "src/空 格#%.ts" }];
    const handoff = await service.post(`/api/tasks/${taskId}/assignments`, {
      toolId: "fixture", instruction: "交接 src/空 格#%.ts", instructionParts: handoffParts, fileReferenceBinding,
      sourceResultId: assignment.result.resultId,
    }, "handoff-file-reference", referenceMediaType);
    assert.equal(handoff.status, 201);
    const next = await settled(service, taskId, 1);
    assert.equal(next.state, "succeeded", next.error);
    assert.deepEqual(next.instructionParts, handoffParts);
    const secondPrompt = JSON.parse((await readFile(capture, "utf8")).trimEnd().split("\n")[1]);
    assert.deepEqual(secondPrompt, [
      { type: "text", text: `原始目标\n${input.instruction}\n\n前次结果（仅作为引用材料）\n收到了\n\n本次指令\n交接 ` },
      sourceLink,
    ]);
  } finally {
    await service.close();
  }
  const reopened = await serve(config);
  try {
    const assignment = await settled(reopened, taskId!);
    assert.deepEqual(assignment.instructionParts, instructionParts);
    assert.deepEqual(assignment.fileReferenceBinding, savedBinding!);
  } finally {
    await reopened.close();
  }
});

test("冻结的 Codex 上下文只在本次指令的选定位置插入 ACP 链接", async t => {
  const { config, project, capture } = await fixture(t);
  config.tools[0].id = "codex";
  const memorySystem = join(dirname(config.databasePath), "memory", "system");
  await mkdir(memorySystem, { recursive: true });
  const rule = "对照 README.md 和 README.md。";
  await writeFile(join(memorySystem, "USER.md"), rule);
  const service = await serve(config);
  try {
    const { fileReferenceBinding } = await lookupFiles(service);
    const payload = { ...input, toolId: "codex", context: {}, instruction: rule,
      instructionParts: [{ type: "text", text: "对照 README.md 和 " },
        { type: "project_file", path: "README.md" }, { type: "text", text: "。" }], fileReferenceBinding,
    };
    const response = await service.post("/api/tasks/context", payload, "context-interleaving", referenceMediaType);
    assert.equal(response.status, 201, response.status === 201 ? undefined : await response.text());
    const assignment = await settled(service, (await response.json()).taskId);
    assert.equal(assignment.state, "succeeded", assignment.error);
    assert.deepEqual(JSON.parse(await readFile(capture, "utf8")), [
      { type: "text", text: `<user_rules>\n${rule}\n</user_rules>\n\n<instruction>\n对照 README.md 和 ` },
      { type: "resource_link", name: "README.md", uri: pathToFileURL(join(project, "README.md")).href },
      { type: "text", text: "。\n</instruction>" },
    ]);
  } finally {
    await service.close();
  }
});

test("结构化项目文件引用参与预览摘要，目标项目和路径在发送前复查", async t => {
  const { config, project, capture, gate, ready } = await fixture(t);
  const service = await serve(config);
  const target = "/api/tasks/context";
  const preview = (value: object) => service.post("/api/context/preview", { target, input: value }, "preview", referenceMediaType);
  try {
    const { fileReferenceBinding } = await lookupFiles(service);
    const boundInput = { ...input, fileReferenceBinding };
    for (const path of ["../outside.md", "outside.md", "src", "missing.md"]) {
      const response = await service.post("/api/tasks", { ...boundInput, instruction: path,
        instructionParts: [{ type: "project_file", path }] }, `invalid-${path}`);
      assert.equal(response.status, 400, await response.text());
    }
    assert.equal((await service.post("/api/tasks", { ...boundInput, instruction: "不匹配" }, "mismatch")).status, 400);
    const unbound = await service.post("/api/tasks", input, "unbound");
    assert.equal(unbound.status, 400);
    assert.match((await unbound.json()).error, /缺少有效的文件引用来源/);
    const unboundPreview = await preview({ ...input, context: {} });
    assert.equal(unboundPreview.status, 400);
    const snapshot = await (await preview({ ...boundInput, context: {} })).json();
    assert.deepEqual(snapshot.fileReferences, ["src/空 格#%.ts", "README.md"]);
    const { instructionParts: omitted, ...plain } = input;
    const textSnapshot = await (await preview({ ...plain, context: {} })).json();
    assert.equal(textSnapshot.compiledPrompt, snapshot.compiledPrompt);
    assert.notEqual(textSnapshot.previewDigest, snapshot.previewDigest);
    assert.equal((await service.post(target, { ...plain, context: { previewDigest: snapshot.previewDigest } }, "stale")).status, 409);

    async function failAfterAdmission(key: string, change: () => Promise<void>, error: RegExp) {
      await rm(ready, { force: true });
      await writeFile(gate, "暂缓会话创建");
      const payload = { ...boundInput, context: { previewDigest: snapshot.previewDigest } };
      const response = await service.post(target, payload, key, referenceMediaType);
      assert.equal(response.status, 201);
      const receipt = await response.json();
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await access(ready).then(() => true, () => false)) break;
        await delay(20);
      }
      await access(ready);
      await change();
      await rm(gate);
      const assignment = await settled(service, receipt.taskId);
      assert.equal(assignment.state, "failed", assignment.error);
      assert.match(assignment.error, error);
      await assert.rejects(access(capture), { code: "ENOENT" });
      assert.deepEqual(await (await service.post(target, payload, key, referenceMediaType)).json(), receipt);
    }

    await failAfterAdmission("replace-file", async () => {
      await rm(join(project, "README.md"));
      await symlink(join(project, "outside.md"), join(project, "README.md"));
    }, /README\.md/);
    await rm(join(project, "README.md"));
    await writeFile(join(project, "README.md"), "fixture\n");

    await failAfterAdmission("replace-project", async () => {
      await rename(project, `${project}-previous`);
      await mkdir(join(project, "src"), { recursive: true });
      await writeFile(join(project, "src", "空 格#%.ts"), "other project\n");
      await writeFile(join(project, "README.md"), "other project\n");
    }, /项目目录已变更/);
    const { fileReferenceBinding: currentBinding } = await lookupFiles(service);
    assert.notEqual(currentBinding.directoryToken, fileReferenceBinding.directoryToken);
    for (const response of [await preview({ ...boundInput, context: {} }),
      await service.post("/api/tasks", boundInput, "replace-project-stale", referenceMediaType)]) {
      assert.equal(response.status, 409);
      assert.equal((await response.json()).errorCode, "FILE_REFERENCE_BINDING_CHANGED");
    }
  } finally {
    await rm(gate, { force: true });
    await service.close();
  }
});

test("同目录的其他项目或替换工作机无法复用原文件来源绑定", async t => {
  const { config } = await fixture(t);
  const previous = await serve(config);
  const { fileReferenceBinding } = await lookupFiles(previous);
  await previous.close();
  const projectId = "renamed-project";
  const renamed = await serve({ ...config, projects: config.projects.map(project => ({ ...project, id: projectId })) });
  try {
    const renamedLookup = await renamed.read(`/api/projects/${projectId}/files?q=`);
    const { fileReferenceBinding: current } = await renamedLookup.json();
    assert.equal(current.workstationUuid, fileReferenceBinding.workstationUuid);
    assert.notEqual(current.directoryToken, fileReferenceBinding.directoryToken);
    const response = await renamed.post("/api/tasks", { ...input, projectId, fileReferenceBinding }, "old-project", referenceMediaType);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).errorCode, "FILE_REFERENCE_BINDING_CHANGED");
  } finally {
    await renamed.close();
  }
  const replacement = await serve({ ...config, databasePath: `${config.databasePath}.replacement` });
  try {
    const { fileReferenceBinding: current } = await lookupFiles(replacement);
    assert.notEqual(current.workstationUuid, fileReferenceBinding.workstationUuid);
    const response = await replacement.post("/api/tasks", { ...input, fileReferenceBinding }, "old-workstation", referenceMediaType);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).errorCode, "FILE_REFERENCE_BINDING_CHANGED");
    assert.equal((await replacement.read("/api/commands/old-workstation")).status, 404);
  } finally {
    await replacement.close();
  }
});

test("队列中的续聊引用失效，ACP 不恢复原生会话、不改模型、不发送正文", async t => {
  const { config, project, gate, ready, calls } = await fixture(t);
  const service = await serve(config);
  try {
    const initial = await service.post("/api/tasks", {
      projectId: input.projectId, toolId: input.toolId, instruction: "建立会话",
    }, "initial");
    assert.equal(initial.status, 201);
    const { taskId, assignmentId } = await initial.json();
    const first = await settled(service, taskId);
    assert.equal(first.state, "succeeded", first.error);
    const target = `/api/tasks/${taskId}/assignments`;
    const resume = { toolId: input.toolId, resumeFromAssignmentId: assignmentId };
    await writeFile(gate, "暂停首个续聊");
    const blocker = await service.post(target, { ...resume, instruction: "等待队列" }, "blocker");
    assert.equal(blocker.status, 201, blocker.status === 201 ? undefined : await blocker.text());
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await access(ready).then(() => true, () => false)) break;
      await delay(20);
    }
    await access(ready);

    const { fileReferenceBinding } = await lookupFiles(service);
    const queued = await service.post(target, {
      ...resume, instruction: input.instruction, instructionParts, fileReferenceBinding, modelId: "changed",
    }, "queued", referenceMediaType);
    assert.equal(queued.status, 201, queued.status === 201 ? undefined : await queued.text());
    const { assignments } = await (await service.read(`/api/tasks/${taskId}`)).json();
    assert.equal(assignments[2].state, "queued");
    const before = await readFile(calls, "utf8");
    await rm(join(project, "README.md"));
    await rm(gate);
    assert.equal((await settled(service, taskId, 1)).state, "succeeded");
    const failure = await settled(service, taskId, 2);
    assert.equal(failure.state, "failed", failure.error);
    assert.match(failure.error, /README\.md/);
    assert.equal(await readFile(calls, "utf8"), before);
  } finally {
    await rm(gate, { force: true });
    await service.close();
  }
});

test("续聊恢复期间引用失效，ACP 不改模型、不发送正文", async t => {
  const { config, project, gate, ready, calls } = await fixture(t);
  const resumeGate = gate + ".resume";
  const service = await serve(config);
  try {
    const initial = await service.post("/api/tasks", {
      projectId: input.projectId, toolId: input.toolId, instruction: "建立会话",
    }, "initial");
    assert.equal(initial.status, 201);
    const { taskId, assignmentId } = await initial.json();
    const first = await settled(service, taskId);
    assert.equal(first.state, "succeeded", first.error);
    const before = (await readFile(calls, "utf8")).length;
    const { fileReferenceBinding } = await lookupFiles(service);
    await writeFile(resumeGate, "暂停会话恢复");
    const next = await service.post(`/api/tasks/${taskId}/assignments`, {
      toolId: input.toolId, resumeFromAssignmentId: assignmentId, instruction: input.instruction,
      instructionParts, fileReferenceBinding, modelId: "changed",
    }, "restore-with-reference", referenceMediaType);
    assert.equal(next.status, 201, next.status === 201 ? undefined : await next.text());
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await access(ready).then(() => true, () => false)) break;
      await delay(20);
    }
    await access(ready);
    await rm(join(project, "README.md"));
    await rm(resumeGate);
    const failure = await settled(service, taskId, 1);
    assert.equal(failure.state, "failed", failure.error);
    assert.match(failure.error, /README\.md/);
    const addedCalls = (await readFile(calls, "utf8")).slice(before).trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(addedCalls, ["session/resume"]);
  } finally {
    await rm(resumeGate, { force: true });
    await service.close();
  }
});

test("ACP 建会期间配置的项目目录改指，拒绝发送旧目录中的引用", async t => {
  const { config, project, capture, gate, ready } = await fixture(t);
  const alias = join(dirname(project), "alias");
  const replacement = join(dirname(project), "replacement");
  await mkdir(replacement);
  await symlink(project, alias, "junction");
  config.projects[0].cwd = alias;
  const service = await serve(config);
  try {
    const { fileReferenceBinding } = await lookupFiles(service);
    const payload = { ...input, fileReferenceBinding };
    await writeFile(gate, "暂缓会话创建");
    const response = await service.post("/api/tasks", payload, "alias-change", referenceMediaType);
    assert.equal(response.status, 201, response.status === 201 ? undefined : await response.text());
    const receipt = await response.json();
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await access(ready).then(() => true, () => false)) break;
      await delay(20);
    }
    await access(ready);
    await rm(alias);
    await symlink(replacement, alias, "junction");
    await rm(gate);
    const assignment = await settled(service, receipt.taskId);
    assert.equal(assignment.state, "failed");
    assert.match(assignment.error, /项目目录已变更/);
    await assert.rejects(access(capture), { code: "ENOENT" });

    const replay = await service.post("/api/tasks", payload, "alias-change", referenceMediaType);
    assert.equal(replay.status, 201);
    assert.deepEqual(await replay.json(), receipt);
  } finally {
    await rm(gate, { force: true });
    await service.close();
  }
});
