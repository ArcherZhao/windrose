import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { resolveApprovalTarget } from "./approval-target.js";
import { workstationScope } from "./workstation-scope.js";

const local = workstationScope("/");
const relay = id => workstationScope(`/w/${id}/`, { targetBinding: "a".repeat(64), shareOrigin: "https://gateway.example" });
const workstationUuid = randomUUID();
const approval = { taskId: randomUUID(), assignmentId: randomUUID(), locator: randomUUID(),
  expiresAt: "2026-12-22T00:31:00.000Z", requestId: randomUUID() };
const { requestId, ...reminder } = approval;
const options = { workstation: local, workstationUuid, ...reminder };
const expected = `https://gateway.example/w/mac/?task=${approval.taskId}&approval=${requestId}` +
  `&assignment=${approval.assignmentId}&workstation=${workstationUuid}#assignment-${approval.assignmentId}`;
const entry = (id, fields = {}) => ({ workstation: relay(id), request: async (path, init) => {
  assert.equal(path, "/api/overview");
  assert.equal(init.method, undefined);
  return { workstationUuid, pendingApprovals: [approval], ...fields };
} });

test("本机用工作机 UUID 和原审批定位，截止时间相同也不会选择其他请求", async () => {
  const other = { ...approval, locator: randomUUID(), requestId: randomUUID() };
  const selectableWorkstations = [{ workstation: local }, entry("pc", { workstationUuid: randomUUID() }),
    entry("mac", { pendingApprovals: [other, approval] })];
  assert.equal(await resolveApprovalTarget({ ...options, selectableWorkstations }), expected);
});

test("未绑定、工作机不唯一、原审批已结束和错误的派发都不能退化为普通任务链接", async () => {
  for (const selectableWorkstations of [[], [entry("mac"), entry("clone")],
    [entry("pc", { workstationUuid: randomUUID() })], ...[
      [], [approval, approval], [{ ...approval, taskId: randomUUID() }], [{ ...approval, assignmentId: randomUUID() }],
      [{ ...approval, locator: randomUUID() }], [{ ...approval, requestId: "bad" }],
    ].map(pendingApprovals => [entry("mac", { pendingApprovals })])]) {
    await assert.rejects(resolveApprovalTarget({ ...options, selectableWorkstations }), /工作机|审批/);
  }
});

test("代理按当前绑定和审批打开远端，切换工作机后不能沿用旧入口", async () => {
  const workstation = relay("mac");
  const current = { ...options, workstation, requestId };
  assert.equal(await resolveApprovalTarget({ ...current, selectableWorkstations: [{ workstation }] }), expected);
  await assert.rejects(resolveApprovalTarget({ ...current, selectableWorkstations: [entry("other")] }), /工作机/);
});

test("取消定位时不继续返回链接，其他离线设备不妨碍已确认的唯一目标", async () => {
  const controller = new AbortController();
  const selectableWorkstations = [entry("mac"), { workstation: relay("away"), request: async () => { throw new Error(); } }];
  assert.equal(await resolveApprovalTarget({ ...options, selectableWorkstations }), expected);
  const resolving = resolveApprovalTarget({ ...options, selectableWorkstations, signal: controller.signal });
  controller.abort();
  await assert.rejects(resolving, { name: "AbortError" });
});
