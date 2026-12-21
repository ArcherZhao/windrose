import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import babel from "@rolldown/plugin-babel";
import solid from "@solidjs/vite-plugin";
import { createWorkbenchConfig } from "../../web/vite.config.js";

const bench = dirname(fileURLToPath(import.meta.url));
const repo = resolve(bench, "../..");
const web = join(repo, "web");
const source = join(web, "src");
const dist = join(bench, "dist");
const overview = join(source, "workspace-overview.jsx");
const row = join(source, "task-list-row.jsx");

function replaceOne(code, from, to) {
  if (code.split(from).length !== 2) throw new Error("Benchmark source patch mismatch: " + from);
  return code.replace(from, to);
}

function benchmarkSource() {
  return {
    name: "windrose-benchmark-source",
    enforce: "pre",
    transform(code, id) {
      if (id === overview) {
        code = replaceOne(code, 'import "./workspace-overview.css";', "");
        const start = code.indexOf("function TaskCard(");
        const end = code.indexOf("function SearchCard(", start);
        if (start === -1 || end === -1) throw new Error("TaskCard boundary not found");
        let card = code.slice(start, end);
        card = replaceOne(card, "function TaskCard({ workstation", "function TaskCard({ rowKey, day, archiveRow, workstation");
        card = replaceOne(card, '<li className="overview-task">', '<li className="overview-task" data-key={rowKey}>');
        card = replaceOne(card, "<RowTime value={staleAt} currentDay={currentDay}", "<RowTime value={staleAt} currentDay={day}");
        card = replaceOne(card, "<RowTime value={item.updatedAt} currentDay={currentDay}", "<RowTime value={item.updatedAt} currentDay={day}");
        // Preserve the standalone historical benchmark's archive and pin adapter.
        card = replaceOne(card, `canArchive={item.canArchive} busy={archiveBusy} open={archiveOpen}
      onArchive={archiveUuid ? () => onArchive(workstation, item, archiveUuid) : undefined}
      onOpenChange={expanded => onArchiveOpenChange("card", workstation.key, item.taskId, expanded)}`,
          '{...archiveRow("card", workstation, item)}');
        code = code.slice(0, start) + card + code.slice(end);
        return code + "\nexport { TaskCard };\n";
      }
      if (id === row) {
        return replaceOne(code, 'id={pinId} className="quiet"', 'id={pinId} className="quiet pin"');
      }
    },
  };
}

function compilerDiagnostics() {
  const events = [];
  const modules = [];
  const logger = {
    logEvent(filename, event) {
      if (!filename || event.kind === "Timing") return;
      const path = relative(repo, filename);
      if (path.startsWith("..") || path.includes("node_modules/")) return;
      const details = event.detail ?? {};
      events.push({
        path,
        kind: event.kind,
        fnName: event.fnName ?? details.fnName ?? null,
        line: event.fnLoc?.start?.line ?? details.loc?.start?.line ?? null,
        reason: details.reason ?? event.reason ?? event.data?.split("\n")[0].replaceAll(repo + "/", "") ?? null,
        description: details.description ?? null,
        severity: details.severity ?? null,
        memoSlots: event.memoSlots ?? null,
        memoBlocks: event.memoBlocks ?? null,
      });
    },
  };
  // Read transformed modules, with no instrumentation in measured bundles.
  const evidence = {
    name: "windrose-compiler-transform-evidence",
    enforce: "post",
    transform(code, id) {
      const path = relative(repo, id);
      if (path.startsWith("..") || path.includes("node_modules/")) return;
      const runtime = code.includes("react/compiler-runtime");
      if (runtime) {
        modules.push({ path, runtime, cacheCalls: [...code.matchAll(/\b_c\d*\(\d+\)/g)].length });
      }
    },
  };
  return {
    plugins: [babel({ presets: [reactCompilerPreset({ target: "19", logger })] }), evidence],
    events,
    modules,
  };
}

function printBundleMetrics(directory, names) {
  return Promise.all(names.map(async name => {
    const contents = await readFile(join(directory, name));
    return { name, bytes: contents.length, gzip: gzipSync(contents).length };
  }));
}

async function bundleMetrics(directory) {
  const assets = await readdir(join(directory, "assets"));
  return printBundleMetrics(directory, assets.map(name => "assets/" + name).filter(name => /\.(?:js|css)$/.test(name)));
}

// Count invocations only after both JSX and compiler transforms. Putting
// side effects into the original functions could prevent memoization.
function countCalls() {
  return {
    name: "windrose-count-invocations",
    enforce: "post",
    transform(code, id) {
      if (![overview, row, join(bench, "solid.jsx")].includes(id)) return;
      const name = id === row ? "TaskListRow" : "TaskCard";
      const declaration = new RegExp("function " + name + "\\([^)]*\\)\\s*\\{");
      if (!declaration.test(code)) throw Error("Cannot count calls for " + name);
      return code.replace(declaration, "$& globalThis.calls." + name + "++;");
    },
  };
}

await mkdir(dist, { recursive: true });
const reports = {};
const metrics = {};
const args = process.argv.slice(2);
const counting = args.includes("--counts");
const groups = args.includes("--workbench-only") ? [] : ["A", "B", "C"];
for (const group of groups) {
  const diagnostics = group === "B" ? compilerDiagnostics() : null;
  const outDir = join(dist, counting ? "counts" : ".", group);
  const plugins = group === "C" ? [solid()] : [benchmarkSource(), react(), ...(diagnostics?.plugins ?? [])];
  if (counting) plugins.push(countCalls());
  await build({
    configFile: false,
    root: bench,
    publicDir: false,
    base: "./",
    mode: "production",
    plugins,
    resolve: {
      alias: { "bench-ui": join(bench, group === "C" ? "solid.jsx" : "react.jsx") },
      dedupe: ["react", "react-dom", "solid-js", "@solidjs/web"],
    },
    build: { outDir, emptyOutDir: true, manifest: true },
  });
  metrics[group] = await bundleMetrics(outDir);
  if (diagnostics) reports.benchmark = { events: diagnostics.events, modules: diagnostics.modules };
}

// The full workbench is a separate Compiler coverage check, not the measured UI.
if (!counting) {
  if (!args.includes("--benchmark-only")) {
    const workbench = compilerDiagnostics();
    const config = createWorkbenchConfig({ compiler: false });
    await build({
      ...config,
      configFile: false,
      root: web,
      base: "./",
      mode: "production",
      plugins: [...config.plugins, ...workbench.plugins],
      resolve: { dedupe: ["react", "react-dom"] },
      build: { outDir: join(dist, "workbench-B"), emptyOutDir: true, manifest: true },
    });
    reports.workbench = { events: workbench.events, modules: workbench.modules };
  }
  const previousReports = await readFile(join(dist, "compiler.json"), "utf8").then(JSON.parse, () => ({}));
  await writeFile(join(dist, "compiler.json"), JSON.stringify({ ...previousReports, ...reports }, null, 2) + "\n");
  if (groups.length) await writeFile(join(dist, "bundles.json"), JSON.stringify(metrics, null, 2) + "\n");
  console.log("Compiler logs:", relative(repo, join(dist, "compiler.json")));
}
