import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "vite";

/** Build the frontend once; every worker serves the same read-only output. */
export default async function globalSetup() {
  const directory = await mkdtemp(join(tmpdir(), "windrose-browser-build-"));
  const remove = () => rm(directory, { recursive: true, force: true });
  try {
    await build({ root: resolve("web"), base: "./", logLevel: "error", build: { outDir: directory } });
  } catch (error) {
    await remove();
    throw error;
  }
  process.env.WINDROSE_BROWSER_BUILD = directory;
  return remove;
}
