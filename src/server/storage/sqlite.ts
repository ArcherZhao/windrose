import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { requestDigest } from "../command-digest.ts";
import { activeAssignmentStates } from "../task-history.ts";
import { occupiedAssignmentStates } from "./dispatch-session-sql.ts";

const createProjectRegistrations = `
  CREATE TABLE IF NOT EXISTS project_registrations (
    id TEXT PRIMARY KEY,
    name TEXT,
    cwd TEXT,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
    directory_identity TEXT,
    volume_uuid TEXT,
    additional_directories TEXT,
    CHECK (cwd IS NULL OR name IS NOT NULL)
  );
`;

export function assistantProjectIdOccupied(db: DatabaseSync, projectId: string) {
  return db.prepare(`SELECT 1 FROM project_registrations WHERE id = $id
    UNION ALL SELECT 1 FROM tasks WHERE project_id = $id
    UNION ALL SELECT 1 FROM tool_preferences WHERE project_id = $id
    UNION ALL SELECT 1 FROM recent_composer_settings WHERE project_id = $id
    UNION ALL SELECT 1 FROM input_images WHERE project_id = $id
    LIMIT 1`).get({ $id: projectId }) !== undefined;
}

/** PA tables can be absent until the PA host initializes its records. */
/** `anyLink` also counts task links without an action, which still pin the assignment's task for PA evidence. */
export function paOriginPredicate(db: DatabaseSync, alias: "a", { anyLink = false } = {}) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('pa_actions','pa_task_links')").all()
    .map(row => row.name));
  const terms = [`${alias}.pa_action_id IS NOT NULL`, `${alias}.pa_execution_snapshot IS NOT NULL`];
  if (tables.has("pa_actions")) terms.push(`EXISTS (SELECT 1 FROM pa_actions p WHERE p.assignmentId=${alias}.id)`);
  if (tables.has("pa_task_links")) {
    terms.push(`EXISTS (SELECT 1 FROM pa_task_links l WHERE l.assignmentId=${alias}.id${anyLink ? "" : " AND l.actionId IS NOT NULL"})`);
  }
  return terms.join(" OR ");
}

