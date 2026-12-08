import assert from "node:assert/strict";
import test from "node:test";
import { changeOverviewTaskLifecycle } from "./task-lifecycle.js";
import { workstationScope } from "./workstation-scope.js";

test("共享待核对记录被清理后，重试只核对原回执", async () => {
  const workstationUuid = "ee1d85dd-825a-482a-919b-48efb45e0e6f";
  const taskId = "eb1f99ef-5a34-4f84-9f19-dc1d8b04b830";
  const workstation = workstationScope("/w/remote/");
  const requests = [];
  const pending = new Map();
  let original;
  let committed = false;
  const client = {
    workstation,
    beginWrite: () => () => {},
    getBindingError: () => null,
    savePending: command => pending.set(command.key, command),
    removePending: key => pending.delete(key),
    findPending: key => pending.get(key),
    pendingCommands: () => [...pending.values()],
    async api(path, options, instanceId) {
      requests.push({ path, options, instanceId });
      if (options.method === "POST") {
        committed = true;
        throw new Error("连接中断");
      }
      if (committed) return { taskId, lifecycle: "archived" };
      throw Object.assign(new Error("未找到原回执"), {
        status: 404, errorCode: "COMMAND_RECEIPT_MISSING", fromApi: true,
      });
    },
  };

  await assert.rejects(changeOverviewTaskLifecycle(client, workstationUuid, taskId, "archive"), error => {
    original = error.command;
    return error.cause?.message === "连接中断" && Boolean(original);
  });
  assert.equal(original.key, requests[0].options.headers["Idempotency-Key"]);
  pending.clear();
  const receipt = await changeOverviewTaskLifecycle(client, workstationUuid, taskId, "archive", original);
  assert.deepEqual(receipt, { taskId, lifecycle: "archived" });
  assert.equal(requests[1].path, `/api/workstations/${workstationUuid}/api/commands/${original.key}`);
  assert.equal(requests[1].instanceId, "remote");
  assert.equal(requests[1].options.headers["X-Windrose-Expected-Workstation"], workstationUuid);

  committed = false;
  await assert.rejects(changeOverviewTaskLifecycle(client, workstationUuid, taskId, "archive", original), /原请求已清理/);
  assert.deepEqual(requests.map(request => request.options.method ?? "GET"), ["POST", "GET", "GET"]);
  assert.equal(pending.size, 0);
});
