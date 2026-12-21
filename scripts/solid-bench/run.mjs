import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { cpus } from "node:os";
import { record, extract } from "./trace.mjs";

const mode = process.argv[2] || "all";
assert(["pilot","checks","micro","interactions","cold","paired","focus","all"].includes(mode));
const pilot = mode === "pilot";
const out = pilot ? "dist/pilot" : "dist/results";
mkdirSync(out, { recursive: true });
const save = (name, data) => writeFileSync(out + "/" + name + ".json", JSON.stringify(data) + "\n");
const assets = new Map();
const server = createServer((req, res) => {
  const path = req.url.split("?")[0];
  if (!/^\/[ABC]\/(index\.html|assets\/[\w.-]+\.(css|js))$/.test(path)) return res.writeHead(404).end();
  if (!assets.has(path)) assets.set(path, gzipSync(readFileSync("dist" + path)));
  res.writeHead(200, {
    "Content-Type": path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "text/html",
    "Content-Encoding": "gzip", "Cache-Control": "no-store",
  }).end(assets.get(path));
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const browser = await chromium.launch({ headless: true });
const base = "http://127.0.0.1:" + server.address().port;
const frames = (page, n = 1) => page.evaluate(async n => { while (n--) await bench.frame(); }, n);
const errors = [];
const devices = {
  desktop: { viewport: { width: 1440, height: 900 } },
  touch: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
};
async function load(device, variant, n = 100) {
  const p = await browser.newPage({ ...devices[device], locale: "zh-CN", timezoneId: "Asia/Shanghai" });
  p.on("pageerror", e => { errors.push(e.message); console.error(e); });
  p.setDefaultTimeout(4000);
  await p.goto(base + "/" + variant[0] + "/index.html?reuse=" + variant[1] + "&n=" + n);
  await frames(p, 2);
  assert.equal((await p.evaluate(() => bench.check())).count, n);
  return p;
}
async function functional(p, device, focusLog) {
  const run = mode => p.evaluate(mode => { bench.apply(mode); return bench.check(); }, mode);
  const initial = await run("reset");
  assert.notEqual((await run("next-day")).time, initial.time);
  assert.notEqual((await run("next-year")).time, initial.time);
  await run("reset");
  for (const m of ["reorder", "stale", "offline", "recover", "out-of-order", "deny", "allow", "nested", "delete-field"]) {
    const state = await run(m);
    assert.equal(state.count, ["offline", "deny"].includes(m) ? 50 : 100, m);
  }
  await run("reset");
  const li = p.locator("li.overview-task");
  for (const m of ["busy", "permission"]) {
    await run(m);
    assert(await li.first().locator(".task-list-row-actions button").last().isDisabled());
    await run(m);
  }
  const filter = p.locator("#filter");
  await filter.fill("0001");
  await frames(p, 2);
  assert.equal(await li.count(), 1);
  await filter.fill("");
  await frames(p, 2);
  const key = await li.nth(1).getAttribute("data-key");
  await li.nth(1).locator(".pin").click();
  await frames(p, 2);
  assert.equal((await p.evaluate(() => bench.check())).first, key);
  await li.first().locator("a").click();
  assert.equal((await p.evaluate(() => bench.check())).opened, key);
  const trigger = li.first().locator(".task-list-row-menu");
  await trigger.focus();
  await p.keyboard.press("Enter");
  await p.getByRole("menuitem").last().waitFor();
  await p.keyboard.press("ArrowDown");
  await p.keyboard.press("Escape");
  await frames(p, 3);
  await p.getByRole("menu").waitFor({state: "hidden"});
  const restored = await trigger.evaluate(el => el === document.activeElement);
  if (focusLog) {
    const target = await p.evaluate(() => document.activeElement.tagName);
    if (!restored) await p.waitForTimeout(1000);
    focusLog.push({restored, target, final: await trigger.evaluate(el => el === document.activeElement)});
  }
  if (!restored) {
    const target = await p.evaluate(() => document.activeElement.tagName);
    console.warn("Focus did not return to trigger", device, p.url(), target);
    // Keep the failure in a separate artifact. This cell cannot support
    // a feature-equivalent menu comparison even if all timings complete.
    save("focus-failure-" + device + "-" + new URL(p.url()).pathname.split("/")[1] + new URL(p.url()).searchParams.get("reuse"), {target});
  }
  if (device === "touch") await trigger.tap();
  else await trigger.click();
  await p.getByRole("menuitem", { name: "归档", exact: true }).click();
  await frames(p, 3);
  const state = await p.evaluate(() => bench.check());
  assert.equal(state.count, 99);
  assert.equal(state.first, initial.first);
  await run("reset");
  return p.evaluate(() => bench.diagnose());
}
async function interact(p, device, count) {
  const box = await p.locator(".task-list-row-menu").first().boundingBox();
  const x = box.x + box.width/2, y = box.y + box.height/2;
  const action = async (type, i) => {
    await p.evaluate(id => bench.arm(id), type + i);
    if (type === "input") await p.keyboard.press("t");
    else if (device === "touch") await p.touchscreen.tap(x,y);
    else await p.mouse.click(x,y);
    await p.evaluate(() => bench.finish());
    await p.keyboard.press(type === "input" ? "Backspace" : "Escape");
    await frames(p, 1);
  };
  for (let i = 0; i < (pilot ? 1 : 4); i++) {
    await action("input", -1);
    await action("menu", -1);
  }
  const stop = await record(p);
  for (let i = 0; i < count; i++) {
    await action("input", i);
    await action("menu", i);
  }
  await frames(p, 3);
  const events = await stop();
  try {
    return extract(events, count);
  } catch (error) {
    save("failed-trace", events);
    throw error;
  }
}
const start = Date.now();
const variants = ["A0","B1","C0","A1","B0","C1"];
try {
  const host = { cpu: cpus()[0].model, node: process.version, chromium: browser.version(), devices };
  const p = await browser.newPage();
  host.raf = await p.evaluate(async () => {
    const times = [];
    for (let i = 0; i < 21; i++) times.push(await new Promise(requestAnimationFrame));
    return times.slice(1).map((t,i) => t-times[i]);
  });
  await p.close();
  if (process.env.RESUME !== "1" && !["paired", "cold", "focus"].includes(mode)) save("host",host);
  for (const device of Object.keys(devices)) {
    if (process.env.DEVICE && device !== process.env.DEVICE) continue;
    if (mode === "focus") {
      const logs = { A1: [], B1: [], C1: [] };
      for (let i = 0; i < 5; i++) {
        for (const v of Object.keys(logs)) {
          const page = await load(device, v);
          await functional(page, device, logs[v]);
          await page.close();
        }
      }
      assert.deepEqual(errors, []);
      save("focus-"+device, logs);
      console.log(device, logs);
      continue;
    }
    if (mode === "paired") {
      // Shorter alternating blocks check sensitivity to drift across long runs.
      const pairs = [];
      for (let i = 0; i < 6; i++) {
        const block = {};
        for (const variant of (i % 2 ? ["C1","B1"] : ["B1","C1"])) {
          const page = await load(device, variant);
          block[variant] = await interact(page, device, 10);
          await page.close();
        }
        pairs.push(block);
        console.log(device, "paired block", i + 1);
      }
      assert.deepEqual(errors, []);
      save("paired-" + device, pairs);
      continue;
    }
    if (mode === "cold") {
      const cold = { A1: [], B1: [], C1: [] };
      const groups = Object.keys(cold);
      for (let i = 0; i < 9; i++) {
        for (const variant of groups) {
          const page = await load(device, variant);
          await page.locator("#filter").focus();
          await page.keyboard.press("1");
          await page.waitForFunction(() => document.querySelectorAll("li.overview-task").length === 20);
          await page.waitForFunction(() => performance.getEntriesByName("first-contentful-paint").length > 0);
          cold[variant].push(await page.evaluate(() => ({
            mounted: performance.getEntriesByName("mounted")[0].startTime,
            fcp: performance.getEntriesByName("first-contentful-paint")[0].startTime,
          })));
          await page.close();
        }
        groups.push(groups.shift());
      }
      assert.deepEqual(errors, []);
      save("cold-" + device, cold);
      console.log(device, "cold checks", groups.length * 9);
      continue;
    }
    for (let r = 0; r < (pilot || mode === "checks" ? 1 : 3); r++) {
      const order = [...variants.slice(2*r), ...variants.slice(0,2*r)];
      for (const v of order) {
        if (process.env.VARIANT && !process.env.VARIANT.includes(v)) continue;
        const label = [device, v, r].join("-");
        if (process.env.RESUME === "1" && mode === "all" &&
            existsSync(out + "/micro-" + label + ".json") && existsSync(out + "/interaction-" + label + ".json")) continue;
        console.log(Math.round((Date.now()-start)/1000), label);
        if (mode !== "micro") {
          const page = await load(device,v);
          const cold = await page.evaluate(() => ({
            mount: performance.getEntriesByName("mounted")[0].startTime,
            fcp: performance.getEntriesByName("first-contentful-paint")[0]?.startTime,
            transfer: [...performance.getEntriesByType("navigation"),...performance.getEntriesByType("resource")]
              .filter(e => !e.name.endsWith("favicon.ico")).map(e => [new URL(e.name).pathname, e.encodedBodySize, e.transferSize]),
          }));
          if (!r && mode !== "interactions") {
            const changes = await functional(page,device);
            console.log("checks", changes.map(x=>x.touched));
            save("checks-"+device+"-"+v, changes);
          }
          if (mode !== "checks") {
            const data = await interact(page,device,pilot ? 3 : 50);
            save("interaction-"+label,{ cold, data });
            console.log("presents",data.length,  pilot ? data.map(e=>e.ms) : "");
          }
          await page.close();
        }
        if (mode === "micro" || mode === "all" || (pilot && device === "desktop")) {
          const micro = {};
          for (const n of (pilot ? [100] : [30,100,300])) {
            const page = await load(device,v,n);
            micro[n] = {};
            for (const m of ["none","one","all"]) {
              micro[n][m] = await page.evaluate(([mode,warm,count,batch]) => bench.micro(mode,warm,count,batch),
                [m, pilot ? 1 : 5, pilot ? 3 : 15, n === 300 ? 1 : 3]);
            }
            await page.close();
          }
          save("micro-"+label,micro);
        }
        assert.deepEqual(errors,[]);
      }
    }
  }
} finally {
  await browser.close();
  server.close();
}
