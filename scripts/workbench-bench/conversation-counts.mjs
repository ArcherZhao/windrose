import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { TraceMap, decodedMappings } from "@jridgewell/trace-mapping";
import { basename, join } from "node:path";

const targets = {
  WorkstationPage: "workstation-page.jsx",
  ComposerInput: "composer-input.jsx",
  DispatchForm: "dispatch-form.jsx",
  Assignment: "conversation-assignment.jsx",
  DispatchMessages: "dispatch-messages.jsx",
};

function declarationPositions(assetRoot) {
  const positions = {};
  for (const name of readdirSync(assetRoot).filter(file => file.endsWith(".js.map"))) {
    const map = JSON.parse(readFileSync(join(assetRoot, name), "utf8"));
    const script = name.slice(0, -4);
    const declarations = new Map();
    for (const [component, file] of Object.entries(targets)) {
      const index = map.sources.findIndex(source => basename(source) === file);
      if (index < 0) continue;
      const lines = map.sourcesContent[index].split("\n");
      const line = lines.findIndex(line => line.includes(`function ${component}(`));
      assert(line >= 0, component);
      declarations.set(index, { component, line });
    }
    if (!declarations.size) continue;
    const codeLines = readFileSync(join(assetRoot, script), "utf8").split("\n");
    let offset = 0;
    decodedMappings(new TraceMap(map)).forEach((segments, generatedLine) => {
      for (const [column, source, original] of segments) {
        const declaration = declarations.get(source);
        if (!declaration || declaration.line !== original) continue;
        const { component } = declaration;
        positions[component] ??= { script, offsets: [] };
        positions[component].offsets.push(offset + column);
      }
      offset += codeLines[generatedLine].length + 1;
    });
  }
  for (const component of Object.keys(targets)) assert(positions[component]?.offsets.length, "Missing declaration mapping: " + component);
  return positions;
}

export async function useConversationCounts(page, assets) {
  const positions = declarationPositions(join(assets, "assets"));
  const client = await page.context().newCDPSession(page);
  await client.send("Profiler.enable");
  await client.send("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
  async function take() {
    return (await client.send("Profiler.takePreciseCoverage")).result;
  }
  const locate = (coverage, position, component) => {
    const script = coverage.find(entry => entry.url.endsWith("/" + position.script));
    assert(script, "Missing script for " + component);
    const ranges = script.functions.map(fn => fn.ranges[0]);
    // Declaration arguments and function name map to the same V8 function.
    const owners = position.offsets.map(offset => ranges.filter(range => range.startOffset <= offset && offset < range.endOffset)
      .sort((a, b) => (a.endOffset - a.startOffset) - (b.endOffset - b.startOffset))[0]);
    const votes = new Map();
    for (const owner of owners.filter(Boolean)) votes.set(owner, (votes.get(owner) ?? 0) + 1);
    const [range] = [...votes].sort((a, b) => b[1] - a[1])[0] ?? [];
    assert(range && range.count > 0 && range.endOffset - range.startOffset > 100, "Missing component range for " + component);
    return range;
  };
  let found;
  // Capture component locations on a separately loaded page before resetting
  // the counters for each interaction.
  async function identify() {
    const initial = await take();
    found = Object.fromEntries(Object.entries(positions).map(([name, pos]) =>
      [name, locate(initial, pos, name)]));
  }
  async function sample(prepare, action, repeat) {
    assert(found);
    let result = Object.fromEntries(Object.keys(found).map(name => [name, 0]));
    for (let i = 0; i < repeat; i++) {
      await prepare();
      await take();
      await action();
      const coverage = await take();
      for (const [name, position] of Object.entries(positions)) {
        const script = coverage.find(entry => entry.url.endsWith("/" + position.script));
        const range = script?.functions.find(fn => fn.ranges[0].startOffset === found[name].startOffset);
        result[name] += range?.ranges[0].count ?? 0;
      }
    }
    return result;
  }
  return { identify, sample, async close() {
    await client.send("Profiler.stopPreciseCoverage");
    await client.detach();
  } };
}
