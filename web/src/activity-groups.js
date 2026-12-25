export function visibleMessageParts(parts) {
  return (parts ?? []).filter(part => {
    if (part.type === "text") return Boolean(part.text);
    if (part.type === "data-thought") return Boolean(part.data?.text);
    if (part.type === "result-text") return typeof part.start === "number" && typeof part.end === "number" && part.end > part.start;
    return true;
  });
}

// Group consecutive activities (allowing thoughts between them). Leading and
// trailing thoughts stay outside the group, and a single activity is not folded.
export function groupMessageParts(parts) {
  const visible = visibleMessageParts(parts);
  const grouped = [];
  let i = 0;
  while (i < visible.length) {
    if (visible[i].type !== "data-activity") {
      grouped.push(visible[i]);
      i++;
      continue;
    }
    let end = i;
    let lastActivity = i;
    let activityCount = 0;
    while (end < visible.length && (visible[end].type === "data-activity" || visible[end].type === "data-thought")) {
      if (visible[end].type === "data-activity") {
        lastActivity = end;
        activityCount++;
      }
      end++;
    }
    if (activityCount >= 2) {
      grouped.push({
        type: "activity-group",
        id: visible[i].id,
        items: visible.slice(i, lastActivity + 1),
        latestActivity: visible[lastActivity],
      });
      i = lastActivity + 1;
    } else {
      grouped.push(visible[i]);
      i++;
    }
  }
  return grouped;
}
