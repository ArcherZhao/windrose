import { RequestError } from "../server/request-error.ts";
import { lstatSync, realpathSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { contentHash, memoryPath, readGit, readGitAsync, readMemoryFile, type GitResult } from "./fs-store.ts";
import type { MemoryProject, ProjectIdentity, ProjectMetadata } from "./types.ts";

const sharedKey = /^[a-z0-9._-]{1,64}$/u;
const slug = /^[a-z0-9-]{1,80}$/u;
const uuid4 = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/iu;
const projectMetadataByteLimit = 16 * 1024;

export function validateMemoryKey(input: unknown) {
  if (input === undefined) return;
  if (typeof input !== "string" || !sharedKey.test(input)) {
    throw new Error("project.memoryKey 必须是 1–64 位小写字母、数字、点、下划线或连字符");
  }
  return input;
}

export function isUuid4(value: unknown): value is string {
  return typeof value === "string" && uuid4.test(value);
}

export function isProjectKey(value: string) {
  const parts = value.split("~");
  if (parts[0] === "shared") return parts.length === 2 && sharedKey.test(parts[1]);
  if (parts[0] === "git") return parts.length === 3 && slug.test(parts[1]) && /^[a-f\d]{12}$/u.test(parts[2]);
  if (parts[0] === "local") return parts.length === 3 && isUuid4(parts[1]) && /^[a-f\d]{16}$/u.test(parts[2]);
  return false;
}

function canonicalOrigin(origin: string) {
  const invalid = () => new Error("无法规范化 Git origin 的仓库身份，请配置 project.memoryKey");
  if (/[\s\\\u0000-\u001f\u007f]/u.test(origin)) throw invalid();
  const scp = !origin.includes("://") && /^(?:([^@/:]+)@)?(\[[a-f\d:]+\]|[A-Za-z\d][A-Za-z\d.-]*):([^:]+)$/iu.exec(origin);
  const address = scp ? `ssh://${scp[1] ? `${scp[1]}@` : ""}${scp[2]}/${scp[3]}` : origin;
  let url: URL;
  try { url = new URL(address); } catch { throw invalid(); }
  if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol) || !url.hostname) throw invalid();
  const hostname = url.hostname.toLowerCase().replace(/\.$/u, "");
  if (!/^(?:\[[a-f\d:]+\]|[a-z\d][a-z\d.-]*)$/u.test(hostname)) throw invalid();
  const rawPath = address.match(/^[a-z]+:\/\/[^/?#]+(\/[^?#]*)?/iu)?.[1] ?? "";
  let segments: string[];
  try {
    segments = rawPath.split("/").slice(1).map(part => decodeURIComponent(part));
    if (segments.some(part => part === "." || part === ".." || /[/?#@:%\\\p{Cc}\s]/u.test(part))) throw invalid();
  } catch { throw invalid(); }
  if (!segments.some(Boolean)) throw invalid();
  // GitHub uses the fixed SSH account `git` and the same owner/repository route as HTTPS.
  const githubRepo = hostname === "github.com" && segments.length === 2 &&
    segments.every(segment => /^[a-z\d_.-]+$/iu.test(segment)) && segments[1] !== ".git";
  if (githubRepo && ((url.protocol === "https:" && !url.port) ||
    (url.protocol === "ssh:" && url.username === "git" && !url.password && (!url.port || url.port === "22") &&
      !url.search && !url.hash))) {
    return `${hostname}/${segments.join("/").replace(/\.git$/u, "")}`;
  }
  // Generic SSH users, aliases and relative paths do not identify the same server-side repository.
  // Generic HTTP credentials or query parameters can also select a tenant; require a deliberate key.
  if (url.protocol === "ssh:" || url.username || url.password || url.search) throw invalid();
  const standardPort = url.protocol === "git:" && url.port === "9418";
  const authority = hostname + (url.port && !standardPort ? `:${url.port}` : "");
  // Keep the actual routed HTTP path: its case, encoding and suffix can select different repositories.
  return `${url.protocol}//${authority}${rawPath}`;
}

function gitProjectKey(origin: string) {
  const safeSlug = origin.toLowerCase().replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "").slice(0, 80).replace(/-$/u, "") || "repository";
  const digest = contentHash(`git-origin-effective-v2\0${origin}`);
  return `git~${safeSlug}~${digest.slice(0, 12)}`;
}

export function localProjectIdentity(projectId: string, workstationUuid: string, assistant = false): ProjectIdentity {
  if (!isUuid4(workstationUuid)) throw new Error("工作机身份无效");
  // 0xff cannot occur in a UTF-8 encoded ordinary project ID.
  const seed = assistant ? Buffer.concat([Buffer.from([0xff]), Buffer.from(projectId)]) : projectId;
  return { key: `local~${workstationUuid.toLowerCase()}~${contentHash(seed).slice(0, 16)}`,
    metadata: { kind: "local", workstationUuid: workstationUuid.toLowerCase(), projectId } };
}

const originQuery = ["remote", "get-url", "--all", "origin"];

/** Everything decided without Git. A `cwd` result still needs the effective origin of that repository root. */
function resolveWithoutGit(project: MemoryProject, workstationUuid: string): { identity: ProjectIdentity } | { cwd: string } {
  if (project.kind === "assistant") return { identity: localProjectIdentity(project.id, workstationUuid, true) };
  const memoryKey = validateMemoryKey(project.memoryKey);
  if (memoryKey) return { identity: { key: `shared~${memoryKey}`, metadata: { kind: "shared", memoryKey } } };
  const cwd = realpathSync.native(project.cwd);
  // A subdirectory registered as an independent project must not inherit its parent's origin.
  if (!lstatSync(join(cwd, ".git"), { throwIfNoEntry: false })) return { identity: localProjectIdentity(project.id, workstationUuid) };
  // Git splits the ceiling list on this character. A split entry would let it reach a parent repository.
  if (dirname(cwd).includes(delimiter)) throw new Error(`项目路径含“${delimiter}”，无法确认 Git 项目身份，请配置 project.memoryKey`);
  return { cwd };
}

function identityFromOrigin(result: GitResult, projectId: string, workstationUuid: string): ProjectIdentity {
  if (result.status === 0 && !result.error) {
    if (!/^[^\r\n]+\r?\n$/u.test(result.stdout)) throw new Error("Git origin 不唯一，请配置 project.memoryKey");
    const canonical = canonicalOrigin(result.stdout.replace(/\r?\n$/u, ""));
    return { key: gitProjectKey(canonical), metadata: { kind: "git", canonicalOriginUrl: canonical } };
  }
  if (result.error || result.status !== 2 || result.stderr.trim() !== "error: No such remote 'origin'") {
    throw new Error("无法确认 Git origin 的有效地址，请配置 project.memoryKey");
  }
  return localProjectIdentity(projectId, workstationUuid);
}

export function getProjectIdentity(project: MemoryProject, workstationUuid: string): ProjectIdentity {
  const resolved = resolveWithoutGit(project, workstationUuid);
  if ("identity" in resolved) return resolved.identity;
  return identityFromOrigin(readGit(resolved.cwd, originQuery, dirname(resolved.cwd)), project.id, workstationUuid);
}

/** Dispatches and the memory change list use this so a slow repository cannot stall the service. */
export async function readProjectIdentity(project: MemoryProject, workstationUuid: string): Promise<ProjectIdentity> {
  const resolved = resolveWithoutGit(project, workstationUuid);
  if ("identity" in resolved) return resolved.identity;
  return identityFromOrigin(await readGitAsync(resolved.cwd, originQuery, dirname(resolved.cwd)), project.id, workstationUuid);
}

export function matchingProjectMetadata(content: string, expected: ProjectMetadata) {
  if (Buffer.byteLength(content) > projectMetadataByteLimit) return false;
  const actual: unknown = JSON.parse(content);
  if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;
  const fields = actual as Record<string, unknown>;
  return Object.keys(fields).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, value]) => fields[key] === value);
}

// With retryUnavailable, a transient read failure throws instead of making the project look foreign.
export function checkProjectIdentity(root: string, identity: ProjectIdentity, retryUnavailable = false) {
  if (!isProjectKey(identity.key)) throw new Error("记忆项目键无效");
  const path = `projects/${identity.key}`;
  try {
    const directory = lstatSync(memoryPath(root, path), { throwIfNoEntry: false });
    if (!directory) return { exists: false, valid: true };
    if (directory.isDirectory()) {
      const file = readMemoryFile(root, path + "/project.meta.json", projectMetadataByteLimit);
      if (!file && retryUnavailable) throw new Error("项目元数据暂缺");
      if (file && matchingProjectMetadata(file.content, identity.metadata)) {
        return { exists: true, valid: true, metadataEtag: file.etag };
      }
    }
  } catch {
    if (retryUnavailable) throw new RequestError(503, "项目记忆身份暂时无法核对，请稍后重试", "MEMORY_PROJECT_UNAVAILABLE");
    // A project with malformed or unsafe metadata cannot supply project-scoped content.
  }
  return { exists: true, valid: false,
    warning: `项目记忆身份冲突：${identity.key} 的 project.meta.json 缺失、无效或与项目身份不符` };
}
