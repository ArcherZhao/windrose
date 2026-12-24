import assert from "node:assert/strict";
import test from "node:test";
import { createWorkspaceClient } from "./workspace-client.js";
import { workstationScope } from "./workstation-scope.js";

test("排队中取消的产物请求不发出，也不占用名额", async t => {
  const requests = [];
  t.mock.method(globalThis, "fetch", (path, options) => new Promise((resolve, reject) => {
    requests.push({ path, resolve });
    options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
  }));
  const client = createWorkspaceClient(workstationScope("/w/test/"), new Map());
  const reply = () => new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
  const running = [1, 2, 3].map(index => client.readArtifact(`/api/a${index}`));
  const cancelled = new AbortController();
  const queued = client.readArtifact("/api/cancelled", { signal: cancelled.signal });
  const last = client.readArtifact("/api/last");
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(requests.length, 3);
  cancelled.abort(new Error("离开"));
  await assert.rejects(queued, /离开/u);
  requests[0].resolve(reply());
  await running[0];
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(requests.map(request => request.path.replace(/^.*\/api\//u, "")), ["a1", "a2", "a3", "last"]);
  for (const request of requests.slice(1)) request.resolve(reply());
  await Promise.all([...running, last]);
});
