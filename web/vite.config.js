import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";
import babel from "@rolldown/plugin-babel";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";

// Include hooks in plain JS/TS as well as components in JSX/TSX.
const workbenchFiles = /\/web\/src\/.*\.[jt]sx?$/;

export function createWorkbenchConfig({
  compiler = process.env.WINDROSE_REACT_COMPILER !== "0",
  compilerLogger,
} = {}) {
  return {
    plugins: [
      tailwindcss(),
      react(),
      ...(compiler ? [babel({
        include: workbenchFiles,
        presets: [reactCompilerPreset({ target: "19", logger: compilerLogger })],
      })] : []),
      {
        name: "windrose:strip-browser-client-directive",
        apply: "build",
        applyToEnvironment: (environment) => environment.name === "client",
        transform: {
          filter: {
            id: /(?:\/node_modules\/(?:lucide-react\/dist\/esm\/(?:Icon|context)\.mjs|@shadcn\/react\/dist\/message-scroller\/index\.js|@base-ui\/(?:react|utils)\/.*\.mjs|streamdown\/dist\/[^/]+\.js)|\/src\/components\/ui\/[^/]+\.tsx)$/,
          },
          handler(code) {
            // The RSC directive is redundant in the browser build. Keep the original line numbers.
            return {
              code: code.replace(/^(["'])use client\1;?$/m, ""),
              map: null,
            };
          },
        },
      },
    ],
  };
}

const hashedAsset = /^assets\/.+-[A-Za-z0-9_-]{8}\.(?:js|css)$/;
const encodings = [
  [".gz", promisify(gzip), {}],
  // Level 11 saves 7% more on the entry but takes over 40 times as long.
  [".br", promisify(brotliCompress), { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }],
];

/** Writes .gz and .br copies next to the hashed scripts and styles for the static route to serve. */
function precompress() {
  let logger;
  return {
    name: "windrose:precompress",
    apply: "build",
    configResolved(config) { logger = config.logger; },
    // Skipped by builds that keep their output in memory.
    async writeBundle({ dir }, bundle) {
      const started = performance.now();
      const files = Object.keys(bundle).filter(name => hashedAsset.test(name));
      await Promise.all(files.map(async name => {
        const source = await readFile(join(dir, name));
        await Promise.all(encodings.map(async ([suffix, compress, options]) =>
          writeFile(join(dir, name + suffix), await compress(source, options))));
      }));
      logger.info(`预压缩 ${files.length} 个文件，用时 ${Math.round(performance.now() - started)} ms`);
    },
  };
}

export default defineConfig(() => {
  const config = createWorkbenchConfig();
  // Benchmarks compare this build with archived ones that have no compressed copies.
  if (process.env.WINDROSE_PRECOMPRESS !== "0") config.plugins.push(precompress());
  return config;
});
