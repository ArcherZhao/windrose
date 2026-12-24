import { RequestError } from "../server/request-error.ts";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { contentHash, memoryPath, readGit, readMemoryFile } from "./fs-store.ts";
import type { MemoryProject, ProjectIdentity, ProjectMetadata } from "./types.ts";

const sharedKey = /^[a-z0-9._-]{1,64}$/u;
const slug = /^[a-z0-9-]{1,80}$/u;
const uuid4 = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/iu;
export const projectMetadataByteLimit = 16 * 1024;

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

function originIdentity(origin: string) {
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
    return { canonical: `${hostname}/${segments.join("/").replace(/\.git$/u, "")}` };
  }
  // Generic SSH users, aliases and relative paths do not identify the same server-side repository.
  // Generic HTTP credentials or query parameters can also select a tenant; require a deliberate key.
  if (url.protocol === "ssh:" || url.username || url.password || url.search) throw invalid();
  const standardPort = url.protocol === "git:" && url.port === "9418";
  const authority = hostname + (url.port && !standardPort ? `:${url.port}` : "");
  const oldPath = segments.filter(Boolean).map(encodeURIComponent).join("/").replace(/\.git$/u, "");
  // Use the actual routed HTTP path, retaining distinctions the legacy host/path key dropped.
  return { canonical: `${url.protocol}//${authority}${rawPath}`, legacy: `${authority}/${oldPath}` };
}

export function canonicalOrigin(origin: string) {
  return originIdentity(origin).canonical;
}

function gitProjectKey(origin: string, effective = false) {
  const safeSlug = origin.toLowerCase().replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "").slice(0, 80).replace(/-$/u, "") || "repository";
  const digest = contentHash(effective ? `git-origin-effective-v2\0${origin}` : origin);
  return `git~${safeSlug}~${digest.slice(0, 12)}`;
}

export function isCurrentGitProjectKey(key: string, canonicalOriginUrl: string) {
  return key === gitProjectKey(canonicalOriginUrl, true);
}

export function localProjectIdentity(projectId: string, workstationUuid: string, assistant = false): ProjectIdentity {
  if (!isUuid4(workstationUuid)) throw new Error("工作机身份无效");
  // 0xff cannot occur in a UTF-8 encoded ordinary project ID.
  const seed = assistant ? Buffer.concat([Buffer.from([0xff]), Buffer.from(projectId)]) : projectId;
  return { key: `local~${workstationUuid.toLowerCase()}~${contentHash(seed).slice(0, 16)}`,
    metadata: { kind: "local", workstationUuid: workstationUuid.toLowerCase(), projectId } };
}

export function getProjectIdentity(project: MemoryProject, workstationUuid: string): ProjectIdentity {
  if (project.kind === "assistant") return localProjectIdentity(project.id, workstationUuid, true);
  const memoryKey = validateMemoryKey(project.memoryKey);
  if (memoryKey) return { key: `shared~${memoryKey}`, metadata: { kind: "shared", memoryKey } };
  // A subdirectory registered as an independent project must not inherit its parent's origin.
  const cwd = realpathSync.native(project.cwd);
  const top = readGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0 || top.error) {
    if (top.error || top.status !== 128 || !top.stderr.startsWith("fatal: not a git repository (")) {
      throw new Error("无法确认 Git 项目身份，请配置 project.memoryKey");
    }
    for (let directory = cwd; ; directory = dirname(directory)) {
      if (lstatSync(join(directory, ".git"), { throwIfNoEntry: false })) {
        throw new Error("Git 元数据存在但无法确认项目身份，请配置 project.memoryKey");
      }
      if (dirname(directory) === directory) break;
    }
  } else if (cwd === realpathSync.native(top.stdout.replace(/\r?\n$/u, ""))) {
    const expanded = readGit(cwd, ["remote", "get-url", "--all", "origin"]);
    if (expanded.status === 0 && !expanded.error) {
      if (!/^[^\r\n]+\r?\n$/u.test(expanded.stdout)) throw new Error("Git origin 不唯一，请配置 project.memoryKey");
      const { canonical, legacy } = originIdentity(expanded.stdout.replace(/\r?\n$/u, ""));
      // The stored URL in older versions did not demonstrate the effective Git destination.
      const previous = new Set([canonical, ...(legacy ? [legacy] : [])]);
      const configured = readGit(cwd, ["config", "--null", "--get-all", "remote.origin.url"]);
      if (configured.status === 0 && !configured.error && /^[^\0\r\n]+\0$/u.test(configured.stdout)) {
        try {
          const raw = originIdentity(configured.stdout.slice(0, -1));
          previous.add(raw.canonical);
          if (raw.legacy) previous.add(raw.legacy);
        } catch { /* A persisted older key is never trusted. */ }
      }
      return { key: gitProjectKey(canonical, true), metadata: { kind: "git", canonicalOriginUrl: canonical },
        legacyKeys: [...previous].map(origin => gitProjectKey(origin)) };
    }
    if (expanded.error || expanded.status !== 2 || expanded.stderr.trim() !== "error: No such remote 'origin'") {
      throw new Error("无法确认 Git origin 的有效地址，请配置 project.memoryKey");
    }
  }
  return localProjectIdentity(project.id, workstationUuid);
}

export function matchingProjectMetadata(content: string, expected: ProjectMetadata) {
  if (Buffer.byteLength(content) > projectMetadataByteLimit) return false;
  const actual: unknown = JSON.parse(content);
  if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;
  const fields = actual as Record<string, unknown>;
  return Object.keys(fields).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, value]) => fields[key] === value);
}

// A transient read failure must not advance the trajectory cursor or discard a frozen batch.
export function checkTrajectoryProject(root: string, identity: ProjectIdentity) {
  return checkProjectIdentity(root, identity, true).valid;
}

export function checkProjectIdentity(root: string, identity: ProjectIdentity, retryUnavailable = false) {
  if (!isProjectKey(identity.key)) throw new Error("记忆项目键无效");
  const path = `projects/${identity.key}`;
  try {
    const directory = lstatSync(memoryPath(root, path), { throwIfNoEntry: false });
    if (!directory) {
      const projects = memoryPath(root, "projects");
      const legacy = identity.legacyKeys?.filter(key => isProjectKey(key) && lstatSync(join(projects, key), { throwIfNoEntry: false }));
      return { exists: false, valid: true, ...(legacy?.length ? {
        warning: `已保留归属未确认的旧项目记忆：${legacy.join("、")}。确认归属后再迁移。`,
      } : {}) };
    }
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
