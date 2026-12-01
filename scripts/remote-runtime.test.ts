import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { forwardTarget, readBinding, tunnelTransport } from "./remote-runtime.ts";

const endpoint = { host: "ssh.example.test", sshPort: 23222, publicOrigin: "https://workstation.example.test" };
const relay = { relayUser: "audit_relay", relayPort: 24580 };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "windrose-bindings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const paths = { dir, config: join(dir, "config.json"), profile: join(dir, "profile.json"),
    binding: join(dir, "connection.json") };
  const write = (values: object) => writeFile(paths.binding, JSON.stringify(values), { mode: 0o600 });
  return { paths, write };
}

test("工作机使用本地绑定的中继用户名和回环端口", async t => {
  const { paths, write } = await fixture(t);
  await write({ ...endpoint, ...relay });
  const binding = await readBinding(paths);
  assert.deepEqual(binding, { ...endpoint, ...relay });
  assert.ok(binding);
  const args = tunnelTransport(binding);
  assert.equal(args[args.indexOf("-l") + 1], "audit_relay");
  assert.equal(args[args.indexOf("-p") + 1], "23222");
  assert.equal(forwardTarget({ ...binding, remotePort: 24211 }), "127.0.0.1:24580:127.0.0.1:24211");
});

test("旧绑定只有私有调用方显式提供两个中继值时才能迁移", async t => {
  const { paths, write } = await fixture(t);
  assert.equal(await readBinding(paths, true, relay), undefined);
  await write(endpoint);
  await assert.rejects(readBinding(paths), /缺少.*relayUser.*relayPort/);
  assert.deepEqual(await readBinding(paths, true, relay), { ...endpoint, ...relay });
  assert.deepEqual(JSON.parse(await readFile(paths.binding, "utf8")), endpoint);
  for (const invalid of [
    { relayUser: "audit_relay" }, { relayPort: 24580 }, { relayUser: "-not-a-user", relayPort: 24580 },
    { relayUser: "audit_relay", relayPort: 65536 }, { relayUser: "audit_relay", relayPort: "24580" },
  ]) {
    await write({ ...endpoint, ...invalid });
    await assert.rejects(readBinding(paths, true, relay), /远程绑定配置无效/);
  }
  await write({ ...endpoint, ...relay });
  assert.deepEqual(await readBinding(paths, true, { relayUser: "other_relay", relayPort: 31201 }),
    { ...endpoint, ...relay });
});
