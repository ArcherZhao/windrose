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

export default defineConfig(() => createWorkbenchConfig());
