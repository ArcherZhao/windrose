import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [
    tailwindcss(),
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
});
