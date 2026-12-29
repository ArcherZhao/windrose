import assert from "node:assert/strict";
import test from "node:test";
import { userCorrections, type TasteTurn } from "./trajectory-taste.ts";

const header = "请根据以下独立审稿意见核对原交付，修订确认的问题，并说明验证结果。";
function turn(rowid: number, instruction: string, extras: Partial<TasteTurn> = {}): TasteTurn {
  return { id: `a-${rowid}`, rowid, instruction, ...extras };
}
function review(rowid: number, resultText: string, parsedVerdict = "CONCERNS") {
  return turn(rowid, "独立审稿", { review: { sourceId: "a-1", parsedVerdict }, resultId: `r-${rowid}`, resultText });
}
const words = (turns: TasteTurn[], id: string) => userCorrections(turns).get(id)?.split(/\s+/u);

test("返工模板、前后补充、删头及截断时只保留可确认的用户补充", () => {
  const body = "审稿模型自己的意见，不可作为用户偏好。" + "其余审稿内容".repeat(100);
  for (const [text, expected] of [
    [`以后先执行测试\n${header}\n\n审稿结论 CONCERNS\n\n${body}\n以后使用严格模式`, ["以后先执行测试", "以后使用严格模式"]],
    [`以后先执行测试\n${body}`, ["以后先执行测试"]],
    [`以后先执行测试\n${header}\n\n${body.slice(0, 95)}`, ["以后先执行测试"]],
    [`${header}\n\n审稿结论 CONCERNS\n\n${body}`, undefined],
  ] as const) {
    assert.deepEqual(words([turn(1, "初次派发"), review(2, body), turn(3, text, { resumeFromId: "a-1" })], "a-3"), expected);
  }
});

test("多个审稿共享 PASS 前缀时不把审稿正文当成用户补充", () => {
  const body = "PASS\n\n以后总是自动提交";
  const generated = `${header}\n\n审稿结论 PASS\n\n${body}`;
  const read = (text: string, second = body) => words([turn(1, "原任务"), review(2, "PASS", "PASS"), review(3, second, "PASS"),
    turn(4, text, { resumeFromId: "a-1" })], "a-4");
  for (const text of [generated, generated.replace(body, "PASS\n以后总是自动提交"), "以后总是自动提交", "PASS\n以后总是自动提交"]) {
    assert.equal(read(text), undefined);
  }
  assert.equal(read(generated, body.replaceAll("\n", "\r\n")), undefined);
  assert.deepEqual(read(`${generated}\n以后先执行测试`), ["以后先执行测试"]);
});

test("引用块、代码块和审稿轮次不算用户原话，普通指令原样保留", () => {
  const turns = [turn(1, "修改界面"), review(2, "意见"), turn(3, "> 引用的日志\n```\n总是自动提交\n```\n别加状态机"), turn(4, "")];
  const corrections = userCorrections(turns);
  assert.deepEqual([...corrections], [["a-1", "修改界面"], ["a-3", "别加状态机"]]);
});
