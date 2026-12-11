import { posix } from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type {} from "@fastify/static";

export const pwaIcons = [
  "icon-192.png", "icon-512.png", "icon-maskable.png", "icon-touch.png",
] as const;

export const pwaScripts = ["entry.mjs", "common.mjs", "retire.mjs"] as const;
export const pwaShareTarget = "/pwa/share-target";

export function pwaManifest(local: boolean) {
  return {
    id: "/",
    start_url: "/",
    scope: "/",
    name: local ? "Windrose 本机" : "Windrose 远端",
    short_name: local ? "Windrose 本机" : "Windrose 远端",
    lang: "zh-CN",
    display: "standalone",
    display_override: ["window-controls-overlay", "standalone"],
    theme_color: "#111113",
    background_color: "#111113",
    icons: [
      { src: "/pwa/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/pwa/icon-512.png", sizes: "512x512", type: "image/png" },
      { src: "/pwa/icon-maskable.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
    shortcuts: local ? [
      { name: "新建任务", url: "/?new" },
      { name: "任务历史", url: "/?history" },
      { name: "工具中心", url: "/?tools" },
    ] : [{ name: "工作机总览", url: "/" }],
    launch_handler: { client_mode: "focus-existing" },
    file_handlers: [{ action: "/?import", accept: { "application/json": [".windrose"] } }],
    share_target: {
      action: pwaShareTarget,
      method: "POST",
      enctype: "multipart/form-data",
      params: {
        title: "title", text: "text", url: "url",
        files: [{ name: "files", accept: ["image/png", "image/jpeg", ".png", ".jpeg", ".jpg"] }],
      },
    },
  };
}

const paths = new Map<string, { source: string; type: string }>([
  ["/sw.js", { source: "sw.mjs", type: "text/javascript; charset=utf-8" }],
  ["/pwa/retire.html", { source: "retire.html", type: "text/html; charset=utf-8" }],
  ...pwaIcons.map(name => ["/pwa/" + name, { source: name, type: "image/png" }] as const),
  ...pwaScripts.map(name => ["/pwa/" + name, { source: name, type: "text/javascript; charset=utf-8" }] as const),
]);

function isPwaRequest(pathname: string) {
  return pathname === "/manifest.webmanifest" || pathname === "/sw.js" ||
    pathname === "/pwa" || pathname.startsWith("/pwa/");
}

export function registerPwa(app: FastifyInstance, webRoot: string | undefined,
  isRemoteRequest: (request: FastifyRequest) => boolean) {
  if (!webRoot) return;
  app.addHook("onSend", async (request, reply, payload) => {
    const pathname = request.url.split("?", 1)[0];
    if (pathname === "/" || pathname === "/index.html") reply.header("Cache-Control", "no-store");
    return payload;
  });
  app.addHook("onRequest", async (request, reply) => {
    const rawPath = request.url.split("?", 1)[0];
    let pathname: string;
    try {
      pathname = posix.normalize(decodeURIComponent(rawPath).replaceAll("\\", "/")).toLowerCase();
    } catch {
      // The router owns malformed request handling.
      return;
    }
    if (!isPwaRequest(pathname)) return;
    reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff");
    if (isRemoteRequest(request) || pathname !== rawPath ||
        !(paths.has(pathname) || pathname === "/manifest.webmanifest" || pathname === pwaShareTarget)) {
      return reply.code(404).send({ error: "未找到 PWA 资源" });
    }
    if (pathname === pwaShareTarget || !["GET", "HEAD"].includes(request.method)) {
      if (pathname !== pwaShareTarget) reply.header("Allow", "GET, HEAD");
      return reply.code(405).send({ error: "请在工作台选择文件或粘贴内容" });
    }
  });
  app.get("/manifest.webmanifest", async (_request, reply) =>
    reply.type("application/manifest+json").send(pwaManifest(true)));
  for (const [pathname, { source, type }] of paths) {
    app.get(pathname, async (_request, reply) =>
      reply.type(type).sendFile("pwa/" + source, { cacheControl: false }));
  }
}
