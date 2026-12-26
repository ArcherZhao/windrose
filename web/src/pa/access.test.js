import assert from "node:assert/strict";
import test from "node:test";
import { workstationScope } from "../workstation-scope.js";
import { createPaApi, paAccess } from "./access.js";

const workstationUuid = "4401101c-8278-4d7d-b32e-9863e7d93f95";
const targetBinding = "a".repeat(64);
const local = workstationScope("/");
const remote = workstationScope("/w/pc/");
const relay = workstationScope("/w/pc/", { targetBinding, shareOrigin: "https://ecs.example" });

test("本机、远程和中继按工作机声明开放 PA 和项目整理，遗留占用核对仅限本机", () => {
  const bootstrap = { workstationUuid, personalAgent: { enabled: true, organizeProjectIds: ["project"] } };
  for (const workstation of [local, remote, relay]) {
    assert.deepEqual(paAccess(bootstrap, workstation), { canOpen: true, organizeProjectIds: ["project"] });
    assert.deepEqual(paAccess({ workstationUuid }, workstation), { canOpen: false, organizeProjectIds: [] });
    assert.deepEqual(paAccess({ personalAgent: bootstrap.personalAgent }, workstation), { canOpen: false, organizeProjectIds: [] });
    const recovery = { workstationUuid, personalAgent: { enabled: false, recoveryOnly: true, organizeProjectIds: ["project"] } };
    assert.deepEqual(paAccess(recovery, workstation), { canOpen: workstation === local, organizeProjectIds: [] });
  }
});

test("PA 查询、派发确认和整理操作绑定当前工作机，沿用实例与中继请求头", () => {
  for (const workstation of [local, remote, relay]) {
    const api = createPaApi(workstation.apiRequest, workstationUuid);
    const read = api("/api/pa/events?window=1");
    assert.equal(read.path, workstation.homePath + "api/pa/events?window=1");
    assert.equal(new Headers(read.options.headers).get("X-Windrose-Expected-Workstation"), workstationUuid);
    assert.equal(new Headers(read.options.headers).get("X-Windrose-Target-Binding"), workstation.targetBinding);
    for (const path of ["/api/pa/actions/act/decision", "/api/pa/organize/run", "/api/pa/organize/proposals/p/decide"]) {
      const body = JSON.stringify({ decision: "confirm", expectedVersion: "v1" });
      const request = api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body });
      const headers = new Headers(request.options.headers);
      assert.equal(request.path, workstation.homePath + path.slice(1));
      assert.equal(headers.get("X-Windrose-Expected-Workstation"), workstationUuid);
      assert.equal(headers.get("X-Windrose-Instance"), workstation.instanceId);
      assert.equal(headers.get("X-Windrose-Target-Binding"), workstation.targetBinding);
      assert.equal(headers.get("Content-Type"), "application/json");
      assert.equal(request.options.body, body);
    }
  }
});
