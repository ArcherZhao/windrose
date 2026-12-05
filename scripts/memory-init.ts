import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { serviceConfigPath } from "../src/config-path.ts";
import { memoryPath, memoryRootPath, readMemoryFile } from "../src/memory/fs-store.ts";
import { checkProjectIdentity, getProjectIdentity } from "../src/memory/project-key.ts";
import { withScaffoldRoot } from "../src/memory/root-owner.ts";
import { hasMemoryResourceReservation } from "../src/memory/write-intent.ts";
import { acquireProcessLock } from "../src/process-lock.ts";
import { ProjectCatalog } from "../src/server/project-management.ts";
import { loadConfig } from "../src/server/service-config.ts";
import { Store } from "../src/server/store.ts";

function prepareFile(root: string, path: string, content: string, store?: Store) {
  const filename = memoryPath(root, path);
  if (readMemoryFile(root, path)) return;
  if (store && hasMemoryResourceReservation(store.memoryWriteDatabase(), root, [path])) {
    throw new Error("相关记忆文件已有待处理请求");
  }
  mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
  try { writeFileSync(filename, content, { flag: "wx", mode: 0o600 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !readMemoryFile(root, path)) throw error;
  }
}

function run() {
  const args = process.argv.slice(2);
  const { values } = parseArgs({ args: args[0] === "--" ? args.slice(1) : args, options: {
    project: { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log("pnpm run memory:init [-- --project <projectId>]");
    return;
  }
  const config = loadConfig(serviceConfigPath());
  if (config.memory?.readOnly) throw new Error("记忆根为只读");
  const root = memoryRootPath(config.memory!.root);
  if (config.databasePath === ":memory:" && values.project !== undefined) {
    throw new Error("项目脚手架需要持久化的工作机主库");
  }
  let release: (() => void) | undefined;
  let store: Store | undefined;
  try {
    if (config.databasePath !== ":memory:" && (values.project !== undefined ||
        lstatSync(config.databasePath, { throwIfNoEntry: false }))) {
      mkdirSync(dirname(config.databasePath), { recursive: true, mode: 0o700 });
      const current = lstatSync(config.databasePath, { throwIfNoEntry: false });
      const filename = current ? realpathSync(config.databasePath) :
        resolve(realpathSync(dirname(config.databasePath)), basename(config.databasePath));
      const file = lstatSync(filename, { throwIfNoEntry: false });
      if (file && (!file.isFile() || file.nlink !== 1)) throw new Error("任务数据库必须是单链接普通文件");
      release = acquireProcessLock(filename + ".service-lock", "请先关闭此数据库的 Windrose 服务再初始化");
      store = new Store(filename, false);
    }
    const workstation = store?.memoryIdentity();
    const project = store && values.project !== undefined
      ? new ProjectCatalog(config.projects, store).requireActive(values.project, true) : undefined;
    const identity = project && workstation ? getProjectIdentity(project, workstation.workstationUuid) : undefined;
    withScaffoldRoot(root, workstation, canonical => {
      const checked = identity && checkProjectIdentity(canonical, identity);
      if (checked && !checked.valid) throw new Error(checked.warning ?? "无法确认项目记忆身份");
      if (checked?.warning) console.warn(checked.warning);
      prepareFile(canonical, "system/USER.md", "# 个人铁律\n\n<!-- 记录每次派发均须遵守的规则。 -->\n", store);
      if (identity) {
        const projectRoot = `projects/${identity.key}`;
        if (!checked?.exists) prepareFile(canonical, `${projectRoot}/project.meta.json`, JSON.stringify(identity.metadata, null, 2) + "\n", store);
        const verified = checkProjectIdentity(canonical, identity);
        if (!verified.exists || !verified.valid) throw new Error(verified.warning ?? "项目记忆元数据未创建");
        prepareFile(canonical, `${projectRoot}/CONVENTIONS.md`, "# 项目公约\n\n<!-- 记录个人项目约束和常用命令。 -->\n", store);
        console.log(`项目记忆：${identity.key}`);
      }
      console.log(`记忆根：${canonical}`);
    });
  } finally {
    try { store?.close(); } finally { release?.(); }
  }
}

try { run(); } catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
