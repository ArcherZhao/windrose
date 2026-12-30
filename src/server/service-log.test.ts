import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { serviceLogger } from "./service-log.ts";

test("服务日志记录警告和错误，不带请求记录或错误对象中的附加正文", async t => {
  const lines: string[] = [];
  const app = Fastify({ logger: { ...serviceLogger, stream: { write: (line: string) => { lines.push(line); } } } });
  t.after(() => app.close());
  app.get("/", async () => "ok");
  await app.inject("/");
  assert.deepEqual(lines, []);

  const error = Object.assign(new TypeError("读取失败"), { code: "ERR_SAMPLE", responseBody: "private-response",
    requestBodyValues: { prompt: "private-prompt" }, cause: new Error("private-cause") });
  app.log.warn({ err: error }, "记忆整编未完成");
  app.log.error(error);
  assert.equal(lines.length, 2);
  for (const line of lines) {
    const { err } = JSON.parse(line);
    assert.equal(err.type, "TypeError");
    assert.equal(err.message, "读取失败");
    assert.equal(err.code, "ERR_SAMPLE");
    assert.match(err.stack, /service-log\.test\.ts/);
    assert.doesNotMatch(line, /private-/);
  }
});
