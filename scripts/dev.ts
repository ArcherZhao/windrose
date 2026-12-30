import { createServer } from "node:http";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import { serviceConfigPath } from "../src/config-path.ts";
import { createApp, loadConfig } from "../src/server/main.ts";
import { serviceLogger } from "../src/server/service-log.ts";
import { verifyProcessReader } from "../src/tools/managed-execution.ts";

await verifyProcessReader();
const root = fileURLToPath(new URL("../web", import.meta.url));
const port = 5173;
const config = loadConfig(serviceConfigPath());
const backendPath = /^(?:\/(?:api|w|pwa)(?:\/|$)|\/(?:index\.html|manifest\.webmanifest|sw\.js)?$)/;
let vite: ViteDevServer;
let isPrivateFile: (filename: string) => Promise<boolean>;

function requestPath(url: string) {
  try {
    return decodeURIComponent(new URL(url, "http://localhost").pathname);
  } catch {
    return undefined;
  }
}

const app = createApp({
  ...config,
  port,
  webRoot: resolve(root, "public"),
  publicOrigin: undefined,
  remotePort: undefined,
}, {
  logger: serviceLogger,
  dev: {
    databasePath: config.databasePath === ":memory:" ? config.databasePath : `${config.databasePath}.dev`,
    indexPath: resolve(root, "index.html"),
    transformIndex: (url, html) => vite.transformIndexHtml(url, html),
    // One HTTP listener preserves the browser Host and Origin for Fastify.
    createServer(handle, checkPrivateFile) {
      isPrivateFile = checkPrivateFile;
      return createServer((request, response) => {
        const pathname = request.url && requestPath(request.url);
        if (!pathname || (request.method !== "GET" && request.method !== "HEAD") || backendPath.test(pathname)) {
          return handle(request, response);
        }
        const filename = pathname.startsWith("/@fs/") ? pathname.slice("/@fs".length) : join(root, pathname);
        void isPrivateFile(filename).then(privateFile => {
          if (privateFile) {
            response.writeHead(404).end();
          } else {
            vite.middlewares(request, response, () => handle(request, response));
          }
        }).catch(error => response.destroy(error));
      });
    },
  },
  onAvailable: () => console.log(`Windrose dev http://127.0.0.1:${port}`),
  onFatal: () => { process.exitCode = 1; },
});

try {
  vite = await createViteServer({
    root,
    appType: "custom",
    publicDir: false, // Fastify owns the PWA routes.
    plugins: [{
      name: "windrose:protect-private-files",
      enforce: "pre",
      async load(id) {
        // Vite can resolve an import to a different file than its request URL.
        const filename = id.split(/[?#]/, 1)[0];
        if (isAbsolute(filename) && await isPrivateFile(filename)) this.error("未找到工作台静态文件");
      },
    }],
    server: {
      middlewareMode: true,
      cors: false,
      ws: { server: app.server },
      fs: { allow: [resolve(root, "src")] },
    },
  });
  app.addHook("preClose", () => vite.close());
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void app.close().catch(error => {
      console.error(error);
      process.exitCode = 1;
    }));
  }
  await app.listen({ host: "127.0.0.1", port });
} catch (error) {
  await app.close();
  throw error;
}
