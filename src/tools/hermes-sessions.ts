import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const hermesPageSize = 50;
// Hermes stores some ACP-created sessions as local, outside its native ACP catalog.
const visibleAcpSessions = `
  WHERE source = 'local' AND created_source = 'acp' AND hidden = 0 AND archived = 0
    AND message_count > 0 AND parent_session_id IS NULL
`;
const recentFirst = " ORDER BY COALESCE(last_activity_at, started_at) DESC, id";

function indexedDirectories(db: DatabaseSync) {
  const indexName = db.prepare(`
    SELECT indexes.name FROM pragma_index_list('sessions') AS indexes
    JOIN pragma_index_xinfo(indexes.name) AS columns
    WHERE indexes.partial = 0 AND columns.seqno = 0 AND columns.name = 'cwd' AND columns.coll = 'BINARY'
    LIMIT 1
  `).get()?.name;
  if (typeof indexName !== "string") return;
  // Seek between distinct paths using the covering index. Apply session visibility to the matched rows.
  const source = `FROM sessions INDEXED BY "${indexName.replaceAll('"', '""')}"`;
  return {
    source,
    directories: `WITH RECURSIVE directories(cwd) AS (
      SELECT min(cwd COLLATE BINARY) ${source}
      UNION ALL
      SELECT (SELECT min(cwd COLLATE BINARY) ${source} WHERE cwd COLLATE BINARY > directories.cwd)
      FROM directories WHERE cwd IS NOT NULL
    )`,
  };
}

export function hermesSessionDatabase(environment: NodeJS.ProcessEnv, args: string[]) {
  // A profile initialized by a launcher or overlay lock may belong to a different database.
  if (args.some(arg => arg === "-p" || arg === "--profile" || arg.startsWith("--profile="))) return;
  const home = environment.HOME || homedir();
  const configured = environment.HERMES_HOME?.trim();
  const profile = configured === "~" ? home : configured?.startsWith("~/") ? join(home, configured.slice(2)) :
    configured || join(home, ".hermes" + (environment.HERMES_DATA_DIR_SUFFIX ?? ""));
  if (!isAbsolute(profile) || profile.includes("$")) return;
  try {
    if (lstatSync(join(profile, "gateway.lock")).isSymbolicLink()) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
  }
  return join(profile, "state.db");
}

export function readHermesSessions(path: string | undefined, key: number | string, matchesDirectory: (cwd: unknown) => boolean) {
  if (!path) return [];
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.function("windrose_directory_matches", { deterministic: true }, value => Number(matchesDirectory(value)));
      const fields = `
        SELECT id AS sessionId, cwd, substr(title, 1, 512) AS title,
          strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(last_activity_at, started_at), 'unixepoch') AS updatedAt
      `;
      const indexed = typeof key === "number" ? indexedDirectories(db) : undefined;
      const rows = typeof key === "string"
        ? db.prepare(fields + " FROM sessions " + visibleAcpSessions + " AND id = ? AND windrose_directory_matches(cwd) = 1").all(key)
        // Evaluate filesystem identity once per distinct stored path before paging matching sessions.
        : db.prepare((indexed?.directories ?? `WITH directories AS MATERIALIZED (
          SELECT DISTINCT cwd COLLATE BINARY AS cwd FROM sessions ${visibleAcpSessions} AND cwd IS NOT NULL
        )`) + fields + (indexed?.source ?? " FROM sessions ") + visibleAcpSessions + ` AND cwd COLLATE BINARY IN (
          SELECT cwd FROM directories WHERE cwd IS NOT NULL AND windrose_directory_matches(cwd) = 1
        )` + recentFirst + " LIMIT ? OFFSET ?").all(hermesPageSize + 1, key);
      return rows as { sessionId: string; cwd: string; title: string | null; updatedAt: string | null }[];
    } finally {
      db.close();
    }
  } catch {
    // An unavailable database or different schema leaves the native ACP catalog intact.
    return [];
  }
}

export function readRecentHermesSessionDirectories(path: string, limit: number) {
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return db.prepare("SELECT id AS sessionId, cwd FROM sessions " + visibleAcpSessions +
        " AND cwd IS NOT NULL" + recentFirst + " LIMIT ?").all(limit);
    } finally {
      db.close();
    }
  } catch {
    // An unavailable database or different schema leaves the native ACP catalog intact.
    return [];
  }
}
