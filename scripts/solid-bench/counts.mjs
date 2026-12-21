import { chromium } from "@playwright/test";
import { writeFileSync } from "node:fs";
import assert from "node:assert/strict";

const browser = await chromium.launch();
const results = {};
try {
  for (const group of ["A", "B", "C"]) {
    for (const reuse of [0,1]) {
      const page = await browser.newPage({ timezoneId: "Asia/Shanghai", locale: "zh-CN" });
      await page.addInitScript(() => { globalThis.calls = { TaskCard: 0, TaskListRow: 0 }; });
      await page.route("http://bench.test/**", route => {
        const path = new URL(route.request().url()).pathname;
        if (!/^\/(?:index\.html|assets\/[\w.-]+\.(css|js))$/.test(path)) return route.abort();
        return route.fulfill({ path: "dist/counts/" + group + path });
      });
      await page.goto("http://bench.test/index.html?reuse=" + reuse);
      const records = await page.evaluate(async () => {
        const records = { initial: { ...calls } };
        for (const mode of ["none","one","all"]) {
          calls.TaskCard = calls.TaskListRow = 0;
          bench.apply(mode);
          bench.check();
          records[mode] = { ...calls };
          await bench.frame();
        }
        return records;
      });
      assert.equal(records.initial.TaskCard,100);
      if (group !== "C") assert.equal(records.initial.TaskListRow,100);
      results[group+reuse] = records;
      await page.close();
    }
  }
  console.log(results);
  writeFileSync("dist/results/calls.json", JSON.stringify(results) + "\n");
} finally {
  await browser.close();
}
