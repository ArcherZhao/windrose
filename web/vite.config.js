import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    {
      name: "windrose:strip-lucide-client-directive",
      apply: "build",
      applyToEnvironment: (environment) => environment.name === "client",
      transform: {
        filter: {
          id: /\/node_modules\/lucide-react\/dist\/esm\/(?:Icon|context)\.mjs$/,
        },
        handler(code) {
          // The RSC directive is redundant in the browser build. Keep the original line numbers.
          return {
            code: code.replace(/^("use strict";\r?\n)?"use client";(?=\r?\n|$)/, "$1"),
            map: null,
          };
        },
      },
    },
  ],
});
