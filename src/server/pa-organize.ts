import type { DatabaseSync } from "node:sqlite";
import type { PaConfig } from "../pa/config.ts";
import { buildOrganizeBatch, requestOrganize, validateOrganize, type OrganizeSuggestion, type OrganizeTask } from "../pa/organize.ts";
import { digest } from "./storage/pa.ts";
import { writeTransaction } from "./storage/sqlite.ts";
import { RequestError } from "./request-error.ts";

const lookback = 14 * 24 * 60 * 60_000;
const failureBackoff = 5 * 60_000;

type Row = { id: string; project_id: string; payload: string; task_versions: string; status: string; created_at: string; decided_at: string | null };
export type OrganizeMove = {
  requestId: string; sourceTaskId: string; merge: boolean; sessionKeys?: string[];
  target: { taskId: string; expectedTaskVersion: string } | { new: { title?: string } }; expectedTaskVersion: string;
};

export function initializePaOrganize(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pa_organize_proposals (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, payload TEXT NOT NULL, task_versions TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'rejected')), created_at TEXT NOT NULL, decided_at TEXT
    );
    CREATE INDEX IF NOT EXISTS pa_organize_proposals_project ON pa_organize_proposals(project_id, status);
    CREATE TABLE IF NOT EXISTS pa_organize_scans (
      project_id TEXT PRIMARY KEY, watermark TEXT NOT NULL, scanned_at TEXT NOT NULL
    );
  `);
}

/**
 * Read-only PA organizing: sends bounded task material of explicitly listed projects to the PA model and records
 * validated suggestions. Nothing moves until the user confirms a suggestion through the regular move command.
 */
export class PaOrganizer {
  private readonly db: DatabaseSync;
  private readonly config: PaConfig;
  private readonly ready: () => boolean;
  private readonly isIdle: () => boolean;
  private readonly candidates: (projectId: string, since: string) => OrganizeTask[];
  private readonly taskState: (taskId: string) => { version: string; title: string | null; objective: string; active: boolean } | undefined;
  private readonly move: (move: OrganizeMove, settle: () => void) => Record<string, unknown>;
  private readonly request: (material: unknown, signal: AbortSignal) => Promise<unknown>;
  private readonly onError: (error: unknown) => void;
  private readonly abort = new AbortController();
  private readonly retryAt = new Map<string, number>();
  private running?: Promise<unknown>;
  private timer?: ReturnType<typeof setInterval>;

  constructor(options: {
    db: DatabaseSync; config: PaConfig; ready: () => boolean; isIdle: () => boolean;
    candidates: PaOrganizer["candidates"]; taskState: PaOrganizer["taskState"]; move: PaOrganizer["move"];
    request?: PaOrganizer["request"]; onError: (error: unknown) => void;
  }) {
    this.db = options.db;
    this.config = options.config;
    this.ready = options.ready;
    this.isIdle = options.isIdle;
    this.candidates = options.candidates;
    this.taskState = options.taskState;
    this.move = options.move;
    this.onError = options.onError;
    this.request = options.request ?? ((material, signal) =>
      requestOrganize(this.config, process.env[this.config.apiKeyEnv], material, signal));
    initializePaOrganize(this.db);
  }

  /** Listed projects while organizing is configured on. Unlisted projects are never sent or shown. */
  private listed() {
    return this.config.enabled && this.config.organize.enabled ? this.config.organize.projectIds : [];
  }

  /** Projects that may be organized now. */
  projectIds() {
    return this.ready() ? this.listed() : [];
  }

  start() {
    if (!this.listed().length || this.timer) return;
    this.timer = setInterval(() => this.wake(), 60_000).unref();
  }

  async close() {
    clearInterval(this.timer);
    this.abort.abort();
    await this.running;
  }

  wake() {
    if (this.running || this.abort.signal.aborted || !this.isIdle()) return;
    const now = Date.now();
    const interval = this.config.organize.intervalMinutes * 60_000;
    const due = this.projectIds().find(id => {
      const scannedAt = Date.parse(this.scan(id)?.scanned_at ?? "");
      return now >= (this.retryAt.get(id) ?? 0) && !(now - scannedAt < interval);
    });
    if (due) void this.run(due).catch(error => this.onError(error));
  }

  /** Manual run from the project menu. Waits for a scan already in progress. */
  async runNow(projectId: string) {
    if (!this.listed().includes(projectId)) {
      throw new RequestError(403, "此项目未开启 PA 整理", "PA_ORGANIZE_DISABLED");
    }
    if (!this.ready()) throw new RequestError(409, "PA 模型未就绪，请检查配置和密钥", "PA_NOT_READY");
    while (this.running) await this.running;
    return this.run(projectId);
  }

  private scan(projectId: string) {
    return this.db.prepare("SELECT watermark, scanned_at FROM pa_organize_scans WHERE project_id = ?").get(projectId) as
      { watermark: string; scanned_at: string } | undefined;
  }

  private run(projectId: string): Promise<{ status: "unchanged" | "empty" | "done"; created: number }> {
    const work = (async () => {
      try {
        const candidates = this.candidates(projectId, new Date(Date.now() - lookback).toISOString());
        const watermark = digest(candidates.map(task => [task.taskId, task.version]).sort());
        const record = (created: number, status: "unchanged" | "empty" | "done") => {
          this.db.prepare(`INSERT INTO pa_organize_scans (project_id, watermark, scanned_at) VALUES (?, ?, ?)
            ON CONFLICT(project_id) DO UPDATE SET watermark = excluded.watermark, scanned_at = excluded.scanned_at`)
            .run(projectId, watermark, new Date().toISOString());
          this.retryAt.delete(projectId);
          return { status, created };
        };
        // No task version changed since the last scan: nothing new to send.
        if (this.scan(projectId)?.watermark === watermark) return record(0, "unchanged");
        const batch = buildOrganizeBatch(candidates);
        if (!batch.sessionCount) return record(0, "empty");
        const response = await this.request(batch.material, this.abort.signal);
        this.abort.signal.throwIfAborted();
        const suggestions = validateOrganize(response, batch);
        const created = writeTransaction(this.db, () => suggestions.filter(item => this.save(projectId, item)).length);
        return record(created, "done");
      } catch (error) {
        this.retryAt.set(projectId, Date.now() + failureBackoff);
        throw error;
      }
    })();
    const tracked: Promise<unknown> = work.catch(() => {}).finally(() => { if (this.running === tracked) this.running = undefined; });
    this.running = tracked;
    return work;
  }

  /** Same suggestion, same ID. A decided suggestion is never written again; an undecided one takes the new versions. */
  private save(projectId: string, suggestion: OrganizeSuggestion) {
    const { reason: _reason, taskVersions, ...action } = suggestion;
    const identity = action.kind === "merge" ? { kind: action.kind, fromTaskId: action.fromTaskId, toTaskId: action.toTaskId }
      : { kind: action.kind, sourceTaskId: action.sourceTaskId, sessionKeys: action.sessionKeys, target: action.target };
    const id = digest([projectId, identity]);
    const result = this.db.prepare(`INSERT INTO pa_organize_proposals (id, project_id, payload, task_versions, status, created_at)
      VALUES (?, ?, ?, ?, 'pending', ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload,
        task_versions = excluded.task_versions, created_at = excluded.created_at
      WHERE pa_organize_proposals.status = 'pending' AND pa_organize_proposals.task_versions <> excluded.task_versions`)
      .run(id, projectId, JSON.stringify(suggestion), JSON.stringify(taskVersions), new Date().toISOString());
    return result.changes > 0;
  }

  private view(row: Row) {
    const payload = JSON.parse(row.payload) as OrganizeSuggestion;
    const versions = JSON.parse(row.task_versions) as Record<string, string>;
    const states = Object.fromEntries(Object.keys(versions).map(id => [id, this.taskState(id)]));
    const expired = row.status === "pending" &&
      Object.entries(versions).some(([id, version]) => !states[id]?.active || states[id]!.version !== version);
    const task = (taskId: string) => ({ taskId, title: states[taskId]?.title ?? states[taskId]?.objective.slice(0, 80) ?? null });
    const base = { id: row.id, projectId: row.project_id, reason: payload.reason, createdAt: row.created_at,
      status: expired ? "expired" : row.status };
    return payload.kind === "merge" ? { ...base, kind: "merge", source: task(payload.fromTaskId), target: task(payload.toTaskId) }
      : { ...base, kind: "move", source: task(payload.sourceTaskId), sessions: payload.sessions,
        target: "taskId" in payload.target ? task(payload.target.taskId) : { new: payload.target.new } };
  }

  /** Undecided suggestions for a project or for every task they involve. */
  list(filter: { projectId?: string; taskId?: string }) {
    const rows = filter.taskId
      ? this.db.prepare(`SELECT * FROM pa_organize_proposals WHERE status = 'pending' AND EXISTS (
          SELECT 1 FROM json_each(task_versions) WHERE key = ?) ORDER BY created_at DESC, rowid DESC`).all(filter.taskId)
      : this.db.prepare(`SELECT * FROM pa_organize_proposals WHERE status = 'pending' AND project_id = ?
          ORDER BY created_at DESC, rowid DESC`).all(filter.projectId ?? "");
    const allowed = new Set(this.listed());
    return (rows as Row[]).filter(row => allowed.has(row.project_id)).map(row => this.view(row));
  }

  decide(id: string, decision: "confirm" | "reject") {
    const row = this.db.prepare("SELECT * FROM pa_organize_proposals WHERE id = ?").get(id) as Row | undefined;
    if (!row || !this.listed().includes(row.project_id)) throw new RequestError(404, "找不到整理建议");
    if (decision === "reject") {
      if (row.status === "confirmed") throw new RequestError(409, "建议已确认执行", "PA_ORGANIZE_DECIDED");
      this.db.prepare("UPDATE pa_organize_proposals SET status = 'rejected', decided_at = coalesce(decided_at, ?) WHERE id = ?")
        .run(new Date().toISOString(), id);
      return { id, status: "rejected" };
    }
    if (row.status === "rejected") throw new RequestError(409, "建议已拒绝", "PA_ORGANIZE_DECIDED");
    if (row.status === "pending" && this.view(row).status === "expired") {
      throw new RequestError(409, "相关任务已有变化，此建议已过期", "PA_ORGANIZE_STALE");
    }
    const payload = JSON.parse(row.payload) as OrganizeSuggestion;
    const versions = JSON.parse(row.task_versions) as Record<string, string>;
    const requestId = `pa-organize:${id}`;
    const move: OrganizeMove = payload.kind === "merge"
      ? { requestId, merge: true, sourceTaskId: payload.fromTaskId, expectedTaskVersion: versions[payload.fromTaskId],
        target: { taskId: payload.toTaskId, expectedTaskVersion: versions[payload.toTaskId] } }
      : { requestId, merge: false, sourceTaskId: payload.sourceTaskId, sessionKeys: payload.sessionKeys,
        expectedTaskVersion: versions[payload.sourceTaskId],
        target: "taskId" in payload.target ? { taskId: payload.target.taskId, expectedTaskVersion: versions[payload.target.taskId] }
          : { new: payload.target.new } };
    // A confirmed suggestion replays the same command receipt. The status changes in the move's transaction.
    const receipt = this.move(move, () => {
      this.db.prepare("UPDATE pa_organize_proposals SET status = 'confirmed', decided_at = ? WHERE id = ? AND status = 'pending'")
        .run(new Date().toISOString(), id);
    });
    return { id, status: "confirmed", receipt };
  }
}
