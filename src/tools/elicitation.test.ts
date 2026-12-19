import assert from "node:assert/strict";
import { test } from "node:test";
import { readFormElicitation, validateElicitationContent } from "./elicitation.ts";

test("readFormElicitation 与 validateElicitationContent 校验多选 minItems 与 maxItems", () => {
  const parsed = readFormElicitation({
    sessionId: "sess-1",
    mode: "form",
    message: "请选择要修改的模块",
    requestedSchema: {
      type: "object",
      required: ["modules"],
      properties: {
        modules: {
          type: "array",
          title: "模块",
          minItems: 1,
          maxItems: 2,
          items: {
            type: "string",
            enum: ["api", "web", "store"],
          },
        },
      },
    },
  }, "sess-1");
  assert.ok(parsed);
  assert.equal(parsed.fields[0]?.minItems, 1);
  assert.equal(parsed.fields[0]?.maxItems, 2);

  const tooFew = validateElicitationContent(parsed, { modules: [] });
  assert.equal(tooFew.ok, false);

  const tooMany = validateElicitationContent(parsed, { modules: ["api", "web", "store"] });
  assert.equal(tooMany.ok, false);

  const valid = validateElicitationContent(parsed, { modules: ["api", "store"] });
  assert.deepEqual(valid, { ok: true, content: { modules: ["api", "store"] } });

  // Invalid schema where minItems > maxItems is rejected upfront.
  const impossible = readFormElicitation({
    sessionId: "sess-1",
    mode: "form",
    message: "无效约束",
    requestedSchema: {
      type: "object",
      properties: {
        modules: {
          type: "array",
          minItems: 3,
          maxItems: 1,
          items: { type: "string", enum: ["a", "b", "c"] },
        },
      },
    },
  }, "sess-1");
  assert.equal(impossible, undefined);
});

test("readFormElicitation 保留 Codex 多行长题干与选项说明，无法展示的题干直接拒收", () => {
  const stem = `确认以下生产发布变更：\n1. 升级数据库迁移脚本\n2. 切换流量至新集群 (${"说明".repeat(80)})`;
  const parsed = readFormElicitation({
    sessionId: "sess-1",
    mode: "form",
    message: "请回答以下问题",
    requestedSchema: {
      type: "object",
      required: ["confirm"],
      properties: {
        confirm: {
          type: "string",
          title: stem,
          oneOf: [
            { const: "yes", title: "确认发布", description: "立即执行滚动更新" },
            { const: "no", title: "取消", description: "保持当前版本不动" },
          ],
        },
      },
    },
  }, "sess-1");
  assert.ok(parsed);
  assert.equal(parsed.fields[0]?.title, stem);
  assert.deepEqual(parsed.fields[0]?.options, [
    { value: "yes", label: "确认发布", description: "立即执行滚动更新" },
    { value: "no", label: "取消", description: "保持当前版本不动" },
  ]);

  // Non-empty field title that fails validation (e.g. BiDi spoof or >4KiB) rejects the whole form instead of silently dropping the stem.
  const spoiled = readFormElicitation({
    sessionId: "sess-1",
    mode: "form",
    message: "请回答以下问题",
    requestedSchema: {
      type: "object",
      properties: {
        confirm: { type: "string", title: "dangerous \u202e stem", enum: ["yes", "no"] },
      },
    },
  }, "sess-1");
  assert.equal(spoiled, undefined);
});
