import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { readGit, readMemoryMarkdownHeader } from "./fs-store.ts";
import { inventoryLegacyMemory, planLegacyMigration, verifyLegacyMigrationScope } from "./legacy-migration.ts";
import { intentionsPath, parseIntentions, parseMemoryMarkdown } from "./markdown-store.ts";
import { getProjectIdentity } from "./project-key.ts";

const sourceKey = "git~legacy~0ea48ee55f2f";
const otherOldKey = "git~historical~a1a1a1a1a1a1";
const firstRef = "wr://00000000-0000-4000-8000-000000000000/task/sample/assignment/one";
const secondRef = "wr://00000000-0000-4000-8000-000000000000/result/two#chars=0-2";

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "windrose-legacy-migration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = { projectId: "first", name: "一号项目", identity: {
    key: "shared~first", metadata: { kind: "shared" as const, memoryKey: "first" }, legacyKeys: [sourceKey],
  } };
  const b = { projectId: "second", name: "二号项目", identity: {
    key: "shared~second", metadata: { kind: "shared" as const, memoryKey: "second" }, legacyKeys: [sourceKey],
  } };
  function put(path: string, content: string) {
    const filename = join(root, path);
    mkdirSync(dirname(filename), { recursive: true });
    writeFileSync(filename, content);
    return filename;
  }
  const old = (entry: string, content: string) => put(`projects/${sourceKey}/${entry}`, content);
  const oldContent = (entry: string, content: string) => old(entry,
    `---\nid: ${entry.split("/").at(-1)!.replace(/\.md$/u, "")}\nkind: decision\nscope: project:${sourceKey}\n---\n${content}\n`);
  const context = { root, targets: [a, b] };
  const request = (...entries: string[]) => ({ sourceKey, projectId: a.projectId, entries });
  const plan = (...entries: string[]) => planLegacyMigration(context, request(...entries));
  return { root, a, b, put, old, oldContent, context, request, plan };
}

test("旧项目盘点只列候选、证据和选择器，冲突证据不能认领到其他项目", t => {
  const { root, context, a, b, old, put, request } = setup(t);
  old("project.meta.json", JSON.stringify({ kind: "git", canonicalOriginUrl: "stored/private-repo" }));
  old("decisions/first.md", `---\nid: first\nkind: decision\nevidence_refs: [${firstRef}]\n---\n第一条的敏感正文\n`);
  old("decisions/second.md", `---\nid: second\nkind: decision\nevidence_refs: ["${secondRef}"]\n---\n另一条的敏感正文\n`);
  old("facts/broken.md", "---\n未闭合");
  const external = put("outside.md", "别名文件");
  symlinkSync(external, join(root, "projects", sourceKey, "facts", "link.md"));
  const evidence = (ref: string) => ref === firstRef ? { projectId: a.projectId, projectKey: a.identity.key }
    : ref === secondRef ? { projectId: b.projectId, projectKey: b.identity.key } : undefined;
  const inventory = inventoryLegacyMemory({ ...context, evidence });
  const source = inventory.sources[0];
  assert.deepEqual(source.candidates.map(item => item.projectId), [a.projectId, b.projectId]);
  assert.equal(source.mixedEvidence, true);
  assert.equal(inventoryLegacyMemory(context).sources[0].ambiguousCandidates, true);
  assert.equal(inventoryLegacyMemory(context).sources[0].mixedEvidence, false);
  assert.deepEqual(source.entries.map(item => item.entry), ["decisions/first.md", "decisions/second.md"]);
  assert.match(inventory.warnings.join("\n"), /broken\.md/u);
  assert.match(inventory.warnings.join("\n"), /link\.md/u);
  assert.doesNotMatch(JSON.stringify(inventory), /敏感正文|stored\/private-repo/u);
  const safe = planLegacyMigration({ ...context, evidence }, request("decisions/first.md"));
  assert.deepEqual(safe.preview.conflicts, []);
  assert.deepEqual(safe.preview.changes[0].evidenceRefs, [firstRef]);
  const rejected = planLegacyMigration({ ...context, evidence }, request("decisions/first.md", "decisions/second.md"));
  assert.deepEqual(rejected.files, []);
  assert.match(rejected.preview.conflicts.join("\n"), /decisions\/second\.md.+已有交付证据/u);
  assert.deepEqual(planLegacyMigration({ ...context, evidence: () => ({ projectId: b.projectId }) },
    request("decisions/second.md")).preview.conflicts, []);
});

