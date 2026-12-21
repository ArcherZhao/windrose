import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer, normalizePath } from "vite";

test("workbench compiles React sources by default, with an opt-out", async () => {
  const root = fileURLToPath(new URL("../web", import.meta.url));
  const cacheDir = await mkdtemp(join(tmpdir(), "windrose-compiler-"));
  const previous = process.env.WINDROSE_REACT_COMPILER;
  try {
    for (const enabled of [true, false]) {
      if (enabled) delete process.env.WINDROSE_REACT_COMPILER;
      else process.env.WINDROSE_REACT_COMPILER = "0";
      const server = await createServer({
        root,
        cacheDir: join(cacheDir, String(enabled)),
        appType: "custom",
        // Only source transforms are under test. Background prebundling can race cache cleanup.
        optimizeDeps: { noDiscovery: true, include: [] },
        server: { middlewareMode: true, watch: null, ws: false },
      });
      try {
        for (const file of [
          "workspace-overview.jsx", "overview-sidebar.jsx", "task-list-row.jsx", "main.jsx",
          "workstation-page.jsx", "result-selection.js", "components/ui/button.tsx",
        ]) {
          const { code } = await server.transformRequest(`/src/${file}`);
          assert.equal(code.includes("compiler-runtime"), enabled, file);
        }
      } finally {
        await server.close();
      }
    }
  } finally {
    if (previous === undefined) delete process.env.WINDROSE_REACT_COMPILER;
    else process.env.WINDROSE_REACT_COMPILER = previous;
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test("production compiles workbench components and hooks without new bailouts", async t => {
  const { build } = await import("vite");
  const { createWorkbenchConfig } = await import("../web/vite.config.js");
  const compiled = new Set();
  const skipped = new Set();
  const components = new Set();
  const withoutRuntime = [];
  const root = fileURLToPath(new URL("../web", import.meta.url));
  const source = normalizePath(join(root, "src")) + "/";
  const config = createWorkbenchConfig({
    compiler: true,
    compilerLogger: {
      logEvent(filename, event) {
        if (event.kind === "Timing") return;
        const file = normalizePath(filename).slice(source.length);
        if (event.kind === "CompileSuccess") {
          compiled.add(`${file}:${event.fnName}`);
          components.add(file);
          return;
        }
        skipped.add(`${file}:${event.fnLoc?.start.line} ${event.detail?.reason ?? event.kind}`);
      },
    },
  });
  await build({
    ...config,
    plugins: [...config.plugins, {
      name: "test:workbench-compiler-coverage",
      enforce: "post",
      transform(code, id) {
        if (id.startsWith(source) && /\.[jt]sx$/.test(id) && !code.includes("react/compiler-runtime")) {
          withoutRuntime.push(id.slice(source.length));
        }
      },
    }],
    configFile: false,
    root,
    base: "./",
    logLevel: "error",
    build: { write: false },
  });
  t.diagnostic(`${compiled.size} compiled functions in ${components.size} modules, ${skipped.size} skipped`);
  // Only the bootstrap and the re-export module have no components.
  assert.deepEqual(withoutRuntime.sort(), ["entry.jsx", "workstation-content.jsx"]);
  assert.deepEqual([...skipped], []);
  for (const [file, name] of [
    ["use-draft.js", "useDraftValue"],
    ["workstation-page.jsx", "WorkstationPage"],
    ["dispatch-form.jsx", "DispatchForm"],
    ["composer-input.jsx", "ComposerInput"],
    ["main.jsx", "Workspace"],
    ["workspace-overview.jsx", "useSnapshots"],
    ["workspace-overview.jsx", "SearchResults"],
    ["workstation-page.jsx", "RecentDeliveries"],
    ["sidebar-task-pins.jsx", "useSidebarTaskPins"],
    ["task-history.jsx", "TaskHistory"],
    ["result-selection.js", "useResultSelection"],
    ["memory-client.js", "useMemoryResource"],
    ["components/ui/button.tsx", "Button"],
    ["dispatch-model-picker.jsx", "ModelPicker"],
    ["instruction-editor.jsx", "InstructionEditor"],
    ["workspace-overview.jsx", "TaskCard"],
    ["workspace-overview.jsx", "WorkspaceOverview"],
    ["task-list-row.jsx", "TaskListRow"],
    ["overview-sidebar.jsx", "OverviewTaskNavigation"],
    ["overview-sidebar.jsx", "OverviewSidebarRow"],
  ]) {
    assert(compiled.has(`${file}:${name}`), name);
  }
});