export function initializeSchema(db: DatabaseSync) {
  // Only the current layout guarantees that every binding names its owner.
  db.exec("PRAGMA busy_timeout = 3000");
  const workspace = db.prepare("PRAGMA table_info(assistant_workspace)").all();
  if (workspace.length && !workspace.some(column => column.name === "project_id" && column.notnull === 1)) {
    throw new Error("不支持旧版个人助理表。请保留原数据库，使用新的 databasePath 新建独立开发库。");
  }
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, objective TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tasks_project_id ON tasks(project_id, id);
    CREATE INDEX IF NOT EXISTS tasks_created_id ON tasks(created_at, id);
    CREATE TABLE IF NOT EXISTS assignments (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
      tool_id TEXT NOT NULL, instruction TEXT NOT NULL, file_reference_input TEXT,
      source_result_id TEXT REFERENCES results(id),
      source_start INTEGER, source_end INTEGER,
      material_text TEXT, material_source_result_id TEXT REFERENCES results(id),
      external_handoff TEXT,
      state TEXT NOT NULL CHECK (state IN (
        'queued', 'starting', 'running', 'succeeded', 'failed', 'needs_check', 'interrupted'
      )),
      error TEXT, pid INTEGER, started_at TEXT, resolution TEXT, cancelled_at TEXT, execution_session_id TEXT,
      client_submitted_at TEXT, prompt_sent_at TEXT,
      acp_version INTEGER, prompt_session_id TEXT, prompt_message_id TEXT, prompt_accepted_at TEXT,
      prompt_rejected_code INTEGER, prompt_rejected_reason TEXT,
      pa_action_id TEXT, pa_execution_snapshot TEXT, settlement_kind TEXT
    );
    CREATE TABLE IF NOT EXISTS results (
      id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL UNIQUE REFERENCES assignments(id),
      text TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS result_message_boundaries (
      result_id TEXT PRIMARY KEY REFERENCES results(id) ON DELETE CASCADE,
      boundaries TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS result_handoff_candidates (
      result_id TEXT PRIMARY KEY REFERENCES results(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS result_handoff_candidates_expiration ON result_handoff_candidates(expires_at);
    CREATE TABLE IF NOT EXISTS assignment_execution_checkpoints (
      assignment_id TEXT PRIMARY KEY REFERENCES assignments(id) ON DELETE CASCADE,
      updated_at TEXT NOT NULL,
      stage TEXT,
      prompt_attempted INTEGER,
      stop_reason TEXT,
      execution_token TEXT,
      launch_pending INTEGER NOT NULL DEFAULT 0,
      root_identity TEXT,
      observed_processes TEXT,
      stop_requested INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS assignments_task ON assignments(task_id);
    CREATE INDEX IF NOT EXISTS assignments_task_active ON assignments(task_id)
      WHERE state IN (${activeAssignmentStates});
    CREATE INDEX IF NOT EXISTS assignments_task_delivered_tool ON assignments(task_id, tool_id)
      WHERE state = 'succeeded';
    CREATE INDEX IF NOT EXISTS assignments_queue ON assignments(state) WHERE state = 'queued';
    CREATE INDEX IF NOT EXISTS assignments_needs_check ON assignments(state) WHERE state = 'needs_check';
    CREATE INDEX IF NOT EXISTS assignments_executing ON assignments(state) WHERE state IN ('starting', 'running');
    CREATE INDEX IF NOT EXISTS assignments_failures ON assignments(state) WHERE state = 'failed';
    CREATE INDEX IF NOT EXISTS assignments_tool ON assignments(tool_id);
    CREATE TABLE IF NOT EXISTS command_receipts (
      actor TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL,
      status INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (actor, request_id)
    );
    CREATE INDEX IF NOT EXISTS unknown_queued_appends
      ON command_receipts(CAST(json_extract(body, '$.assignmentId') AS TEXT))
      WHERE json_extract(body, '$.outcome') = 'unknown' AND json_extract(body, '$.queuedAssignmentId') IS NOT NULL;
    CREATE TABLE IF NOT EXISTS assignment_sessions (
      assignment_id TEXT PRIMARY KEY REFERENCES assignments(id),
      scope TEXT NOT NULL,
      requested_session_id TEXT,
      resume_from_assignment_id TEXT REFERENCES assignments(id),
      fork_from_assignment_id TEXT REFERENCES assignments(id),
      fork_delivered_from_assignment_id TEXT REFERENCES assignments(id),
      steer_workspace TEXT,
      session_id TEXT
    );
    CREATE INDEX IF NOT EXISTS assignment_sessions_lookup ON assignment_sessions(session_id, scope)
      WHERE session_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS session_forks (
      source_assignment_id TEXT PRIMARY KEY REFERENCES assignments(id),
      attempted_assignment_id TEXT NOT NULL REFERENCES assignments(id),
      branch_session_id TEXT
    );
    CREATE TABLE IF NOT EXISTS assignment_options (
      assignment_id TEXT PRIMARY KEY REFERENCES assignments(id),
      model_id TEXT,
      reasoning_effort TEXT,
      timeout_ms INTEGER,
      session_options TEXT,
      composer_settings INTEGER NOT NULL DEFAULT 0,
      collect_diffs INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS assignment_metrics (
      assignment_id TEXT PRIMARY KEY REFERENCES assignments(id),
      finished_at TEXT,
      telemetry TEXT,
      delivery_evidence TEXT,
      process_feedback TEXT,
      process_parts TEXT,
      failure_stage TEXT,
      resume_conflict INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS tool_preferences (
      project_id TEXT NOT NULL,
      tool_id TEXT NOT NULL,
      model_id TEXT,
      reasoning_effort TEXT,
      timeout_ms INTEGER,
      PRIMARY KEY (project_id, tool_id)
    );
    CREATE TABLE IF NOT EXISTS recent_composer_settings (
      project_id TEXT NOT NULL,
      tool_id TEXT NOT NULL,
      settings TEXT NOT NULL,
      PRIMARY KEY (project_id, tool_id)
    );
    ${createProjectRegistrations}
    CREATE TABLE IF NOT EXISTS assistant_workspace (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      cwd TEXT, directory_identity TEXT, volume_uuid TEXT,
      project_id TEXT NOT NULL,
      CHECK ((cwd IS NULL) = (directory_identity IS NULL))
    );
    CREATE TABLE IF NOT EXISTS input_images (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
      name TEXT NOT NULL, mime_type TEXT NOT NULL, byte_length INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, assignment_id TEXT UNIQUE REFERENCES assignments(id)
    );
    CREATE TABLE IF NOT EXISTS input_image_blobs (
      image_id TEXT PRIMARY KEY REFERENCES input_images(id) ON DELETE CASCADE, data BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS input_images_expiration ON input_images(expires_at)
      WHERE assignment_id IS NULL;
  `);
  writeTransaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_consolidate_cursor (
        project_key TEXT PRIMARY KEY,
        last_result_rowid INTEGER NOT NULL DEFAULT 0,
        last_verdict_at TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_changelog (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        actor TEXT NOT NULL,
        project_key TEXT,
        summary TEXT NOT NULL,
        files_json TEXT NOT NULL
      );
    `);
    if (!db.prepare("PRAGMA table_info(assistant_workspace)").all().some(column => column.name === "volume_uuid")) {
      db.exec("ALTER TABLE assistant_workspace ADD COLUMN volume_uuid TEXT");
    }
    const checkpoints = db.prepare("PRAGMA table_info(assignment_execution_checkpoints)").all();
    if (!checkpoints.some(column => column.name === "execution_token")) {
      db.exec("ALTER TABLE assignment_execution_checkpoints ADD COLUMN execution_token TEXT");
    }
    if (!checkpoints.some(column => column.name === "stop_requested")) {
      db.exec("ALTER TABLE assignment_execution_checkpoints ADD COLUMN stop_requested INTEGER NOT NULL DEFAULT 0");
    }
    if (!checkpoints.some(column => column.name === "launch_pending")) {
      db.exec("ALTER TABLE assignment_execution_checkpoints ADD COLUMN launch_pending INTEGER NOT NULL DEFAULT 0");
    }
    if (!checkpoints.some(column => column.name === "root_identity")) {
      db.exec("ALTER TABLE assignment_execution_checkpoints ADD COLUMN root_identity TEXT");
    }
    if (!checkpoints.some(column => column.name === "observed_processes")) {
      db.exec("ALTER TABLE assignment_execution_checkpoints ADD COLUMN observed_processes TEXT");
    }
    const taskColumns = db.prepare("PRAGMA table_info(tasks)").all();
    if (!taskColumns.some(column => column.name === "title")) {
      db.exec("ALTER TABLE tasks ADD COLUMN title TEXT");
    }
    if (!taskColumns.some(column => column.name === "title_revision")) {
      db.exec("ALTER TABLE tasks ADD COLUMN title_revision INTEGER NOT NULL DEFAULT 0");
    }
    if (!taskColumns.some(column => column.name === "lifecycle")) {
      db.exec(`ALTER TABLE tasks ADD COLUMN lifecycle TEXT NOT NULL DEFAULT 'active'
        CHECK (lifecycle IN ('active', 'archived', 'deleted'))`);
    }
    db.exec(`
      DROP TABLE IF EXISTS assignment_review_plans;
      CREATE INDEX IF NOT EXISTS tasks_archived_created_id ON tasks(created_at, id) WHERE lifecycle = 'archived';
      CREATE TABLE IF NOT EXISTS workstation_identity (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        workstation_uuid TEXT NOT NULL, db_uuid TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workstation_evidence_origins (
        workstation_uuid TEXT PRIMARY KEY,
        last_assignment_rowid INTEGER NOT NULL, last_result_rowid INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assignment_contexts (
        assignment_id TEXT PRIMARY KEY REFERENCES assignments(id) ON DELETE CASCADE,
        compiled_prompt TEXT NOT NULL, preview_digest TEXT NOT NULL, manifest TEXT NOT NULL,
        prompt_attempted_at TEXT, delivered_at TEXT, prompt_attempt_order INTEGER,
        project_identity TEXT CHECK (project_identity IS NULL OR json_valid(project_identity))
      );
      CREATE TABLE IF NOT EXISTS assignment_reviews (
        assignment_id TEXT PRIMARY KEY REFERENCES assignments(id) ON DELETE CASCADE,
        source_assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
        source_result_id TEXT NOT NULL REFERENCES results(id) ON DELETE CASCADE,
        evidence_kind TEXT NOT NULL CHECK (evidence_kind IN ('git', 'tool_reported', 'text_only')),
        diff_truncated INTEGER NOT NULL DEFAULT 0 CHECK (diff_truncated IN (0, 1)),
        changed_files TEXT,
        workspace TEXT,
        pre_worktree_fingerprint TEXT,
        post_worktree_fingerprint TEXT,
        worktree_mutated INTEGER NOT NULL DEFAULT 0 CHECK (worktree_mutated IN (0, 1)),
        mutated_paths TEXT,
        parsed_verdict TEXT CHECK (parsed_verdict IS NULL OR parsed_verdict IN ('PASS', 'CONCERNS', 'BLOCK'))
      );
      CREATE INDEX IF NOT EXISTS assignment_reviews_source ON assignment_reviews(source_assignment_id);
      CREATE TABLE IF NOT EXISTS assignment_verdicts (
        assignment_id TEXT PRIMARY KEY REFERENCES assignments(id) ON DELETE CASCADE,
        verdict TEXT NOT NULL CHECK (verdict IN ('accepted', 'revised', 'rejected', 'review_dismissed')),
        reason_tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(reason_tags)),
        note TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS assignment_verdicts_updated ON assignment_verdicts(updated_at DESC);
      CREATE TABLE IF NOT EXISTS result_memory_projects (
        result_id TEXT PRIMARY KEY REFERENCES results(id) ON DELETE CASCADE,
        project_key TEXT NOT NULL, project_metadata TEXT NOT NULL CHECK (json_valid(project_metadata))
      );
      CREATE TABLE IF NOT EXISTS assignment_memory_projects (
        assignment_id TEXT PRIMARY KEY REFERENCES assignments(id) ON DELETE CASCADE,
        project_identity TEXT CHECK (project_identity IS NULL OR json_valid(project_identity))
      );
    `);
    db.prepare("INSERT OR IGNORE INTO workstation_identity VALUES (1, ?, ?)").run(randomUUID(), randomUUID());
    const reviewColumns = db.prepare("PRAGMA table_info(assignment_reviews)").all();
    if (reviewColumns.some(column => column.name === "trigger_kind")) {
      db.exec("ALTER TABLE assignment_reviews DROP COLUMN trigger_kind");
    }
    if (!reviewColumns.some(column => column.name === "workspace")) {
      db.exec("ALTER TABLE assignment_reviews ADD COLUMN workspace TEXT");
    }
    const forkColumns = db.prepare("PRAGMA table_info(session_forks)").all();
    if (!forkColumns.some(column => column.name === "cursor_rejected")) {
      db.exec("ALTER TABLE session_forks ADD COLUMN cursor_rejected INTEGER NOT NULL DEFAULT 0");
    }
    if (!forkColumns.some(column => column.name === "inherited_result_rowid")) {
      db.exec("ALTER TABLE session_forks ADD COLUMN inherited_result_rowid INTEGER");
    }
    if (!forkColumns.some(column => column.name === "inherited_prompt_attempt_order")) {
      db.exec("ALTER TABLE session_forks ADD COLUMN inherited_prompt_attempt_order INTEGER");
    }
    const contextColumns = db.prepare("PRAGMA table_info(assignment_contexts)").all();
    if (!contextColumns.some(column => column.name === "prompt_attempt_order")) {
      db.exec("ALTER TABLE assignment_contexts ADD COLUMN prompt_attempt_order INTEGER");
    }
    if (!contextColumns.some(column => column.name === "project_identity")) {
      db.exec(`ALTER TABLE assignment_contexts ADD COLUMN project_identity TEXT
        CHECK (project_identity IS NULL OR json_valid(project_identity))`);
    }
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS assignment_context_prompt_attempt_order
      ON assignment_contexts (prompt_attempt_order) WHERE prompt_attempt_order IS NOT NULL`);
    // A previous release can record a timestamp without an order after a downgrade.
    db.exec(`
      WITH ordered_attempts AS (
        SELECT assignment_id, (SELECT coalesce(max(prompt_attempt_order), 0) FROM assignment_contexts) +
          row_number() OVER (ORDER BY prompt_attempted_at, rowid) AS attempt_order
        FROM assignment_contexts WHERE prompt_attempted_at IS NOT NULL AND prompt_attempt_order IS NULL
      )
      UPDATE assignment_contexts SET prompt_attempt_order = ordered_attempts.attempt_order
      FROM ordered_attempts WHERE assignment_contexts.assignment_id = ordered_attempts.assignment_id;
    `);
    db.exec(`CREATE TABLE IF NOT EXISTS task_revisions (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL
    )`);
    // Keep the version in the same transaction even for changes from another connection.
    for (const table of ["assignments", "assignment_sessions", "results", "assignment_metrics", "assignment_memory_projects",
      "assignment_reviews", "assignment_verdicts"]) {
      for (const [operation, row] of [["INSERT", "NEW"], ["UPDATE", "NEW"], ["DELETE", "OLD"]]) {
        const task = table === "assignments" ? `${row}.task_id`
          : `(SELECT task_id FROM assignments WHERE id = ${row}.assignment_id)`;
        db.exec(`CREATE TRIGGER IF NOT EXISTS task_revision_${table}_${operation}
          AFTER ${operation} ON ${table}
          BEGIN
            INSERT INTO task_revisions (task_id, revision) SELECT id, 1 FROM tasks WHERE id = ${task}
            ON CONFLICT(task_id) DO UPDATE SET revision = task_revisions.revision + 1;
          END`);
      }
    }
    const metrics = db.prepare("PRAGMA table_info(assignment_metrics)").all();
    if (!metrics.some(column => column.name === "delivery_evidence")) {
      db.exec("ALTER TABLE assignment_metrics ADD COLUMN delivery_evidence TEXT");
    }
    if (!metrics.some(column => column.name === "process_feedback")) {
      db.exec("ALTER TABLE assignment_metrics ADD COLUMN process_feedback TEXT");
    }
    if (!metrics.some(column => column.name === "process_parts")) {
      db.exec("ALTER TABLE assignment_metrics ADD COLUMN process_parts TEXT");
      db.exec(`UPDATE assignment_metrics
        SET
          process_parts = json_extract(process_feedback, '$.parts'),
          process_feedback = json_set(
            json_remove(process_feedback, '$.parts'),
            '$.hasProcess',
            CASE WHEN (
              coalesce(json_extract(process_feedback, '$.activitiesTruncated'), 0) = 1
              OR coalesce(json_extract(process_feedback, '$.steersTruncated'), 0) = 1
              OR EXISTS (
                SELECT 1 FROM json_each(process_feedback, '$.parts')
                WHERE json_extract(value, '$.type') <> 'result-text'
              )
              OR (
                coalesce(json_extract(process_feedback, '$.truncated'), 0) = 1
                AND NOT EXISTS (
                  SELECT 1 FROM json_each(process_feedback, '$.parts')
                  WHERE json_extract(value, '$.type') = 'result-text'
                )
              )
            ) THEN json('true') ELSE json('false') END,
            '$.partsVersion',
            coalesce(json_extract(process_feedback, '$.partsVersion'), 'migrated')
          )
        WHERE process_parts IS NULL
          AND process_feedback IS NOT NULL
          AND json_valid(process_feedback)
          AND json_type(process_feedback) = 'object'
          AND json_type(process_feedback, '$.parts') = 'array'`);
    }
    if (!metrics.some(column => column.name === "failure_stage")) {
      db.exec("ALTER TABLE assignment_metrics ADD COLUMN failure_stage TEXT");
    }
    if (!metrics.some(column => column.name === "resume_conflict")) {
      db.exec("ALTER TABLE assignment_metrics ADD COLUMN resume_conflict INTEGER NOT NULL DEFAULT 0");
    }
    const sessions = db.prepare("PRAGMA table_info(assignment_sessions)").all();
    if (!sessions.some(column => column.name === "fork_from_assignment_id")) {
      db.exec("ALTER TABLE assignment_sessions ADD COLUMN fork_from_assignment_id TEXT REFERENCES assignments(id)");
    }
    if (!sessions.some(column => column.name === "fork_delivered_from_assignment_id")) {
      db.exec("ALTER TABLE assignment_sessions ADD COLUMN fork_delivered_from_assignment_id TEXT REFERENCES assignments(id)");
    }
    if (!sessions.some(column => column.name === "cursor_id")) {
      db.exec("ALTER TABLE assignment_sessions ADD COLUMN cursor_id TEXT");
    }
    if (!sessions.some(column => column.name === "cursor_position")) {
      db.exec("ALTER TABLE assignment_sessions ADD COLUMN cursor_position TEXT");
    }
    if (!sessions.some(column => column.name === "fork_points")) {
      db.exec("ALTER TABLE assignment_sessions ADD COLUMN fork_points TEXT");
    }
    if (!sessions.some(column => column.name === "fork_memory_cutoff")) {
      db.exec("ALTER TABLE assignment_sessions ADD COLUMN fork_memory_cutoff TEXT");
    }
    if (!sessions.some(column => column.name === "fork_cursor_id")) {
      db.exec("ALTER TABLE assignment_sessions ADD COLUMN fork_cursor_id TEXT");
    }
    if (!sessions.some(column => column.name === "steer_workspace")) {
      db.exec("ALTER TABLE assignment_sessions ADD COLUMN steer_workspace TEXT");
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS assignment_sessions_fork_source ON assignment_sessions(fork_from_assignment_id)
        WHERE fork_from_assignment_id IS NOT NULL;
    `);
    const columns = db.prepare("PRAGMA table_info(assignment_options)").all();
    if (!columns.some(column => column.name === "timeout_ms")) {
      db.exec("ALTER TABLE assignment_options ADD COLUMN timeout_ms INTEGER");
    }
    if (!columns.some(column => column.name === "session_options")) {
      db.exec("ALTER TABLE assignment_options ADD COLUMN session_options TEXT");
    }
    if (!columns.some(column => column.name === "collect_diffs")) {
      db.exec("ALTER TABLE assignment_options ADD COLUMN collect_diffs INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.some(column => column.name === "composer_settings")) {
      db.exec("ALTER TABLE assignment_options ADD COLUMN composer_settings INTEGER NOT NULL DEFAULT 0");
    }
    const assignments = db.prepare("PRAGMA table_info(assignments)").all();
    if (!assignments.some(column => column.name === "client_submitted_at")) {
      db.exec("ALTER TABLE assignments ADD COLUMN client_submitted_at TEXT");
    }
    if (!assignments.some(column => column.name === "prompt_sent_at")) {
      db.exec("ALTER TABLE assignments ADD COLUMN prompt_sent_at TEXT");
    }
    for (const [name, type] of [
      ["acp_version", "INTEGER"], ["prompt_session_id", "TEXT"], ["prompt_message_id", "TEXT"],
      ["prompt_accepted_at", "TEXT"], ["prompt_rejected_code", "INTEGER"], ["prompt_rejected_reason", "TEXT"],
      ["pa_action_id", "TEXT"], ["pa_execution_snapshot", "TEXT"],
    ]) {
      if (!assignments.some(column => column.name === name)) {
        db.exec(`ALTER TABLE assignments ADD COLUMN ${name} ${type}`);
      }
    }
    if (!assignments.some(column => column.name === "settlement_kind")) {
      db.exec("ALTER TABLE assignments ADD COLUMN settlement_kind TEXT");
      // Prior releases stored the operator's note for both stop and background
      // retention. Use a matching command receipt to recover the distinction.
      const receipts = db.prepare("SELECT 1 FROM command_receipts WHERE actor='owner' AND digest=? AND status=200");
      const update = db.prepare("UPDATE assignments SET settlement_kind=? WHERE id=?");
      for (const row of db.prepare(`SELECT id, resolution
        FROM assignments WHERE resolution IS NOT NULL AND state IN ('succeeded','failed','interrupted')`).all()) {
        const note = String(row.resolution);
        const path = "/api/assignments/" + encodeURIComponent(String(row.id)) + "/confirm-stopped";
        const kind = !note ? "automatic_check" :
          receipts.get(requestDigest(path, { keepRunning: true, note })) ? "background_retained" :
          receipts.get(requestDigest(path, { confirmedStopped: true, note })) ? "manual_stop" : "legacy_unverified";
        update.run(kind, row.id);
      }
    }
    // Include legacy rows whose forward marker was lost but whose reverse PA
    // association still proves origin, including logically deleted tasks.
    db.exec(`UPDATE assignments AS a SET state='needs_check'
      WHERE state='succeeded' AND settlement_kind IN ('background_retained','legacy_unverified')
        AND (${paOriginPredicate(db, "a")})`);
    if (!assignments.some(column => column.name === "execution_session_id")) {
      db.exec("ALTER TABLE assignments ADD COLUMN execution_session_id TEXT");
    }
    db.exec(`CREATE INDEX IF NOT EXISTS assignments_execution_session ON assignments(tool_id, execution_session_id)
      WHERE state IN (${occupiedAssignmentStates});
      CREATE INDEX IF NOT EXISTS assignments_failed_execution_session ON assignments(tool_id, execution_session_id)
      WHERE state IN ('failed', 'interrupted') AND execution_session_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS assignments_pa_action ON assignments(pa_action_id)
      WHERE pa_action_id IS NOT NULL;
      DROP INDEX IF EXISTS assignments_dispatch_occupants`);
    db.exec("DROP INDEX IF EXISTS one_workstation_slot");
    if (!assignments.some(column => column.name === "cancelled_at")) {
      db.exec("ALTER TABLE assignments ADD COLUMN cancelled_at TEXT");
    }
    if (!assignments.some(column => column.name === "source_start")) {
      db.exec("ALTER TABLE assignments ADD COLUMN source_start INTEGER");
    }
    if (!assignments.some(column => column.name === "source_end")) {
      db.exec("ALTER TABLE assignments ADD COLUMN source_end INTEGER");
    }
    if (!assignments.some(column => column.name === "material_text")) {
      db.exec("ALTER TABLE assignments ADD COLUMN material_text TEXT");
    }
    if (!assignments.some(column => column.name === "material_source_result_id")) {
      db.exec("ALTER TABLE assignments ADD COLUMN material_source_result_id TEXT REFERENCES results(id)");
    }
    if (!assignments.some(column => column.name === "external_handoff")) {
      db.exec("ALTER TABLE assignments ADD COLUMN external_handoff TEXT");
    }
    for (const [name, type] of [
      ["revision_of_review_id", "TEXT REFERENCES assignments(id)"],
      ["revision_quote_kind", "TEXT CHECK (revision_quote_kind IN ('full', 'source'))"],
      ["revision_quote_start", "INTEGER"],
      ["revision_quote_end", "INTEGER"],
    ]) {
      if (!assignments.some(column => column.name === name)) {
        db.exec(`ALTER TABLE assignments ADD COLUMN ${name} ${type}`);
      }
    }
    if (!assignments.some(column => column.name === "file_reference_input")) {
      db.exec("ALTER TABLE assignments ADD COLUMN file_reference_input TEXT");
    }
    const registrations = db.prepare("PRAGMA table_info(project_registrations)").all();
    if (!registrations.some(column => column.name === "directory_identity")) {
      db.exec(`
        ALTER TABLE project_registrations RENAME TO old_project_registrations;
        ${createProjectRegistrations}
        INSERT INTO project_registrations (rowid, id, name, cwd, archived)
          SELECT rowid, id, name, cwd, archived FROM old_project_registrations ORDER BY rowid;
        DROP TABLE old_project_registrations;
      `);
    } else {
      if (!registrations.some(column => column.name === "volume_uuid")) {
        db.exec("ALTER TABLE project_registrations ADD COLUMN volume_uuid TEXT");
      }
      if (!registrations.some(column => column.name === "additional_directories")) {
        db.exec("ALTER TABLE project_registrations ADD COLUMN additional_directories TEXT");
      }
      if (!registrations.some(column => column.name === "deleted")) {
        db.exec("ALTER TABLE project_registrations ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1))");
      }
    }
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'overview_record_delivery_by_completion'").get()) {
      // Results and metrics are written before the successful state, in the same transaction.
      db.exec(`
        CREATE TABLE IF NOT EXISTS overview_latest_deliveries (
          task_id TEXT PRIMARY KEY REFERENCES tasks(id),
          assignment_id TEXT NOT NULL REFERENCES assignments(id),
          delivered_at TEXT NOT NULL,
          assignment_order INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS overview_delivery_order ON overview_latest_deliveries(delivered_at DESC, assignment_order DESC);
        DROP TRIGGER IF EXISTS overview_record_delivery;
        DELETE FROM overview_latest_deliveries;
        INSERT INTO overview_latest_deliveries (task_id, assignment_id, delivered_at, assignment_order)
        SELECT t.id, a.id, coalesce(m.finished_at, a.started_at, t.created_at), a.rowid
        FROM tasks t JOIN assignments a ON a.rowid = (
          SELECT latest.rowid FROM assignments latest JOIN results r ON r.assignment_id = latest.id
          JOIN tasks owner ON owner.id = latest.task_id
          LEFT JOIN assignment_metrics metrics ON metrics.assignment_id = latest.id
          WHERE latest.task_id = t.id AND latest.state = 'succeeded'
          ORDER BY coalesce(metrics.finished_at, latest.started_at, owner.created_at) DESC, latest.rowid DESC LIMIT 1
        )
        LEFT JOIN assignment_metrics m ON m.assignment_id = a.id;

        CREATE TRIGGER overview_record_delivery_by_completion AFTER UPDATE OF state ON assignments
        WHEN NEW.state = 'succeeded' AND OLD.state <> 'succeeded'
        BEGIN
          INSERT INTO overview_latest_deliveries (task_id, assignment_id, delivered_at, assignment_order)
          SELECT t.id, NEW.id, coalesce(m.finished_at, NEW.started_at, t.created_at), NEW.rowid
          FROM tasks t JOIN results r ON r.assignment_id = NEW.id
          LEFT JOIN assignment_metrics m ON m.assignment_id = NEW.id
          WHERE t.id = NEW.task_id
          ON CONFLICT (task_id) DO UPDATE SET assignment_id = excluded.assignment_id,
            delivered_at = excluded.delivered_at, assignment_order = excluded.assignment_order
          WHERE (excluded.delivered_at, excluded.assignment_order) >
            (overview_latest_deliveries.delivered_at, overview_latest_deliveries.assignment_order);
        END;
      `);
    }
  });
}

export function writeTransaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
