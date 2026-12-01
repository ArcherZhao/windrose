import { existsSync } from "node:fs";
import { owner, readPaths, requireManagedProfile, run, status } from "./remote-runtime.ts";

const setupEntry = new URL("./remote-setup.ts", import.meta.url);
const usage = `npm run remote -- status
npm run remote -- run`;

async function main() {
  const [action, ...args] = process.argv.slice(2);
  if (!action || action === "--help") {
    const setupUsage = existsSync(setupEntry) ? (await import("./remote-setup.ts")).setupUsage + "\n" : "";
    console.log(setupUsage + usage);
    return;
  }

  const paths = readPaths();
  if (owner === undefined) throw new Error("请在 macOS、Linux 或 WSL 2 终端运行");
  if (action !== "status") requireManagedProfile(paths);
  if (action === "setup") {
    if (!existsSync(setupEntry)) throw new Error("公开版保留隧道运行与诊断。首次登记请使用私有连接向导");
    await (await import("./remote-setup.ts")).configureRemote(paths, args);
  } else if (action === "status" && !args.length) {
    await status(paths);
  } else if (action === "run" && !args.length) {
    await run(paths);
  } else {
    throw new Error(usage);
  }
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
