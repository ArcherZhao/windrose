import { existsSync } from "node:fs";
import { owner, readPaths, requireManagedProfile, run, status, validPort } from "./remote-runtime.ts";
import { readPaPrivateEnvironment } from "./standalone-pa-environment.ts";

const setupEntry = new URL("./remote-setup.ts", import.meta.url);
/** The private setup wizard is absent from the public repository. */
const loadSetup = (): Promise<{
  setupUsage: string; configureRemote(paths: ReturnType<typeof readPaths>, args: string[]): Promise<void>;
}> => import(setupEntry.href);
const usage = `pnpm run remote status
pnpm run remote run
pnpm --silent remote prepare [--remote-port <端口>]
pnpm --silent remote import [--remote-port <端口>]    # 从标准输入读取管理员登记配置`;

function enrollmentPort(args: string[]) {
  if (args.length === 0) return;
  const port = Number(args[1]);
  if (args.length !== 2 || args[0] !== "--remote-port" || !/^\d+$/.test(args[1]) || !validPort(port)) {
    throw new Error(usage);
  }
  return port;
}

async function main() {
  const [action, ...args] = process.argv.slice(2);
  if (!action || action === "--help") {
    const setupUsage = existsSync(setupEntry) ? (await loadSetup()).setupUsage + "\n" : "";
    console.log(setupUsage + usage);
    return;
  }

  const paths = readPaths();
  // The standalone pairing CLI does not pass through createApp.
  readPaPrivateEnvironment(paths.config);
  if (owner === undefined) throw new Error("请在 macOS、Linux 或 WSL 2 终端运行");
  if (action !== "status") requireManagedProfile(paths);
  if (action === "setup") {
    if (!existsSync(setupEntry)) throw new Error("公开版保留隧道运行与诊断。首次登记请使用私有连接向导");
    await (await loadSetup()).configureRemote(paths, args);
  } else if (action === "prepare") {
    const port = enrollmentPort(args);
    const { prepareEnrollment } = await import("./remote-enrollment.ts");
    console.log(JSON.stringify(await prepareEnrollment(paths, port)));
  } else if (action === "import") {
    const port = enrollmentPort(args);
    const { importEnrollment } = await import("./remote-enrollment.ts");
    console.log(JSON.stringify(await importEnrollment(paths, process.stdin, port)));
  } else if (action === "status" && !args.length) {
    await status(paths);
  } else if (action === "run" && (!args.length || args.length === 2 && args[0] === "--pairing-id" && /^[a-f\d]{32}$/.test(args[1]))) {
    await run(paths, args[1]);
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
