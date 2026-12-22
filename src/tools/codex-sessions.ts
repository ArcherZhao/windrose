import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// The bundled Codex opens a fixed state DB version. A newer file can come from another Codex install sharing CODEX_HOME.
// Update this together with the codex-acp adapter; a missing file falls back to session/list.
const codexStateDatabase = "state_5.sqlite";
// Mirrors codex-acp's listSessions sourceKinds filter and Codex's thread/list visibility (non-empty, not attached).
const visibleCodexThreads = `
  WHERE id = ? AND archived = 0 AND preview <> '' AND attached_thread_parent_id IS NULL
    AND source IN ('cli', 'vscode', 'appServer', 'app_server', 'unknown')
`;

export function codexSessionDatabase(environment: NodeJS.ProcessEnv) {
  // Custom provider or startup config can narrow thread/list beyond the default local catalog.
  if (environment.MODEL_PROVIDER?.trim() || environment.CODEX_CONFIG?.trim()) return;
  // A relocated SQLite home leaves any state DB under CODEX_HOME stale. `sqlite_home` in config.toml is not detected.
  // Codex's handling of an empty value is unverified, so any value falls back.
  if (environment.CODEX_SQLITE_HOME !== undefined) return;
  // codex-acp launches CODEX_PATH instead of the bundled Codex when set; that binary may use another state DB version.
  // codex-acp checks truthiness, so an empty value still runs the bundled Codex.
  if (environment.CODEX_PATH) return;
  const configured = environment.CODEX_HOME;
  let codexHome: string;
  if (configured !== undefined && configured.length > 0) {
    // Codex itself does not tilde-expand or trim CODEX_HOME; fall back to session/list on non-canonical values.
    if (configured !== configured.trim() || !isAbsolute(configured) || configured.includes("$")) return;
    codexHome = configured;
  } else {
    const home = environment.HOME || homedir();
    if (!isAbsolute(home) || home.includes("$")) return;
    codexHome = join(home, ".codex");
  }
  return join(codexHome, codexStateDatabase);
}

export function hasCodexSession(path: string | undefined, sessionId: string, matchesDirectory: (cwd: unknown) => boolean) {
  if (!path) return false;
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const row = db.prepare(`SELECT cwd FROM threads ${visibleCodexThreads} LIMIT 1`).get(sessionId) as { cwd: unknown } | undefined;
      return !!row && matchesDirectory(row.cwd);
    } finally {
      db.close();
    }
  } catch {
    // A missing database or different schema leaves the native ACP catalog intact.
    return false;
  }
}
