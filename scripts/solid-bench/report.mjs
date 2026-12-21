import { existsSync, readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { gzipSync, gunzipSync } from "node:zlib";

const read = name => JSON.parse(readFileSync("dist/" + name + ".json", "utf8"));
const variants = ["A0","B0","C0","A1","B1","C1"];
const devices = ["desktop", "touch"];
const rounds = [0, 1, 2];
const rows = [30, 100, 300];
const modes = ["none", "one", "all"];
const quantile = (a, p) => {
  assert(a.length && a.every(Number.isFinite));
  return [...a].sort((x, y) => x-y)[Math.ceil(a.length * p) - 1];
};
const format = n => n.toFixed(2);
const median = a => quantile(a, 0.5);
const p95 = a => quantile(a, 0.95);
const pair = a => [median(a), p95(a)].map(format).join(" / ");
const range = a => [Math.min(...a), Math.max(...a)].map(format).join("–");

function collect() {
  const results = {};
  for (const device of devices) {
    results[device] = {};
    for (const variant of variants) {
      const name = device + "-" + variant;
      const checks = read("results/checks-" + name);
      const runs = rounds.map(r => {
        const label = name + "-" + r;
        return { ...read("results/interaction-" + label), micro: read("results/micro-" + label) };
      });
      results[device][variant] = { checks, runs };
    }
  }
  const coldStarts = Object.fromEntries(devices.map(d => [d, read("results/cold-" + d)]));
  const paired = Object.fromEntries(devices.map(d => [d, read("results/paired-" + d)]));
  const focus = Object.fromEntries(devices.map(d => [d, existsSync("dist/results/focus-" + d + ".json")
    ? read("results/focus-" + d) : null]));
  return { focus, paired, coldStarts, calls: read("results/calls"), host: read("results/host"), bundles: read("bundles"), compiler: read("compiler"), results };
}

const file = process.argv[2];
const report = file ? JSON.parse(gunzipSync(readFileSync(file))) : collect();
for (const device of devices) {
  const group = report.results[device];
  if (report.focus[device]) {
    for (const [variant, entries] of Object.entries(report.focus[device])) {
      assert.equal(entries.length,5);
      console.log(variant,"focus after 3 frames",entries.filter(e=>e.restored).length,"after retry",entries.filter(e=>e.final).length);
    }
  }
  for (const [variant, samples] of Object.entries(report.coldStarts[device])) {
    assert.equal(samples.length, 9);
    console.log("cold",variant,"mounted", format(median(samples.map(s=>s.mounted))),
      "FCP", median(samples.map(s=>s.fcp)), "FCP range",range(samples.map(s=>s.fcp)));
  }
  console.log("\n" + device, variants.join(" | "));
  for (const v of variants) {
    assert.deepEqual(group[v].checks.map(c=>c.touched), [0, 1, 100]);
    for (const run of group[v].runs) {
      assert.equal(run.data.length, 100);
      assert.equal(new Set(run.data.map(d => d.frameId)).size, 100);
      for (const entry of run.data) assert(entry.ms >= entry.ready && entry.ready >= 0);
      for (const n of rows) for (const mode of modes) assert.equal(run.micro[n][mode].length,15);
      const assets = report.bundles[v[0]];
      for (const asset of assets) assert(run.cold.transfer.some(([path, body]) =>
        path === "/" + v[0] + "/" + asset.name && body === asset.gzip));
    }
  }
  for (const type of ["input","menu"]) {
    const latency = {};
    for (const v of variants) {
      const lists = group[v].runs.map(run => run.data.filter(e => e.id.startsWith(type)));
      for (const list of lists) {
        assert.deepEqual(list.map(e=>e.id), Array.from({length:50}, (_,i)=>type+i));
      }
      const data = lists.flat();
      const times = data.map(e => e.ms);
      latency[v] = p95(times);
      const cost = ["script","layout","paint"].map(k=>format(median(data.map(e => e[k]))));
      console.log(type, v, pair(times), "rounds", lists.map(a=>format(p95(a.map(e=>e.ms)))).join("/"),
        "script/style+layout/paint", cost.join("/"), "drops", data.reduce((sum,e)=>sum+e.dropped,0),
        "max", format(Math.max(...times)), "EventTiming matches", data.filter(e=>e.ms === e.eventMs).length);
    }
    const blocks = report.paired[device];
    assert.equal(blocks.length, 6);
    for (const v of ["B1", "C1"]) {
      const samples = blocks.map(block => block[v].filter(e => e.id.startsWith(type)).map(e => e.ms));
      assert(samples.every(s => s.length === 10));
      console.log("paired", type, v, pair(samples.flat()), "block P95", samples.map(s => format(p95(s))).join("/"));
    }
    const delta = latency.B1 - latency.C1;
    console.log(type, "B1 minus C1", format(delta), format(delta/latency.B1*100)+"%");
  }
  for (const n of rows) for (const mode of modes) {
    const numbers = variants.map(v => median(group[v].runs.flatMap(r=>r.micro[n][mode])));
    console.log(n,mode,numbers.map(format).join(" | "), "B1 vs A1",format((1-numbers[4]/numbers[3])*100)+"%");
  }
  for (const v of variants) {
    const cold = group[v].runs.map(run => run.cold);
    const fcp = cold.map(c => c.fcp).filter(Number.isFinite);
    console.log(v, "mount", format(median(cold.map(c=>c.mount))), "FCP", fcp.length ? median(fcp) : "-",
      "n", fcp.length, "mount range", range(cold.map(c=>c.mount)),
      "bytes", cold[0].transfer.reduce((sum,entry)=>sum+entry[1],0));
  }
}
if (!file) writeFileSync("dist/samples.json.gz", gzipSync(JSON.stringify(report), {level:9}));
