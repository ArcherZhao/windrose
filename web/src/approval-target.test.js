import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createApprovalLookups, resolveApprovalTarget } from "./approval-target.js";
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

test("本机找到原审批后无需等待其他工作机读请求超时", async () => {
  let probeSignal;
  const slow = Promise.withResolvers();
  const deadline = performance.now() + 800;
  const result = await resolveApprovalTarget({
    ...options, deadline, selectableWorkstations: [
      entry("mac"),
      { workstation: relay("away"), request: async (_path, { signal }) => {
        probeSignal = signal;
        return slow.promise;
      } },
    ],
  });
  assert.equal(result, expected);
  assert.ok(performance.now() < deadline);
  assert.equal(probeSignal.aborted, true);
});

test("已知工作机 UUID 重复时，即使其中一台暂时无法响应也不能选定目标", async () => {
  const deadline = performance.now() + 800;
  await assert.rejects(resolveApprovalTarget({
    ...options, deadline, selectableWorkstations: [
      entry("mac"),
      { workstation: relay("clone"), overviewWorkstationUuid: workstationUuid, request: () => new Promise(() => {}) },
    ],
  }), /唯一/);
});

test("确认窗口内得到相同工作机 UUID 时，不能因其没有原审批而忽略重复工作机", async () => {
  await assert.rejects(resolveApprovalTarget({
    ...options, deadline: performance.now() + 800, selectableWorkstations: [
      entry("mac"),
      { workstation: relay("clone"), request: () => new Promise(resolve =>
        setTimeout(() => resolve({ workstationUuid, pendingApprovals: [] }), 30)) },
    ],
  }), /唯一/);
});

test("实时读取不同工作机 UUID 可更新总览中的旧身份", async () => {
  const changed = { ...entry("other", { workstationUuid: randomUUID() }), overviewWorkstationUuid: workstationUuid };
  assert.equal(await resolveApprovalTarget({ ...options, selectableWorkstations: [entry("mac"), changed] }), expected);
});

test("重复工作机的实测 UUID 在重试时保留，实时读到不同 UUID 后恢复定位", async () => {
  const observedWorkstationUuids = new Map();
  const resolve = selectableWorkstations => resolveApprovalTarget({
    ...options, deadline: performance.now() + 800, selectableWorkstations, observedWorkstationUuids,
  });
  await assert.rejects(resolve([entry("mac"), entry("clone", { pendingApprovals: [] })]), /唯一/);
  await assert.rejects(resolve([
    entry("mac"), { workstation: relay("clone"), request: () => new Promise(() => {}) },
  ]), /唯一/);
  assert.equal(await resolve([entry("mac"), entry("clone", { workstationUuid: randomUUID() })]), expected);
  assert.equal(await resolve([
    entry("mac"), { workstation: relay("clone"), request: () => new Promise(() => {}) },
  ]), expected);
});

test("请求已过期时结束定位，不返回迟到的审批链接", async () => {
  let probeSignal;
  await assert.rejects(resolveApprovalTarget({
    ...options, deadline: performance.now() + 50, selectableWorkstations: [
      { workstation: relay("mac"), request: async (_path, { signal }) => {
        probeSignal = signal;
        return new Promise(() => {});
      } },
    ],
  }), /审批.*到期/);
  assert.equal(probeSignal.aborted, true);
});

test("计时器提前触发时仍按单调时钟等待审批到期", async t => {
  const schedule = globalThis.setTimeout;
  const deadline = 1050;
  let now = 1000;
  let calls = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "setTimeout", callback => {
    const call = ++calls;
    return schedule(() => {
      now = call === 1 ? deadline - 1 : deadline;
      callback();
    }, 0);
  });
  await assert.rejects(resolveApprovalTarget({
    ...options, deadline, selectableWorkstations: [
      { workstation: relay("mac"), request: () => new Promise(() => {}) },
    ],
  }), /审批.*到期/);
  assert.equal(calls, 2);
  assert.ok(performance.now() >= deadline);
});

test("定位取消时即使工作机未响应也会立即结束", async () => {
  const controller = new AbortController();
  let probeSignal;
  const result = resolveApprovalTarget({ ...options, signal: controller.signal, selectableWorkstations: [
    { workstation: relay("mac"), request: async (_path, { signal }) => {
      probeSignal = signal;
      return new Promise(() => {});
    } },
  ] });
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  assert.equal(probeSignal.aborted, true);
});

test("尚未找到匹配请求时，继续等待其他工作机响应", async () => {
  const result = resolveApprovalTarget({
    ...options, selectableWorkstations: [
      entry("other", { workstationUuid: randomUUID() }),
      { workstation: relay("mac"), request: () => new Promise(resolve =>
        setTimeout(() => resolve({ workstationUuid, pendingApprovals: [approval] }), 30)) },
    ],
  });
  assert.equal(await result, expected);
});

test("同一审批定位共享请求、重试和取消，其他绑定使用独立读取", async () => {
  const lookups = createApprovalLookups();
  const reads = [];
  const results = [[], []];
  const selectableWorkstations = [{
    workstation: relay("mac"),
    request: (_path, { signal }) => {
      const response = Promise.withResolvers();
      reads.push({ ...response, signal });
      return response.promise;
    },
  }];
  const lookup = { ...options, selectableWorkstations };
  const failed = Promise.withResolvers();
  const settled = Promise.withResolvers();
  const releaseFirst = lookups.subscribe("current", lookup, value => {
    results[0].push(value);
    if (value?.error) failed.resolve(value);
    if (value?.href) settled.resolve(value);
  });
  const releaseSecond = lookups.subscribe("current", lookup, value => results[1].push(value));
  const releaseOther = lookups.subscribe("other-binding", lookup, () => {});
  assert.equal(reads.length, 2);
  releaseOther();
  assert.equal(reads[1].signal.aborted, true);
  assert.equal(reads[0].signal.aborted, false);

  reads[0].resolve({ workstationUuid, pendingApprovals: [] });
  assert.match((await failed.promise).error, /未找到匹配/);
  lookups.retry("current", lookup);
  lookups.retry("current", lookup);
  assert.equal(reads.length, 3);
  reads[2].resolve({ workstationUuid, pendingApprovals: [approval] });
  assert.deepEqual(await settled.promise, { href: expected, requestId });
  assert.deepEqual(results[0], results[1]);
  releaseFirst();
  releaseSecond();
  const releaseAgain = lookups.subscribe("current", lookup, () => {});
  assert.equal(reads.length, 4);
  releaseAgain();
  assert.equal(reads[3].signal.aborted, true);
});
