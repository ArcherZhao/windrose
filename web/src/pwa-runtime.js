let runtime;

export function pwaRuntime() {
  return runtime ??= import(/* @vite-ignore */ new URL("/pwa/entry.mjs", location.origin).href).catch(() => null);
}