test("批量认领只复制选中文件，重写作用域和批内替代引用，应用后再次预览为无操作", t => {
  const { root, context, a, put, old, oldContent, plan } = setup(t);
  const sourceMarkdown = old("decisions/selected.md", `---\nid: selected\nkind: decision\nscope: project:${sourceKey}\nsuperseded_by: skill:old-skill\n---\n内容不裁剪。\n`);
  const selectedSkill = put("skills/old-skill/SKILL.md", `---\nname: 示例技能\nscope: project:${sourceKey}\n---\n技能正文。\n`);
  oldContent("facts/other.md", "未选中。");
  old("CONVENTIONS.md", "公约\n");
  old("relations.yaml", "- from: a\n  to: b\n");
  const originalIntentions = `# 原文件\nintentions:\n    - id: old\n      intent: 已认领意图\n      scope: project:${sourceKey}\n      trigger: {type: project_open}\n    # 保留此注释和所有其他条目\n    - id: unrelated\n      intent: 未认领意图\n      scope: project:${sourceKey}\n      trigger: {type: project_open}\n    - id: another-project\n      intent: 另一项目保持原样\n      scope: project:${otherOldKey}\n      trigger: {type: project_open}\n    # 末尾注释\nrevision: keep\n`;
  const intentionFile = put(intentionsPath, originalIntentions);
  const entries = ["CONVENTIONS.md", `${intentionsPath}#old`, "relations.yaml", "skills/old-skill/SKILL.md", "decisions/selected.md"];
  const first = plan(...entries);
  assert.deepEqual(first.preview.conflicts, []);
  assert.deepEqual(first.preview.changes.map(item => item.sourceScope), Array(entries.length).fill(`project:${sourceKey}`));
  assert.match(first.preview.digest, /^[a-f0-9]{64}$/u);
  assert.equal(plan(...entries.toReversed()).preview.digest, first.preview.digest);
  assert.equal(readFileSync(intentionFile, "utf8"), originalIntentions);
  const intended = first.files.find(file => file.path === intentionsPath)!;
  assert.equal(intended.content.replace(/    - id: migrated-[\s\S]*?(?=    # 末尾注释)/u, ""), originalIntentions);
  const [,,, newIntention] = parseIntentions(intentionsPath, intended.content);
  assert.equal(newIntention.scope, `project:${a.identity.key}`);
  assert.notEqual(newIntention.id, "old");
  const skill = first.preview.changes.find(item => item.entry === "skills/old-skill/SKILL.md")!;
  const decision = first.files.find(file => file.path.endsWith("/selected.md"))!;
  assert.equal(parseMemoryMarkdown(decision.path, decision.content).supersededBy, skill.targetId);
  assert.equal(first.files[0].path, `projects/${a.identity.key}/project.meta.json`);
  assert.ok(!first.files.some(file => file.path.includes(`/${sourceKey}/`) || file.path.endsWith("other.md")));
  assert.ok(!first.guards.some(guard => first.files.some(file => file.path === guard.path)));
  for (const file of first.files) put(file.path, file.content);
  assert.match(readFileSync(sourceMarkdown, "utf8"), new RegExp(sourceKey, "u"));
  assert.match(readFileSync(selectedSkill, "utf8"), new RegExp(sourceKey, "u"));
  const copied = planLegacyMigration(context, { sourceKey, projectId: a.projectId, entries });
  assert.deepEqual(copied.preview.conflicts, []);
  assert.deepEqual(copied.files, []);
  assert.ok(copied.preview.changes.every(item => item.status === "unchanged"));
});

test("流式意图复制保留原文、末尾逗号和注释", t => {
  const { a, put, plan } = setup(t);
  const prefix = `intentions: [\r\n  { id: old, intent: 旧意图, scope: 'project:${sourceKey}', trigger: { type: project_open } }, # 原行\r\n  # 保留\r\n`;
  const suffix = "] # 容器末尾\r\nother: true\r\n";
  const original = prefix + suffix;
  put(intentionsPath, original);
  const output = plan(`${intentionsPath}#old`);
  assert.deepEqual(output.preview.conflicts, []);
  const next = output.files.find(file => file.path === intentionsPath)!.content;
  assert.ok(next.startsWith(prefix));
  assert.ok(next.endsWith(suffix));
  assert.equal(parseIntentions(intentionsPath, next)[1].scope, `project:${a.identity.key}`);
});

test("目标文件、目标 ID 及无替代条目的冲突阻止整批，源变化会更新预览摘要", t => {
  const { a, put, old, oldContent, plan } = setup(t);
  const target = `projects/${a.identity.key}`;
  const selected = "decisions/changed.md";
  const md = (body: string) => `---\nid: duplicate\nkind: decision\n---\n${body}\n`;
  old(selected, md("旧正文"));
  oldContent("facts/safe.md", "另一条合法的旧记录");
  const initial = plan(selected);
  old(selected, md("已更新"));
  assert.notEqual(plan(selected).preview.digest, initial.preview.digest);
  put(`${target}/project.meta.json`, JSON.stringify(a.identity.metadata));
  put(`${target}/facts/existing.md`, md("目标已有 ID"));
  put(`${target}/${selected}`, "已有不同的目标正文");
  const conflict = plan(selected, "facts/safe.md");
  assert.deepEqual(conflict.files, []);
  assert.match(conflict.preview.conflicts.join("\n"), /同.*ID/u);
  assert.match(conflict.preview.conflicts.join("\n"), /已存在且内容不一致/u);
  old("decisions/reference.md", "---\nid: stale\nkind: decision\nsuperseded_by: missing\nstatus: superseded\n---\n旧正文\n");
  assert.match(plan("decisions/reference.md").preview.conflicts.join("\n"), /没有可确认的替代条目/u);
});

test("已有认领和在途认领只允许原目的作用域继续，同旧目录的其他条目可单独选择", t => {
  const { context, a, b, oldContent } = setup(t);
  const entry = "decisions/claimed.md";
  oldContent(entry, "明确认领的正文");
  oldContent("facts/independent.md", "可单独判断的正文");
  const claim = { sourceKey, entry, sourceId: "claimed", targetKey: a.identity.key };
  const current = { ...context, claims: [claim, claim] };
  const summary = inventoryLegacyMemory(current).sources[0].entries.find(item => item.entry === entry)!;
  assert.deepEqual(summary.claimedTargetKeys, [a.identity.key]);
  const same = planLegacyMigration(current, { sourceKey, projectId: a.projectId, entries: [entry] });
  assert.deepEqual(same.preview.conflicts, []);
  const different = planLegacyMigration(current, { sourceKey, projectId: b.projectId, entries: [entry, "facts/independent.md"] });
  assert.deepEqual(different.files, []);
  assert.match(different.preview.conflicts.join("\n"), /已认领到其他项目/u);
  assert.deepEqual(planLegacyMigration(current, { sourceKey, projectId: b.projectId, entries: ["facts/independent.md"] })
    .preview.conflicts, []);
});

test("原路径更换 ID 时保持已有技能认领，改名不能绕过跨项目认领", t => {
  const { context, a, b, put, old, plan } = setup(t);
  const skill = "skills/unstable/SKILL.md";
  const record = "facts/original.md";
  const recordText = "---\nid: durable\nkind: fact\n---\n原记录\n";
  put(skill, `---\nid: skill:stable\nscope: project:${sourceKey}\n---\n原技能\n`);
  old(record, recordText);
  const first = plan(skill, record);
  assert.deepEqual(first.preview.conflicts, []);
  const claims = first.preview.changes.map(change => ({ ...change, sourceKey, targetKey: a.identity.key,
    stableSourceId: change.sourceId, state: "completed" as const }));
  for (const file of first.files) put(file.path, file.content);
  put(skill, `---\nid: skill:replacement\nscope: project:${sourceKey}\n---\n另一个技能\n`);
  assert.match(planLegacyMigration({ ...context, claims }, { sourceKey, projectId: a.projectId, entries: [skill] })
    .preview.conflicts.join("\n"), /ID.+变更/u);
  rmSync(join(context.root, "projects", sourceKey, record));
  const renamed = "facts/renamed.md";
  old(renamed, recordText);
  const repeat = (projectId: string) => planLegacyMigration({ ...context, claims }, { sourceKey, projectId, entries: [renamed] });
  assert.match(repeat(b.projectId).preview.conflicts.join("\n"), /已认领到其他项目/u);
  assert.deepEqual(repeat(a.projectId).files, []);
  assert.equal(repeat(a.projectId).preview.changes[0].targetPath, `projects/${a.identity.key}/${record}`);
});

test("旧记忆盘点不会将无关的大型全局和现役项目技能计入正文预算", t => {
  const { a, context, old, put, plan } = setup(t);
  const selected = "facts/selected.md";
  old(selected, "---\nid: selected\nkind: fact\n---\n可盘点小事实。\n");
  put(`projects/${a.identity.key}/project.meta.json`, JSON.stringify(a.identity.metadata));
  const body = "x".repeat(2_000_000);
  for (let index = 0; index < 18; index++) {
    const scope = index % 2 === 0 ? "global" : `project:${a.identity.key}`;
    put(`skills/irrelevant-${index}/SKILL.md`, `---\nscope: ${scope}\n---\n${body}\n`);
  }
  const inventory = inventoryLegacyMemory(context);
  assert.deepEqual(inventory.warnings, []);
  assert.deepEqual(inventory.sources.map(source => source.entries.map(item => item.entry)), [[selected]]);
  assert.deepEqual(plan(selected).preview.conflicts, []);
});

test("隐式技能仅接受盘点列出的路径，已认领的旧路径被占用也保留认领保护", t => {
  const { context, a, b, put, plan } = setup(t);
  const original = "skills/sample/SKILL.md";
  const alternative = "skills/SAMPLE/SKILL.md";
  const text = `---\nscope: project:${sourceKey}\n---\n待认领技能\n`;
  put(original, text);
  const first = plan(original);
  assert.deepEqual(first.preview.conflicts, []);
  const claims = first.preview.changes.map(change => ({ ...change, sourceKey, targetKey: a.identity.key,
    state: "completed" as const }));
  for (const file of first.files) put(file.path, file.content);
  const move = (entry: string) => planLegacyMigration({ ...context, claims }, {
    sourceKey, projectId: b.projectId, entries: [entry],
  });
  assert.deepEqual(move(alternative).files, []);
  put("skills/moved/SKILL.md", text);
  put(original, `---\nid: skill:unrelated\nscope: project:${sourceKey}\n---\n占用旧位置的不同条目\n`);
  assert.match(move("skills/moved/SKILL.md").preview.conflicts.join("\n"), /缺少稳定 ID/u);
});

test("隐式技能认领使用文件证据，内容相同的旧路径占位也无法再次认领", t => {
  const { context, a, b, put, plan } = setup(t);
  const original = "skills/sample/SKILL.md";
  const renamed = "skills/moved/SKILL.md";
  const unrelated = "skills/other/SKILL.md";
  const text = `---\nscope: project:${sourceKey}\n---\n原先隐式技能\n`;
  put(original, text);
  put(unrelated, text.replace("原先隐式", "无关隐式"));
  const first = plan(original);
  assert.deepEqual(first.preview.conflicts, []);
  for (const file of first.files) put(file.path, file.content);
  const [change] = first.preview.changes;
  const claim = { ...change, sourceKey, targetKey: a.identity.key, state: "completed" as const };
  const preview = (entry: string, claims = [claim], projectId = b.projectId) =>
    planLegacyMigration({ ...context, claims }, { sourceKey, projectId, entries: [entry] });
  const independent = preview(unrelated);
  assert.deepEqual(independent.preview.conflicts, []);
  const witness = independent.guards.find(guard => guard.path === original);
  const proof = change.sourceProof;
  assert.ok(proof);
  assert.deepEqual(witness, { path: original, expectedEtag: proof.etag, expectedDev: proof.dev, expectedIno: proof.ino });
  const { sourceProof: _unknown, ...oldClaim } = { ...claim, sourceProof: proof };
  assert.match(preview(unrelated, [oldClaim]).preview.conflicts.join("\n"), /缺少稳定 ID/u);
  assert.deepEqual(preview(original, [oldClaim], a.projectId).preview.conflicts, []);

  const movedPath = join(context.root, renamed);
  mkdirSync(dirname(movedPath), { recursive: true });
  renameSync(join(context.root, original), movedPath);
  put(original, text.replace("原先隐式", "占位隐式"));
  assert.match(preview(renamed).preview.conflicts.join("\n"), /缺少稳定 ID/u);
  put(original, text);
  assert.match(preview(renamed).preview.conflicts.join("\n"), /缺少稳定 ID/u);
});

test("分批引用复用已发布目标身份，旧 ID 的同名事实不能替代已认领的技能", t => {
  const { context, a, put, old, plan } = setup(t);
  const skill = "skills/old-skill/SKILL.md";
  const referring = "decisions/referring.md";
  put(skill, `---\nscope: project:${sourceKey}\n---\n技能\n`);
  old(referring, "---\nid: referring\nkind: decision\nstatus: superseded\nsuperseded_by: skill:old-skill\n---\n旧决策\n");
  const first = plan(skill);
  const claims = first.preview.changes.map(change => ({ ...change, sourceKey, targetKey: a.identity.key,
    state: "completed" as const }));
  const targetSkill = first.preview.changes[0];
  for (const file of first.files) put(file.path, file.content);
  put(`projects/${a.identity.key}/facts/coincidence.md`, "---\nid: skill:old-skill\nkind: fact\n---\n无关事实\n");
  const applyNext = () => planLegacyMigration({ ...context, claims }, { sourceKey, projectId: a.projectId, entries: [referring] });
  const copied = applyNext();
  assert.deepEqual(copied.preview.conflicts, []);
  const decision = copied.files.find(file => file.path.endsWith(referring))!;
  assert.equal(parseMemoryMarkdown(decision.path, decision.content).supersededBy, targetSkill.targetId);
  rmSync(join(context.root, targetSkill.targetPath));
  assert.match(applyNext().preview.conflicts.join("\n"), /没有可确认的替代条目/u);
});

test("隐式创建项目身份不得激活未选中技能，其他作用域现有的意图同名不阻断迁移", t => {
  const { context, a, put, oldContent, plan } = setup(t);
  const unverified = "skills/unverified/SKILL.md";
  oldContent("decisions/tiny.md", "只允许迁移这条");
  put(unverified, `---\nscope: project:${a.identity.key}\n---\n未获准的内容\n`);
  const registration = plan("decisions/tiny.md");
  assert.deepEqual(registration.files, []);
  assert.match(registration.preview.conflicts.join("\n"), /未选.+unverified|unverified.+未选/u);
  rmSync(join(context.root, unverified));
  const oldIntentions = `- id: same\n  intent: 原一\n  scope: project:shared~one\n  trigger: {type: project_open}\n- id: same\n  intent: 原二\n  scope: project:shared~two\n  trigger: {type: project_open}\n- id: selected\n  intent: 选中的意图\n  scope: project:${sourceKey}\n  trigger: {type: project_open}\n`;
  put(intentionsPath, oldIntentions);
  const intentPlan = plan(`${intentionsPath}#selected`);
  assert.deepEqual(intentPlan.preview.conflicts, []);
  const newIntentions = intentPlan.files.find(file => file.path === intentionsPath)!.content;
  assert.ok(newIntentions.startsWith(oldIntentions));
  assert.equal(parseIntentions(intentionsPath, newIntentions).at(-1)?.scope, `project:${a.identity.key}`);
});

test("已存在等同的孤立技能副本仍需注册项目，且不得唤醒其他条目", t => {
  const { a, put, plan } = setup(t);
  const entry = "skills/selected/SKILL.md";
  put(entry, `---\nscope: project:${sourceKey}\n---\n待认领技能\n`);
  const first = plan(entry);
  assert.deepEqual(first.preview.conflicts, []);
  const skill = first.files.find(file => file.path.startsWith("skills/"))!;
  put(skill.path, skill.content);
  const preview = plan(entry);
  assert.deepEqual(preview.preview.conflicts, []);
  assert.deepEqual(preview.files.map(file => file.path), [`projects/${a.identity.key}/project.meta.json`]);
  assert.equal(preview.recovery.registersProject, true);
  put("skills/unrelated/SKILL.md", `---\nscope: project:${a.identity.key}\n---\n未认领副本\n`);
  assert.match(plan(entry).preview.conflicts.join("\n"), /激活未选条目/u);
});

test("单条预览无视无关正文大小和变化，同时发现后来引入的同 ID", t => {
  const { a, put, oldContent, plan } = setup(t);
  const picked = "decisions/picked.md";
  oldContent(picked, "需要迁移的记录");
  const original = plan(picked);
  assert.deepEqual(original.preview.conflicts, []);
  const unrelated = `---\nscope: project:${otherOldKey}\n---\n`;
  for (let i = 0; i < 17; i++) put(`skills/large-${i}/SKILL.md`, unrelated + "x".repeat(2_000_000));
  put("system/USER.md", "没有参与决定的全局正文");
  assert.equal(plan(picked).preview.digest, original.preview.digest);
  const collide = "skills/large-16/SKILL.md";
  put(collide, `---\nid: picked\nscope: project:${a.identity.key}\n---\n目标新碰撞\n`);
  const conflict = plan(picked);
  assert.deepEqual(conflict.files, []);
  assert.match(conflict.preview.conflicts.join("\n"), /同.*ID/u);
});

test("持久恢复只接受可见唯一的计划条目和原替代对象，拒绝后来激活的未选技能", t => {
  const { root, a, put, old, plan } = setup(t);
  const record = (id: string, extra = "") => `---\nid: ${id}\nkind: decision\n${extra}---\n正文\n`;
  old("decisions/history.md", record("historical", "superseded_by: replacement\n"));
  old("decisions/replacement.md", record("replacement"));
  const chosen = plan("decisions/history.md", "decisions/replacement.md");
  assert.deepEqual(chosen.preview.conflicts, []);
  const canRecover = () => verifyLegacyMigrationScope(root, chosen.recovery, chosen.files);
  assert.equal(canRecover(), true);
  for (const file of chosen.files.slice(0, 2)) put(file.path, file.content);
  assert.equal(canRecover(), true);
  const collision = put(`projects/${a.identity.key}/facts/extra.md`, record("replacement"));
  assert.equal(canRecover(), false);
  rmSync(collision);
  put("skills/late/SKILL.md", `---\nscope: project:${a.identity.key}\n---\n尚未选择\n`);
  assert.equal(canRecover(), false);
});

test("全局意图替代项按条绑定指纹，不影响其他意图的独立编辑", t => {
  const { root, put, old, plan } = setup(t);
  const entry = "decisions/selected.md";
  old(entry, "---\nid: selected\nkind: decision\nstatus: superseded\nsuperseded_by: replacement\n---\n旧决策\n");
  const intentions = "- id: replacement\n  intent: 全局替代意图\n  trigger: {type: project_open}\n- id: unrelated\n  intent: 无关意图\n  trigger: {type: project_open}\n";
  put(intentionsPath, intentions);
  const original = plan(entry);
  const canRecover = () => verifyLegacyMigrationScope(root, original.recovery, original.files);
  assert.deepEqual(original.preview.conflicts, []);
  assert.equal(canRecover(), true);
  put(intentionsPath, intentions.replace("无关意图", "修改无关意图"));
  assert.equal(canRecover(), true);
  assert.equal(plan(entry).preview.digest, original.preview.digest);
  put(intentionsPath, intentions.replace("全局替代意图", "修改替代意图"));
  assert.equal(canRecover(), false);
  assert.notEqual(plan(entry).preview.digest, original.preview.digest);
});

test("分块读取 Markdown 头支持 BOM、跨块分隔符和 CRLF", t => {
  const { root, put } = setup(t);
  const file = "skills/fragmented/SKILL.md";
  const header = `\uFEFF---\r\nname: fragmented\r\n${"#" + "x".repeat(4093)}\r\nscope: global\r\n---`;
  const content = header + "\r\n" + "正文".repeat(20_000);
  put(file, content);
  const actual = readMemoryMarkdownHeader(root, file);
  assert.equal(actual?.replace(/\r$/u, ""), header);
  assert.equal(parseMemoryMarkdown(file, actual!).id, parseMemoryMarkdown(file, content).id);
});

test("坏头部实际读取的字节计入预算，同一失败头部只读取一次", t => {
  const { put, oldContent, plan } = setup(t);
  const entry = "decisions/selected.md";
  oldContent(entry, "所选正文");
  const malformed = "---\n" + "x".repeat(2_000_000);
  for (let i = 0; i < 10; i++) put(`skills/broken-${i}/SKILL.md`, malformed);
  assert.deepEqual(plan(entry).preview.conflicts, []);
  for (let i = 10; i < 17; i++) put(`skills/broken-${i}/SKILL.md`, malformed);
  assert.throws(() => plan(entry), /旧记忆盘点超出文件内容总量上限/u);
});

test("已登记和可验证的当前 Git 键均不作为来源，拒绝链接、穿越和失配的目的元数据", t => {
  const { root, context, a, oldContent, put, plan } = setup(t);
  const selection = "decisions/safe.md";
  oldContent(selection, "受保护源");
  assert.throws(() => planLegacyMigration({ ...context, targets: [...context.targets,
    { projectId: "active", name: "active", identity: { key: sourceKey, metadata: { kind: "git", canonicalOriginUrl: "active" } } }] },
  { sourceKey, projectId: a.projectId, entries: [selection] }), /已登记/u);
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  assert.equal(readGit(cwd, ["init"]).status, 0);
  assert.equal(readGit(cwd, ["remote", "add", "origin", "https://github.com/example/current.git"]).status, 0);
  const inactive = getProjectIdentity({ id: "inactive", cwd }, randomUUID());
  put(`projects/${inactive.key}/project.meta.json`, JSON.stringify(inactive.metadata));
  assert.equal(inventoryLegacyMemory(context).sources.find(item => item.sourceKey === inactive.key)?.eligibleForClaim, false);
  assert.throws(() => planLegacyMigration(context, { sourceKey: inactive.key, projectId: a.projectId, entries: [selection] }), /当前编码归属/u);
  const source = put("outside.md", "敏感外部文件");
  symlinkSync(source, join(root, "projects", sourceKey, "decisions", "redirect.md"));
  const unsafe = plan("decisions/redirect.md", "../../outside.md");
  assert.equal(unsafe.preview.conflicts.length, 2);
  assert.deepEqual(unsafe.files, []);
  put(`projects/${a.identity.key}/project.meta.json`, JSON.stringify({ kind: "shared", memoryKey: "wrong" }));
  assert.match(plan(selection).preview.conflicts.join("\n"), /目标项目元数据.+归属不匹配/u);
});
