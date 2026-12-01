import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type PushKeys = { publicKey: string; privateKey: string };
export type PushSubscription = { endpoint: string; keys: { p256dh: string; auth: string }; label: string };
export type PushEvent = {
  eventId: string;
  type: "succeeded" | "failed" | "needs_check";
  taskId: string;
  assignmentId: string;
};
export type PushDelivery = PushEvent & {
  subscriptionId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  attempts: number;
  expiresAt: number;
};

const subscriptionLimit = 32;
const eventTtlMs = 60 * 60 * 1000;

export class PushStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync, enabled: boolean) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS push_identity (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), public_key TEXT NOT NULL, private_key TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id TEXT PRIMARY KEY, endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL, auth TEXT NOT NULL, label TEXT NOT NULL, created_at TEXT NOT NULL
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
      CREATE INDEX IF NOT EXISTS push_events_expiration ON push_events(expires_at);
      CREATE INDEX IF NOT EXISTS push_deliveries_due ON push_deliveries(next_attempt_at);
      CREATE INDEX IF NOT EXISTS push_deliveries_subscription ON push_deliveries(subscription_id);
    `);
    if (!enabled) {
      db.exec("DELETE FROM push_events");
      return;
    }
    // The connection-local trigger keeps rollbacks to binaries without a sender from collecting events.
    db.exec(`
      CREATE TEMP TRIGGER collect_push_event AFTER UPDATE OF state ON main.assignments
      WHEN NEW.state IN ('succeeded', 'failed', 'needs_check') AND NEW.state <> OLD.state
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
  }

  identity(generate: () => PushKeys): PushKeys {
    const stored = this.db.prepare("SELECT public_key AS publicKey, private_key AS privateKey FROM push_identity").get() as PushKeys | undefined;
    if (stored) return stored;
    const keys = generate();
    this.db.prepare("INSERT INTO push_identity VALUES (1, ?, ?)").run(keys.publicKey, keys.privateKey);
    return keys;
  }

  subscriptions() {
    return this.db.prepare(`
      SELECT id, label, created_at AS createdAt FROM push_subscriptions ORDER BY created_at, id
    `).all();
  }

  subscribe({ endpoint, keys, label }: PushSubscription): { id: string } | undefined {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const prior = this.db.prepare("SELECT id, p256dh, auth FROM push_subscriptions WHERE endpoint = ?")
        .get(endpoint) as { id: string; p256dh: string; auth: string } | undefined;
      if (prior?.p256dh === keys.p256dh && prior.auth === keys.auth) {
        this.db.prepare("UPDATE push_subscriptions SET label = ? WHERE id = ?").run(label, prior.id);
        this.db.exec("COMMIT");
        return { id: prior.id };
      }
      // Deliveries encrypted with old browser keys must not be sent to the new identity.
      if (prior) this.revoke(prior.id);
      const row = this.db.prepare(`
        INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, label, created_at)
        SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM push_subscriptions) < ? RETURNING id
      `).get(randomUUID(), endpoint, keys.p256dh, keys.auth, label, new Date().toISOString(), subscriptionLimit) as
        { id: string } | undefined;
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

  hasEvents() {
    return this.db.prepare("SELECT 1 FROM push_events LIMIT 1").get() !== undefined;
  }

  prune(now: number) {
    this.db.prepare(`DELETE FROM push_events WHERE expires_at <= ?
      OR (type = 'needs_check' AND EXISTS (SELECT 1 FROM assignments a
        WHERE a.id = push_events.assignment_id AND a.state <> 'needs_check'))
      OR NOT EXISTS (SELECT 1 FROM push_deliveries WHERE event_id = push_events.id)`).run(now);
  }

  nextDelivery(now: number): PushDelivery | undefined {
    return this.db.prepare(`
      SELECT e.id AS eventId, e.type, e.assignment_id AS assignmentId, a.task_id AS taskId,
        d.attempts, e.expires_at AS expiresAt, s.id AS subscriptionId, s.endpoint, s.p256dh, s.auth
      FROM push_deliveries d JOIN push_events e ON e.id = d.event_id
      JOIN push_subscriptions s ON s.id = d.subscription_id
      JOIN assignments a ON a.id = e.assignment_id
      WHERE d.next_attempt_at <= ? AND e.expires_at > ?
      ORDER BY d.next_attempt_at, e.expires_at, d.event_id, d.subscription_id LIMIT 1
    `).get(now, now) as PushDelivery | undefined;
  }

  nextWakeTime(): number | null {
    const row = this.db.prepare(`
      SELECT min(min(e.expires_at, d.next_attempt_at)) AS wakeTime
      FROM push_events e JOIN push_deliveries d ON e.id = d.event_id
    `).get() as { wakeTime: number | null };
    return row.wakeTime;
  }

  retry(eventId: string, subscriptionId: string, nextAttemptAt: number) {
    this.db.prepare(`UPDATE push_deliveries SET attempts = attempts + 1, next_attempt_at = ?
      WHERE event_id = ? AND subscription_id = ?`).run(nextAttemptAt, eventId, subscriptionId);
  }

  finish(eventId: string, subscriptionId: string) {
    this.db.prepare("DELETE FROM push_deliveries WHERE event_id = ? AND subscription_id = ?").run(eventId, subscriptionId);
  }
}
