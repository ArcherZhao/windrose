// Saved projects keep their place. Projects added since then follow in registration order.
export function orderProjects(ids, saved = []) {
  const known = new Set(ids);
  const placed = saved.filter(id => known.has(id));
  const seen = new Set(placed);
  return [...placed, ...ids.filter(id => !seen.has(id))];
}

// Puts a project in the target's place: after it when moving down, before it when moving up.
export function moveProject(order, id, targetId) {
  const from = order.indexOf(id);
  const to = order.indexOf(targetId);
  if (from < 0 || to < 0 || from === to) return order;
  const next = order.toSpliced(from, 1);
  next.splice(to, 0, id);
  return next;
}
