import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type PushKeys = { publicKey: string; privateKey: string };
export type PushSubscription = {
  endpoint: string; keys: { p256dh: string; auth: string }; label: string; approvalNotifications?: boolean;
};
type PushTarget = { taskId: string; assignmentId: string };
type TerminalPushEvent = PushTarget & { eventId: string; type: "succeeded" | "failed" | "needs_check" };
export type ApprovalPushRequest = PushTarget & { requestId: string; expiresAt: number };
export type ApprovalPushEvent = ApprovalPushRequest & { eventId: string; type: "approval" };
export type PaMandateNoticeState = "needs_user" | "completed";
export type PaMandatePushEvent = { eventId: string; type: "pa_mandate_needs_user" | "pa_mandate_completed"; mandateId: string };
export type PushEvent = PaMandatePushEvent | TerminalPushEvent | ApprovalPushEvent | (PushTarget & { eventId: string; type: "pa_attention" });
type DeliveryDevice = {
  subscriptionId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
};
export type PushDelivery = PushEvent & DeliveryDevice & { attempts: number; expiresAt: number };
type PaMandatePushDelivery = PaMandatePushEvent & DeliveryDevice & { attempts: number; expiresAt: number };
type TerminalPushDelivery = TerminalPushEvent & DeliveryDevice & { attempts: number; expiresAt: number };

const subscriptionLimit = 32;
const eventTtlMs = 60 * 60 * 1000;

export class PushStore {
  private readonly db: DatabaseSync;
  private enabled = false;

