import assert from "node:assert/strict";
import { test } from "node:test";
import { createReplay } from "./replay.js";

const rowKeys = snapshot => snapshot.rows.map(row => row.key);
const rowStates = snapshot => snapshot.rows.map(row => row.item.state);

for (const reuse of [false, true]) {
  for (const count of [30, 100, 300]) {
    test(`${count} rows, reuse=${reuse}`, () => {
      const replay = createReplay(count, reuse);
      const initial = replay.reset();
      assert.equal(initial.rows.length, count);
      assert.equal(new Set(rowKeys(initial)).size, count);
      assert.equal(new Set(initial.rows.map(row => row.item.taskId)).size, Math.ceil(count / 2));
      assert.ok(initial.rows.every(row => row.item.objective.includes("Task")));
      assert.match(initial.day, /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(initial.entries.length, 2);
      assert.deepEqual(initial.entries.map(entry => entry.snapshot.sections.active.pageCount),
        [Math.ceil(Math.ceil(count / 2) / 30), Math.ceil(Math.floor(count / 2) / 30)]);
      assert.ok(initial.entries.every(entry => entry.snapshot.sections.active.nextCursor === null));

      const none = replay.next("none");
      assert.deepEqual(rowKeys(none), rowKeys(initial));
      assert.deepEqual(rowStates(none), rowStates(initial));
      assert.deepEqual(none.entries.map(entry => entry.snapshot.snapshotRevision), ["1", "1"]);
      for (let index = 0; index < count; index++) {
        assert.equal(none.rows[index].workstation, initial.rows[index].workstation);
        assert.equal(none.rows[index].item === initial.rows[index].item, reuse);
        assert.equal(none.rows[index] === initial.rows[index], reuse);
        const key = none.rows[index].key;
        assert.ok(none.observations.get(key).order > initial.observations.get(key).order);
      }

      const one = replay.next("one");
      assert.deepEqual(rowKeys(one), rowKeys(none));
      assert.notEqual(one.rows[0].item.state, none.rows[0].item.state);
      assert.notEqual(one.rows[0].item, none.rows[0].item);
      assert.deepEqual(rowStates(one).slice(1), rowStates(none).slice(1));
      assert.deepEqual(one.entries.map(entry => entry.snapshot.snapshotRevision), ["2", "1"]);
      assert.equal(one.rows[1].item === none.rows[1].item, reuse);
      assert.equal(one.rows[1] === none.rows[1], reuse);
      assert.notEqual(one.rows[0], none.rows[0]);

      const all = replay.next("all");
      assert.deepEqual(rowKeys(all), rowKeys(one));
      all.rows.forEach((row, index) => assert.notEqual(row.item.state, one.rows[index].item.state));
    });
  }
}

test("pin, archive, denied and offline machines retain independent task IDs", () => {
  const replay = createReplay(100, true);
  const initial = replay.reset();
  const pinnedKey = initial.rows[9].key;
  const pinned = replay.pin(pinnedKey);
  assert.equal(pinned.rows[0].key, pinnedKey);
  assert.equal(pinned.rows[0].item.pinned, true);
  assert.deepEqual(rowKeys(replay.pin(pinnedKey)), rowKeys(initial));

  const permission = replay.next("permission");
  const first = permission.rows[0].key;
  assert.equal(permission.rows[0].item.canArchive, false);
  assert.equal(replay.archive(first).rows.length, 100);
  replay.next("permission");
  replay.next("busy");
  assert.equal(replay.archive(first).rows.length, 100);
  replay.next("busy");
  assert.equal(replay.archive(first).rows.length, 99);
  assert.ok(replay.next("none").rows.some(row => row.item.taskId === initial.rows[0].item.taskId));

  assert.equal(replay.next("offline").rows.length, 50);
  assert.equal(replay.next("recover").rows.length, 99);
  assert.ok(replay.next("stale").rows.some(row => row.staleAt));
  replay.next("recover");
  assert.equal(replay.next("deny").rows.length, 50);
  assert.equal(replay.next("allow").rows.length, 99);
});

test("nested and deleted fields refresh display references", () => {
  const replay = createReplay(30, true);
  const old = replay.reset();
  const updated = replay.next("nested");
  assert.notEqual(updated.rows[0].item, old.rows[0].item);
  assert.deepEqual(updated.rows[0].item.details, { tags: ["changed"], attempt: 2 });
  assert.equal(updated.rows[1].item, old.rows[1].item);
  const deleted = replay.next("delete-field");
  assert.equal(Object.hasOwn(deleted.rows[0].item, "details"), false);
  assert.equal(replay.next("none").rows[0].item, deleted.rows[0].item);
  assert.deepEqual(replay.reset().rows[0].item.details, { tags: ["baseline"], attempt: 1 });
});

test("late response cannot overwrite a fresher accepted revision", () => {
  const replay = createReplay(30, true);
  const old = replay.reset();
  const fresh = replay.next("out-of-order");
  assert.deepEqual(rowKeys(old), rowKeys(fresh));
  assert.notEqual(old.rows[0].item.state, fresh.rows[0].item.state);
  assert.equal(fresh.entries[0].snapshot.snapshotRevision, "2");
  assert.equal(fresh.observations.get(fresh.rows[0].key).revision, 2);
});

test("group and date changes are visible without forgetting identity", () => {
  const replay = createReplay(30, true);
  const initial = replay.reset();
  const reordered = replay.next("reorder");
  assert.equal(reordered.rows.at(-1).key, initial.rows[0].key);
  assert.equal(reordered.rows.at(-1).item.state, "succeeded");
  const tomorrow = replay.next("next-day");
  assert.notEqual(tomorrow.day, reordered.day);
  assert.equal(tomorrow.rows[0].item, reordered.rows[0].item);
  const year = replay.next("next-year");
  assert.notEqual(year.day.slice(0, 4), tomorrow.day.slice(0, 4));
});