  constructor(db: DatabaseSync, enabled: boolean, preserveEvents = false) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS push_identity (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), public_key TEXT NOT NULL, private_key TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id TEXT PRIMARY KEY, endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL, auth TEXT NOT NULL, label TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS push_approval_subscriptions (
        subscription_id TEXT PRIMARY KEY REFERENCES push_subscriptions(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS push_pa_subscriptions (
        subscription_id TEXT PRIMARY KEY REFERENCES push_subscriptions(id) ON DELETE CASCADE,
        grant_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS push_events (
        id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL REFERENCES assignments(id), type TEXT NOT NULL,
        expires_at INTEGER NOT NULL, UNIQUE (assignment_id, type)
      );
      CREATE TABLE IF NOT EXISTS push_deliveries (
        event_id TEXT NOT NULL REFERENCES push_events(id) ON DELETE CASCADE,
        subscription_id TEXT NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
        next_attempt_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (event_id, subscription_id)
      );
      CREATE TABLE IF NOT EXISTS push_pa_mandate_events (
        id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL, status TEXT NOT NULL,
        revision INTEGER NOT NULL, expires_at INTEGER NOT NULL, UNIQUE (mandate_id, revision)
      );
      CREATE TABLE IF NOT EXISTS push_pa_mandate_deliveries (
        event_id TEXT NOT NULL REFERENCES push_pa_mandate_events(id) ON DELETE CASCADE,
        subscription_id TEXT NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
        grant_id TEXT NOT NULL, next_attempt_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (event_id, subscription_id)
      );
      CREATE INDEX IF NOT EXISTS push_pa_mandate_deliveries_due ON push_pa_mandate_deliveries(next_attempt_at);
      CREATE INDEX IF NOT EXISTS push_pa_mandate_deliveries_subscription ON push_pa_mandate_deliveries(subscription_id);
      CREATE INDEX IF NOT EXISTS push_pa_mandate_events_expiration ON push_pa_mandate_events(expires_at);
      CREATE INDEX IF NOT EXISTS push_events_expiration ON push_events(expires_at);
      CREATE INDEX IF NOT EXISTS push_deliveries_due ON push_deliveries(next_attempt_at);
      CREATE INDEX IF NOT EXISTS push_deliveries_subscription ON push_deliveries(subscription_id);
    `);
    if (enabled) this.setEnabled(true);
    else if (!preserveEvents) db.exec("DELETE FROM push_events; DELETE FROM push_pa_mandate_events");
  }

  setEnabled(enabled: boolean) {
    if (this.enabled === enabled) return;
    if (!enabled) {
      this.db.exec("DROP TRIGGER IF EXISTS temp.collect_push_event");
      this.enabled = false;
      return;
    }
    // The connection-local trigger keeps rollbacks to binaries without a sender from collecting events.
    this.db.exec(`
      CREATE TEMP TRIGGER collect_push_event AFTER UPDATE OF state ON main.assignments
      WHEN NEW.state IN ('succeeded', 'failed', 'needs_check')
        AND NEW.state <> OLD.state
        AND EXISTS (SELECT 1 FROM push_subscriptions)
      BEGIN
        INSERT INTO push_events (id, assignment_id, type, expires_at)
          VALUES (lower(hex(randomblob(16))), NEW.id, NEW.state,
            CAST(unixepoch('subsec') * 1000 AS INTEGER) + ${eventTtlMs})
          ON CONFLICT (assignment_id, type) DO NOTHING;
        INSERT OR IGNORE INTO push_deliveries (event_id, subscription_id)
          SELECT e.id, s.id FROM push_events e CROSS JOIN push_subscriptions s
          WHERE e.assignment_id = NEW.id AND e.type = NEW.state;
      END;
    `);
    this.enabled = true;
  }

  identity(generate: () => PushKeys): PushKeys {
    const stored = this.db.prepare("SELECT public_key AS publicKey, private_key AS privateKey FROM push_identity").get() as PushKeys | undefined;
    if (stored) return stored;
    const keys = generate();
    this.db.prepare("INSERT INTO push_identity VALUES (1, ?, ?)").run(keys.publicKey, keys.privateKey);
    return keys;
  }

  subscriptions() {
    return (this.db.prepare(`
      SELECT s.id, s.label, s.created_at AS createdAt, a.subscription_id IS NOT NULL AS approval
      FROM push_subscriptions s LEFT JOIN push_approval_subscriptions a ON a.subscription_id = s.id
      ORDER BY s.created_at, s.id
    `).all() as { id: string; label: string; createdAt: string; approval: number }[]).map(({ approval, ...subscription }) => ({ ...subscription, ...(approval ? { approvalNotifications: true } : {}) }));
  }

  paSubscriptionIds() {
    return this.db.prepare("SELECT subscription_id AS id FROM push_pa_subscriptions ORDER BY subscription_id")
      .all().map(({ id }) => String(id));
  }

  setPaSubscription(id: string, subscription: PushSubscription, enabled: boolean) {
    const { endpoint, keys } = subscription;
    const match = this.db.prepare("SELECT 1 FROM push_subscriptions WHERE id=? AND endpoint=? AND p256dh=? AND auth=?")
      .get(id, endpoint, keys.p256dh, keys.auth);
    if (!match) return false;
    if (enabled) this.db.prepare("INSERT OR IGNORE INTO push_pa_subscriptions VALUES (?,?)").run(id, randomUUID());
    else this.db.prepare("DELETE FROM push_pa_subscriptions WHERE subscription_id=?").run(id);
    return true;
  }

  paGrants() {
    return this.db.prepare("SELECT grant_id AS id FROM push_pa_subscriptions ORDER BY subscription_id")
      .all().map(({ id }) => String(id));
  }

  paDevice(grant: string): DeliveryDevice | undefined {
    return this.db.prepare(`SELECT s.id AS subscriptionId, s.endpoint, s.p256dh, s.auth
      FROM push_pa_subscriptions p JOIN push_subscriptions s ON s.id=p.subscription_id
      WHERE p.grant_id=?`).get(grant) as DeliveryDevice | undefined;
  }

  approvalSubscriptionIds() {
    return this.db.prepare("SELECT subscription_id AS id FROM push_approval_subscriptions ORDER BY subscription_id")
      .all().map(({ id }) => String(id));
  }

  approvalSubscription(id: string): DeliveryDevice | undefined {
    return this.db.prepare(`SELECT s.id AS subscriptionId, s.endpoint, s.p256dh, s.auth
      FROM push_approval_subscriptions a JOIN push_subscriptions s ON s.id = a.subscription_id
      WHERE a.subscription_id = ?`).get(id) as DeliveryDevice | undefined;
  }

  subscribe({ endpoint, keys, label, approvalNotifications }: PushSubscription): { id: string } | undefined {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const prior = this.db.prepare("SELECT id, p256dh, auth FROM push_subscriptions WHERE endpoint = ?")
        .get(endpoint) as { id: string; p256dh: string; auth: string } | undefined;
      let row: { id: string } | undefined;
      if (prior?.p256dh === keys.p256dh && prior.auth === keys.auth) {
        this.db.prepare("UPDATE push_subscriptions SET label = ? WHERE id = ?").run(label, prior.id);
        row = { id: prior.id };
      } else {
        // Rotate the subscription ID with the keys, so queued deliveries never follow a new device identity.
        if (prior) this.revoke(prior.id);
        row = this.db.prepare(`
          INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, label, created_at)
          SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM push_subscriptions) < ? RETURNING id
        `).get(randomUUID(), endpoint, keys.p256dh, keys.auth, label, new Date().toISOString(), subscriptionLimit) as
          { id: string } | undefined;
      }
      if (row && approvalNotifications) {
        this.db.prepare("INSERT OR IGNORE INTO push_approval_subscriptions VALUES (?)").run(row.id);
      } else if (row) {
        this.db.prepare("DELETE FROM push_approval_subscriptions WHERE subscription_id = ?").run(row.id);
      }
      this.db.exec("COMMIT");
      return row;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  revoke(id: string) {
    this.db.prepare("DELETE FROM push_subscriptions WHERE id = ?").run(id);
  }

  discardTask(taskId: string) {
    this.db.prepare("DELETE FROM push_events WHERE assignment_id IN (SELECT id FROM assignments WHERE task_id = ?)").run(taskId);
  }

  // Call in the same transaction that writes the corresponding mandate state.
  enqueuePaMandateNotice(mandateId: string, status: PaMandateNoticeState, revision: number) {
    if (!this.enabled) return;
    const subs = this.db.prepare("SELECT 1 FROM push_pa_subscriptions LIMIT 1").get();
    if (!subs) return;
    const id = this.db.prepare(`
      INSERT INTO push_pa_mandate_events (id,mandate_id,status,revision,expires_at)
      SELECT lower(hex(randomblob(16))), id, status, revision, ?
      FROM pa_mandates WHERE id=? AND status=? AND revision=?
      ON CONFLICT (mandate_id, revision) DO NOTHING RETURNING id
    `).get(Date.now() + eventTtlMs, mandateId, status, revision)?.id;
    if (typeof id === "string") this.db.prepare(`
      INSERT INTO push_pa_mandate_deliveries (event_id,subscription_id,grant_id)
      SELECT ?,subscription_id,grant_id FROM push_pa_subscriptions
    `).run(id);
  }

  hasEvents() {
    return this.db.prepare("SELECT 1 FROM push_events UNION ALL SELECT 1 FROM push_pa_mandate_events LIMIT 1").get() !== undefined;
  }

  prune(now: number) {
    this.db.prepare(`DELETE FROM push_events WHERE expires_at <= ?
      OR (type = 'needs_check' AND EXISTS (SELECT 1 FROM assignments a
        WHERE a.id = push_events.assignment_id AND a.state <> 'needs_check'))
      OR NOT EXISTS (SELECT 1 FROM push_deliveries WHERE event_id = push_events.id)`).run(now);
    // Keep completed event identities until expiry, even after the last device finishes.
    this.db.prepare("DELETE FROM push_pa_mandate_events WHERE expires_at <= ?").run(now);
  }

  nextDelivery(now: number): TerminalPushDelivery | undefined {
    return this.db.prepare(`
      SELECT e.id AS eventId, e.type, e.assignment_id AS assignmentId, a.task_id AS taskId,
        d.attempts, e.expires_at AS expiresAt, s.id AS subscriptionId, s.endpoint, s.p256dh, s.auth
      FROM push_deliveries d JOIN push_events e ON e.id = d.event_id
      JOIN push_subscriptions s ON s.id = d.subscription_id
      JOIN assignments a ON a.id = e.assignment_id
      WHERE d.next_attempt_at <= ? AND e.expires_at > ?
      ORDER BY d.next_attempt_at, e.expires_at, d.event_id, d.subscription_id LIMIT 1
    `).get(now, now) as TerminalPushDelivery | undefined;
  }

  nextPaMandateDelivery(now: number): PaMandatePushDelivery | undefined {
    while (true) {
      const row = this.db.prepare(`
        SELECT e.id AS eventId, e.mandate_id AS mandateId, e.status, e.revision, e.expires_at AS expiresAt,
          d.attempts, d.grant_id AS grantId, s.id AS subscriptionId, s.endpoint, s.p256dh, s.auth
        FROM push_pa_mandate_deliveries d
        JOIN push_pa_mandate_events e ON e.id=d.event_id
        JOIN push_subscriptions s ON s.id=d.subscription_id
        WHERE d.next_attempt_at <= ? AND e.expires_at > ?
        ORDER BY d.next_attempt_at, e.expires_at, d.event_id, d.subscription_id LIMIT 1
      `).get(now, now) as (Omit<PaMandatePushDelivery, "type"> & {
        status: PaMandateNoticeState; revision: number; grantId: string;
      }) | undefined;
      if (!row) return;
      const { status, revision, grantId, ...delivery } = row;
      const state = this.db.prepare("SELECT status,revision FROM pa_mandates WHERE id=?").get(row.mandateId);
      if (state?.status === status && state.revision === revision && this.paDevice(grantId)?.subscriptionId === row.subscriptionId) {
        return { ...delivery, type: status === "completed" ? "pa_mandate_completed" : "pa_mandate_needs_user" };
      }
      this.finish(row.eventId, row.subscriptionId, true);
    }
  }

  isPaMandateDispatch(assignmentId: string) {
    // Standalone stores may have no PA tables. PA-created assignments carry the action ID.
    const action = this.db.prepare("SELECT pa_action_id AS id FROM assignments WHERE id=?").get(assignmentId)?.id;
    return typeof action === "string" &&
      !!this.db.prepare("SELECT 1 FROM pa_actions WHERE id=? AND assignmentId=? AND mandateId IS NOT NULL").get(action, assignmentId);
  }

  nextWakeTime(): number | null {
    const row = this.db.prepare(`
      SELECT min(nextAt) AS wakeTime FROM (
        SELECT min(e.expires_at, d.next_attempt_at) AS nextAt
        FROM push_events e JOIN push_deliveries d ON e.id=d.event_id
        UNION ALL
        SELECT min(e.expires_at, coalesce(d.next_attempt_at,e.expires_at)) AS nextAt
        FROM push_pa_mandate_events e LEFT JOIN push_pa_mandate_deliveries d ON e.id=d.event_id
      )
    `).get() as { wakeTime: number | null };
    return row.wakeTime;
  }

  retry(eventId: string, subscriptionId: string, nextAttemptAt: number, mandate = false) {
    const table = mandate ? "push_pa_mandate_deliveries" : "push_deliveries";
    this.db.prepare(`UPDATE ${table} SET attempts = attempts + 1, next_attempt_at = ?
      WHERE event_id = ? AND subscription_id = ?`).run(nextAttemptAt, eventId, subscriptionId);
  }

  finish(eventId: string, subscriptionId: string, mandate = false) {
    const table = mandate ? "push_pa_mandate_deliveries" : "push_deliveries";
    this.db.prepare(`DELETE FROM ${table} WHERE event_id=? AND subscription_id=?`).run(eventId, subscriptionId);
  }
}
